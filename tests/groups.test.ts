import { createConnection } from 'node:net';
import type { Socket as NetSocket } from 'node:net';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers';

import { afterEach, describe, expect, it } from 'vitest';

import type { IGroupPublic } from '@mudloom/shared';

import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type {
  ClientMessage,
  IPlayerConnection,
  ITransportHost,
  ServerMessage,
} from '../packages/server/src/net/transport.ts';
// In-memory stores: isolation with nothing on disk, never the project's data/.
import { makeSqliteStores } from '../storage/src/index.ts';
import { MemoryTransport } from '../transports/memory/index.ts';
import type { IMemoryClient } from '../transports/memory/index.ts';
import { TelnetTransport } from '../transports/telnet/index.ts';

const HUB_SOURCE = `
export default { id: 'hub', name: 'Hub', start: true, exits: { east: 'annex' } };
`;
const ANNEX_SOURCE = `
export default { id: 'annex', name: 'Annex', exits: { west: 'hub' } };
`;
// Moving is a command, so a test puts players in different rooms the way a
// player would, instead of reaching into the engine.
const GO_SOURCE = `
export default {
  name: 'go',
  description: 'Moves.',
  usage: 'go <direction>',
  execute(playerId, args, engine) {
    engine.movePlayer(playerId, args[0] ?? '');
  },
};
`;
// A world hook that forms a group for whoever joins, to prove a call made from
// inside a hook takes effect at once.
const WORLD_SOURCE = `
export default {
  onPlayerJoin(playerId, engine) {
    engine.createGroup(playerId);
  },
};
`;

const silent: ILogger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

const directories: string[] = [];
const clients: IMemoryClient[] = [];
const engines: GameEngine[] = [];

afterEach(async () => {
  // Even after a failed assertion: a hang here is something holding the loop.
  for (const client of clients.splice(0)) {
    client.close();
  }
  for (const engine of engines.splice(0)) {
    await engine.stop();
  }
  for (const dir of directories.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

function tick(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

// Waits on the observed condition, not on a duration. The bound only turns a
// condition that never holds into a failure instead of a hang.
async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 1000; i += 1) {
    if (condition()) {
      return;
    }
    await tick();
  }
  throw new Error('Condition never held.');
}

// Enough turns for anything already in flight to have arrived, for asserting
// that something did not.
async function settle(): Promise<void> {
  for (let i = 0; i < 25; i += 1) {
    await tick();
  }
}

interface Running {
  readonly engine: GameEngine;
  readonly transport: MemoryTransport;
}

async function boot(withHook = false): Promise<Running> {
  const dir = await mkdtemp(join(tmpdir(), 'mudloom-groups-'));
  directories.push(dir);
  await mkdir(join(dir, 'rooms'));
  await mkdir(join(dir, 'commands'));
  await writeFile(join(dir, 'rooms', 'hub.ts'), HUB_SOURCE, 'utf8');
  await writeFile(join(dir, 'rooms', 'annex.ts'), ANNEX_SOURCE, 'utf8');
  await writeFile(join(dir, 'commands', 'go.ts'), GO_SOURCE, 'utf8');
  if (withHook) {
    await writeFile(join(dir, 'world.ts'), WORLD_SOURCE, 'utf8');
  }

  const transport = new MemoryTransport();
  const engine = new GameEngine({
    name: 'Groups Test World',
    gamePath: dir,
    logger: silent,
    stores: makeSqliteStores({ dbPath: ':memory:', logger: silent }),
    transports: [transport],
  });
  engines.push(engine);
  await engine.loadWorld();
  await engine.start();
  return { engine, transport };
}

function hasWelcome(client: IMemoryClient): boolean {
  return client.received.some((m: ServerMessage) => m.type === 'game:welcome');
}

async function joinGame(running: Running, username: string): Promise<IMemoryClient> {
  const client = running.transport.connect();
  clients.push(client);
  client.send({ type: 'player:join', username });
  await until(() => hasWelcome(client));
  return client;
}

function idOf(client: IMemoryClient): string {
  const welcome = client.received.find((m: ServerMessage) => m.type === 'game:welcome');
  if (welcome === undefined || welcome.type !== 'game:welcome') {
    throw new Error('Expected a game:welcome.');
  }
  return welcome.data.playerId;
}

// Every group:update this client has been sent, in order.
function groupUpdates(client: IMemoryClient): (IGroupPublic | null)[] {
  return client.received.flatMap((m: ServerMessage) => (m.type === 'group:update' ? [m.data] : []));
}

function outputs(client: IMemoryClient): string[] {
  return client.received.flatMap((m: ServerMessage) =>
    m.type === 'game:output' ? [m.data.content] : [],
  );
}

function expectedGroup(
  id: string,
  leader: IMemoryClient,
  members: readonly [IMemoryClient, string][],
): IGroupPublic {
  return {
    id,
    leaderId: idOf(leader),
    members: members.map(([client, username]) => ({ id: idOf(client), username })),
  };
}

// Two players, the first the leader of a group the second has joined.
async function pairInGroup(running: Running): Promise<{
  ada: IMemoryClient;
  ben: IMemoryClient;
  groupId: string;
}> {
  const ada = await joinGame(running, 'Ada');
  const ben = await joinGame(running, 'Ben');
  const created = running.engine.createGroup(idOf(ada));
  if (created.status !== 'created') {
    throw new Error('Expected a created group.');
  }
  running.engine.joinGroup(idOf(ben), created.group.id);
  return { ada, ben, groupId: created.group.id };
}

describe('getGroup', () => {
  it('answers undefined for an id nobody holds', async () => {
    const { engine } = await boot();
    expect(engine.getGroup('nobody')).toBeUndefined();
  });

  it('answers undefined for a player who disconnected', async () => {
    const running = await boot();
    const ada = await joinGame(running, 'Ada');
    const id = idOf(ada);
    running.engine.createGroup(id);
    ada.close();
    await until(() => running.engine.getPlayer(id) === undefined);
    expect(running.engine.getGroup(id)).toBeUndefined();
  });

  it('answers undefined for a player in no group', async () => {
    const running = await boot();
    const ada = await joinGame(running, 'Ada');
    expect(running.engine.getGroup(idOf(ada))).toBeUndefined();
  });

  it('answers the group with members as public players in join order', async () => {
    const running = await boot();
    const ada = await joinGame(running, 'Ada');
    const ben = await joinGame(running, 'Ben');
    const cat = await joinGame(running, 'Cat');
    const created = running.engine.createGroup(idOf(ada));
    if (created.status !== 'created') {
      throw new Error('Expected a created group.');
    }
    running.engine.joinGroup(idOf(cat), created.group.id);
    running.engine.joinGroup(idOf(ben), created.group.id);

    const group = running.engine.getGroup(idOf(ben));
    expect(group).toEqual(
      expectedGroup(created.group.id, ada, [
        [ada, 'Ada'],
        [cat, 'Cat'],
        [ben, 'Ben'],
      ]),
    );
    expect(Object.keys(group ?? {}).sort()).toEqual(['id', 'leaderId', 'members']);
    for (const member of group?.members ?? []) {
      expect(Object.keys(member).sort()).toEqual(['id', 'username']);
    }
  });

  it('is not affected by a caller mutating an earlier result', async () => {
    const running = await boot();
    const { ada } = await pairInGroup(running);
    const first = running.engine.getGroup(idOf(ada));
    first?.members.pop();
    first?.members.push({ id: 'forged', username: 'forged' });
    const second = running.engine.getGroup(idOf(ada));
    expect(second?.members.map((m) => m.username)).toEqual(['Ada', 'Ben']);
    expect(second?.members).not.toBe(first?.members);
  });
});

describe('createGroup', () => {
  it('answers no-player for an id nobody holds', async () => {
    const { engine } = await boot();
    expect(engine.createGroup('nobody')).toEqual({ status: 'no-player' });
  });

  it('creates a group the creator leads alone and tells only them, once', async () => {
    const running = await boot();
    const ada = await joinGame(running, 'Ada');
    const ben = await joinGame(running, 'Ben');
    const before = groupUpdates(ada).length;

    const result = running.engine.createGroup(idOf(ada));
    expect(result.status).toBe('created');
    if (result.status !== 'created') {
      return;
    }
    expect(result.group).toEqual(expectedGroup(result.group.id, ada, [[ada, 'Ada']]));
    expect(running.engine.getGroup(idOf(ada))).toEqual(result.group);

    await settle();
    expect(groupUpdates(ada).slice(before)).toEqual([result.group]);
    expect(groupUpdates(ben).filter((g) => g !== null)).toEqual([]);
  });

  it('answers already-grouped for a grouped player and sends nothing', async () => {
    const running = await boot();
    const ada = await joinGame(running, 'Ada');
    running.engine.createGroup(idOf(ada));
    await settle();
    const before = groupUpdates(ada).length;

    expect(running.engine.createGroup(idOf(ada))).toEqual({ status: 'already-grouped' });
    await settle();
    expect(groupUpdates(ada)).toHaveLength(before);
  });
});

describe('joinGroup', () => {
  it('answers no-player for an id nobody holds', async () => {
    const running = await boot();
    const ada = await joinGame(running, 'Ada');
    const created = running.engine.createGroup(idOf(ada));
    if (created.status !== 'created') {
      throw new Error('Expected a created group.');
    }
    expect(running.engine.joinGroup('nobody', created.group.id)).toEqual({ status: 'no-player' });
  });

  it('answers no-group for an unknown group id', async () => {
    const running = await boot();
    const ada = await joinGame(running, 'Ada');
    expect(running.engine.joinGroup(idOf(ada), 'no-such-group')).toEqual({ status: 'no-group' });
    expect(running.engine.getGroup(idOf(ada))).toBeUndefined();
  });

  it('answers already-grouped for a grouped player, whichever group they name', async () => {
    const running = await boot();
    const ada = await joinGame(running, 'Ada');
    const ben = await joinGame(running, 'Ben');
    const first = running.engine.createGroup(idOf(ada));
    const second = running.engine.createGroup(idOf(ben));
    if (first.status !== 'created' || second.status !== 'created') {
      throw new Error('Expected two created groups.');
    }
    await settle();
    const before = groupUpdates(ada).length;

    expect(running.engine.joinGroup(idOf(ben), first.group.id)).toEqual({ status: 'already-grouped' });
    expect(running.engine.joinGroup(idOf(ada), first.group.id)).toEqual({ status: 'already-grouped' });
    await settle();
    expect(groupUpdates(ada)).toHaveLength(before);
  });

  it('sends every member, the joiner included, the whole group in join order', async () => {
    const running = await boot();
    const ada = await joinGame(running, 'Ada');
    const ben = await joinGame(running, 'Ben');
    const cat = await joinGame(running, 'Cat');
    const created = running.engine.createGroup(idOf(ada));
    if (created.status !== 'created') {
      throw new Error('Expected a created group.');
    }
    running.engine.joinGroup(idOf(ben), created.group.id);
    const result = running.engine.joinGroup(idOf(cat), created.group.id);

    const whole = expectedGroup(created.group.id, ada, [
      [ada, 'Ada'],
      [ben, 'Ben'],
      [cat, 'Cat'],
    ]);
    expect(result).toEqual({ status: 'joined', group: whole });
    expect(running.engine.getGroup(idOf(cat))).toEqual(whole);

    await settle();
    for (const member of [ada, ben, cat]) {
      expect(groupUpdates(member).at(-1)).toEqual(whole);
    }
    // Ben was told at his own join and again at Cat's; Cat only at her own.
    expect(groupUpdates(ben).filter((g) => g !== null)).toHaveLength(2);
    expect(groupUpdates(cat).filter((g) => g !== null)).toHaveLength(1);
  });
});

describe('leaveGroup', () => {
  it('answers no-player for an id nobody holds', async () => {
    const { engine } = await boot();
    expect(engine.leaveGroup('nobody')).toEqual({ status: 'no-player' });
  });

  it('answers not-grouped for a player in no group', async () => {
    const running = await boot();
    const ada = await joinGame(running, 'Ada');
    expect(running.engine.leaveGroup(idOf(ada))).toEqual({ status: 'not-grouped' });
  });

  it('sends the leaver null and the others the group without them', async () => {
    const running = await boot();
    const ada = await joinGame(running, 'Ada');
    const ben = await joinGame(running, 'Ben');
    const cat = await joinGame(running, 'Cat');
    const created = running.engine.createGroup(idOf(ada));
    if (created.status !== 'created') {
      throw new Error('Expected a created group.');
    }
    running.engine.joinGroup(idOf(ben), created.group.id);
    running.engine.joinGroup(idOf(cat), created.group.id);

    expect(running.engine.leaveGroup(idOf(ben))).toEqual({ status: 'left' });
    expect(running.engine.getGroup(idOf(ben))).toBeUndefined();

    await settle();
    const remaining = expectedGroup(created.group.id, ada, [
      [ada, 'Ada'],
      [cat, 'Cat'],
    ]);
    expect(groupUpdates(ben).at(-1)).toBeNull();
    expect(groupUpdates(ada).at(-1)).toEqual(remaining);
    expect(groupUpdates(cat).at(-1)).toEqual(remaining);
    expect(running.engine.getGroup(idOf(ada))).toEqual(remaining);
  });

  it('hands the lead to the longest-standing member left, not the most recent', async () => {
    const running = await boot();
    const ada = await joinGame(running, 'Ada');
    const ben = await joinGame(running, 'Ben');
    const cat = await joinGame(running, 'Cat');
    const created = running.engine.createGroup(idOf(ada));
    if (created.status !== 'created') {
      throw new Error('Expected a created group.');
    }
    running.engine.joinGroup(idOf(ben), created.group.id);
    running.engine.joinGroup(idOf(cat), created.group.id);

    running.engine.leaveGroup(idOf(ada));

    await settle();
    const remaining = expectedGroup(created.group.id, ben, [
      [ben, 'Ben'],
      [cat, 'Cat'],
    ]);
    expect(running.engine.getGroup(idOf(cat))).toEqual(remaining);
    expect(groupUpdates(ben).at(-1)).toEqual(remaining);
    expect(groupUpdates(cat).at(-1)).toEqual(remaining);
    expect(groupUpdates(ada).at(-1)).toBeNull();
  });

  it('dissolves a group its last member leaves, and its id names nothing afterwards', async () => {
    const running = await boot();
    const ada = await joinGame(running, 'Ada');
    const ben = await joinGame(running, 'Ben');
    const created = running.engine.createGroup(idOf(ada));
    if (created.status !== 'created') {
      throw new Error('Expected a created group.');
    }

    expect(running.engine.leaveGroup(idOf(ada))).toEqual({ status: 'left' });
    await settle();
    expect(groupUpdates(ada).at(-1)).toBeNull();
    expect(running.engine.joinGroup(idOf(ben), created.group.id)).toEqual({ status: 'no-group' });
    expect(running.engine.setGroupLeader(created.group.id, idOf(ada))).toEqual({ status: 'no-group' });
  });
});

describe('setGroupLeader', () => {
  it('answers no-group for an unknown group id', async () => {
    const running = await boot();
    const ada = await joinGame(running, 'Ada');
    expect(running.engine.setGroupLeader('no-such-group', idOf(ada))).toEqual({ status: 'no-group' });
  });

  it('answers not-member for an ungrouped player and for an unknown id', async () => {
    const running = await boot();
    const { ada, groupId } = await pairInGroup(running);
    const cat = await joinGame(running, 'Cat');
    await settle();
    const before = groupUpdates(ada).length;

    expect(running.engine.setGroupLeader(groupId, idOf(cat))).toEqual({ status: 'not-member' });
    expect(running.engine.setGroupLeader(groupId, 'nobody')).toEqual({ status: 'not-member' });
    await settle();
    expect(groupUpdates(ada)).toHaveLength(before);
    expect(running.engine.getGroup(idOf(ada))?.leaderId).toBe(idOf(ada));
  });

  it('changes the lead and sends every member the group with the new leader', async () => {
    const running = await boot();
    const { ada, ben, groupId } = await pairInGroup(running);

    const result = running.engine.setGroupLeader(groupId, idOf(ben));
    const changed = expectedGroup(groupId, ben, [
      [ada, 'Ada'],
      [ben, 'Ben'],
    ]);
    expect(result).toEqual({ status: 'set', group: changed });
    expect(running.engine.getGroup(idOf(ada))).toEqual(changed);

    await settle();
    expect(groupUpdates(ada).at(-1)).toEqual(changed);
    expect(groupUpdates(ben).at(-1)).toEqual(changed);
  });

  it('answers set for the current leader and sends nobody anything', async () => {
    const running = await boot();
    const { ada, ben, groupId } = await pairInGroup(running);
    await settle();
    const beforeAda = groupUpdates(ada).length;
    const beforeBen = groupUpdates(ben).length;

    const result = running.engine.setGroupLeader(groupId, idOf(ada));
    expect(result.status).toBe('set');
    await settle();
    expect(groupUpdates(ada)).toHaveLength(beforeAda);
    expect(groupUpdates(ben)).toHaveLength(beforeBen);
  });
});

describe('broadcastToGroup', () => {
  it('reaches every member wherever they stand and no one else', async () => {
    const running = await boot();
    const { ada, ben, groupId } = await pairInGroup(running);
    const cat = await joinGame(running, 'Cat');
    ben.send({ type: 'player:command', input: 'go east' });
    await until(() => running.engine.getPlayerRoomId(idOf(ben)) === 'annex');
    expect(running.engine.getPlayerRoomId(idOf(ada))).toBe('hub');
    expect(running.engine.getPlayerRoomId(idOf(cat))).toBe('hub');

    running.engine.broadcastToGroup(groupId, { type: 'system', content: 'The party hears a horn.' });
    await settle();

    expect(outputs(ada).filter((c) => c === 'The party hears a horn.')).toHaveLength(1);
    expect(outputs(ben).filter((c) => c === 'The party hears a horn.')).toHaveLength(1);
    expect(outputs(cat)).not.toContain('The party hears a horn.');
  });

  it('reaches nobody for an unknown group id', async () => {
    const running = await boot();
    const ada = await joinGame(running, 'Ada');
    running.engine.createGroup(idOf(ada));

    running.engine.broadcastToGroup('no-such-group', { type: 'system', content: 'Lost horn.' });
    await settle();
    expect(outputs(ada)).not.toContain('Lost horn.');
  });
});

describe('a call from inside a hook', () => {
  it('takes effect at once, so the group exists right after the join', async () => {
    const running = await boot(true);
    const ada = await joinGame(running, 'Ada');
    const group = running.engine.getGroup(idOf(ada));
    expect(group).toBeDefined();
    expect(group?.leaderId).toBe(idOf(ada));
    expect(group?.members).toEqual([{ id: idOf(ada), username: 'Ada' }]);
    await until(() => groupUpdates(ada).some((g) => g !== null));
    expect(groupUpdates(ada).filter((g) => g !== null)).toEqual([group]);
  });
});

// ── Telnet ──────────────────────────────────────────

// The transport is driven through a stub host that keeps the connection it is
// handed, so a test sends the message directly and reads what reaches the wire.
// The engine is not involved: this is only about what the transport prints.
interface TelnetRig {
  readonly connection: IPlayerConnection;
  readonly lines: string[];
  readonly socket: NetSocket;
}

const telnetTransports: TelnetTransport[] = [];
const telnetSockets: NetSocket[] = [];

afterEach(async () => {
  for (const socket of telnetSockets.splice(0)) {
    socket.destroy();
  }
  for (const transport of telnetTransports.splice(0)) {
    await transport.stop();
  }
});

async function openTelnet(): Promise<TelnetRig> {
  const transport = new TelnetTransport({ port: 0 });
  telnetTransports.push(transport);

  let captured: IPlayerConnection | undefined;
  const host: ITransportHost = {
    received: (connection: IPlayerConnection, _message: ClientMessage) => {
      captured = connection;
    },
    disconnected: () => {},
    logger: silent,
    health: () => ({ ready: true, players: 0, rooms: 0 }),
  };
  await transport.start(host);

  const port = transport.getPort();
  if (port === undefined) {
    throw new Error('Telnet has no bound port.');
  }

  const lines: string[] = [];
  let pending = '';
  const socket = createConnection({ port, host: '127.0.0.1' });
  telnetSockets.push(socket);
  socket.on('data', (chunk: Buffer) => {
    pending += chunk.toString('utf8');
    let newline = pending.indexOf('\n');
    while (newline !== -1) {
      lines.push(pending.slice(0, newline).replace(/\r$/, ''));
      pending = pending.slice(newline + 1);
      newline = pending.indexOf('\n');
    }
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject);
    socket.once('connect', resolve);
  });
  socket.write('Ada\n');
  await until(() => captured !== undefined);
  if (captured === undefined) {
    throw new Error('The host never saw the connection.');
  }
  return { connection: captured, lines, socket };
}

// A marker line after the message under test: lines arrive in order, so once
// it is seen everything sent before it has been written or skipped.
async function flush(rig: TelnetRig, marker: string): Promise<void> {
  rig.connection.send({ type: 'game:output', data: { type: 'system', content: marker } });
  await until(() => rig.lines.includes(marker));
}

const ada = { id: 'a', username: 'Ada' };
const ben = { id: 'b', username: 'Ben' };
const pair: IGroupPublic = { id: 'g', leaderId: 'a', members: [ada, ben] };

describe('group:update over telnet', () => {
  it('prints the members in order with the leader marked in place', async () => {
    const rig = await openTelnet();
    rig.connection.send({ type: 'group:update', data: pair });
    await flush(rig, 'done');
    expect(rig.lines.filter((l) => l.startsWith('Group:'))).toEqual(['Group: Ada (leader), Ben']);
  });

  it('prints nothing for the same group again', async () => {
    const rig = await openTelnet();
    rig.connection.send({ type: 'group:update', data: pair });
    rig.connection.send({ type: 'group:update', data: { ...pair, members: [ada, ben] } });
    await flush(rig, 'done');
    expect(rig.lines.filter((l) => l.startsWith('Group:'))).toHaveLength(1);
  });

  it('says the player is in no group after a group, once', async () => {
    const rig = await openTelnet();
    rig.connection.send({ type: 'group:update', data: pair });
    rig.connection.send({ type: 'group:update', data: null });
    rig.connection.send({ type: 'group:update', data: null });
    await flush(rig, 'done');
    expect(rig.lines.filter((l) => l === 'You are not in a group.')).toHaveLength(1);
  });

  it('prints nothing for a null on a fresh connection', async () => {
    const rig = await openTelnet();
    rig.connection.send({ type: 'group:update', data: null });
    await flush(rig, 'done');
    expect(rig.lines.filter((l) => l.startsWith('Group:') || l === 'You are not in a group.')).toEqual([]);
  });
});
