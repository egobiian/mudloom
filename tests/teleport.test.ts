import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConnection } from 'node:net';
import { setImmediate, setTimeout } from 'node:timers';

import { afterEach, describe, expect, it } from 'vitest';

import { PROTOCOL_VERSION } from '@mudloom/shared';
import type { GameOutput, IRoomState, PlayerNotification, TeleportResult } from '@mudloom/shared';
import { io as ioClient } from 'socket.io-client';

// Straight from source by relative .ts path, the same reasoning every other
// suite in this repository gives for its own imports.
import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type { ServerMessage } from '../packages/server/src/net/transport.ts';
import { makeSqliteStores } from '../packages/storage-sqlite/src/index.ts';
import type { ITransport } from '../packages/server/src/net/transport.ts';
import { MemoryTransport } from '../packages/transport-memory/src/index.ts';
import type { IMemoryClient } from '../packages/transport-memory/src/index.ts';
import { SocketIOTransport } from '../packages/transport-socketio/src/index.ts';
import { TelnetTransport } from '../packages/transport-telnet/src/index.ts';

// This file owns movePlayerTo: reaching a room by its id instead of through an
// exit, and what that shares with movePlayer — the hooks, the notices, the
// deferral from inside a hook and the bound on a chain of world moves.

// One macrotask: a join is async (it waits on the store), and a setImmediate
// callback runs after the microtask queue it settles on has drained.
function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

const POLL_INTERVAL_MS = 2;
const WAIT_TIMEOUT_MS = 5_000;

// Waits on a condition the engine itself reports, never on a duration guessed
// in advance. Rejects, naming what it was waiting for, past WAIT_TIMEOUT_MS.
function waitUntil(predicate: () => boolean, description: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();

    const poll = (): void => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() - startedAt > WAIT_TIMEOUT_MS) {
        reject(new Error(`Timed out waiting for: ${description}`));
        return;
      }
      setTimeout(poll, POLL_INTERVAL_MS);
    };

    poll();
  });
}

interface LogEntry {
  readonly message: string;
  readonly context: Record<string, unknown> | undefined;
}

interface RecordingLogger extends ILogger {
  readonly errors: LogEntry[];
}

function makeLogger(): RecordingLogger {
  const errors: LogEntry[] = [];
  return {
    errors,
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: (message: string, context?: Record<string, unknown>) => {
      errors.push({ message, context });
    },
  };
}

const STUCK_MESSAGE = 'Stopped a chain of moves the world kept ordering for one player';
const SCHEDULED_NO_ROOM_MESSAGE = 'A scheduled move asked for a room this world does not declare';

// The limit the engine holds, restated: it is not exported, and this suite
// proves the number the engine actually enforces is this one.
const WORLD_MOVE_LIMIT = 40;

const directories: string[] = [];
const stoppers: (() => Promise<void>)[] = [];

afterEach(async () => {
  // Every engine stopped and every client closed, even after a failed
  // assertion: a suite that hangs here is something holding the event loop.
  for (const stop of stoppers.splice(0)) {
    await stop();
  }
  for (const dir of directories.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

// A world of the rooms given, in a directory of its own. Node caches an import
// by URL, so a second test writing a different room to a path an earlier test
// already imported would silently get the earlier module back; a fresh
// directory per world is what keeps every test on its own source.
async function writeWorld(rooms: Record<string, string>, into?: string): Promise<string> {
  const dir = into ?? (await mkdtemp(join(tmpdir(), 'mudloom-teleport-')));
  if (into === undefined) {
    directories.push(dir);
  }
  await mkdir(join(dir, 'rooms'), { recursive: true });
  // Empty rather than absent: the loader only fails on a missing directory.
  await mkdir(join(dir, 'commands'), { recursive: true });
  for (const [file, source] of Object.entries(rooms)) {
    await writeFile(join(dir, 'rooms', `${file}.ts`), source, 'utf8');
  }
  return dir;
}

function roomSource(body: string): string {
  return `export default {\n${body}\n};\n`;
}

const HUB_PLAIN = roomSource(`id: 'hub', name: 'Hub', start: true, exits: {},`);
const VAULT_PLAIN = roomSource(`id: 'vault', name: 'Vault', exits: {},`);

// Every hook below reports to the player it ran for, through the one channel a
// fixture module has to the test: the connection. What it reports is read off
// the engine at the moment the hook ran, which is what lets a test see where
// the player stood when each one did.
const HUB_HOOKED = roomSource(`
  id: 'hub', name: 'Hub', start: true, exits: {},
  onEnter(playerId, engine) {
    const here = engine.getRoom('hub').players.some((p) => p.id === playerId);
    engine.sendTo(playerId, { type: 'system', content: 'enter:hub:' + engine.getPlayerRoomId(playerId) + ':listed=' + here });
  },
  onLeave(playerId, engine) {
    const here = engine.getRoom('hub').players.some((p) => p.id === playerId);
    engine.sendTo(playerId, { type: 'system', content: 'leave:hub:' + engine.getPlayerRoomId(playerId) + ':listed=' + here });
  },
`);

const VAULT_HOOKED = roomSource(`
  id: 'vault', name: 'Vault', exits: {},
  onEnter(playerId, engine) {
    const here = engine.getRoom('vault').players.some((p) => p.id === playerId);
    engine.sendTo(playerId, { type: 'system', content: 'enter:vault:' + engine.getPlayerRoomId(playerId) + ':listed=' + here });
  },
  onLeave(playerId, engine) {
    engine.sendTo(playerId, { type: 'system', content: 'leave:vault' });
  },
`);

interface Running {
  readonly engine: GameEngine;
  readonly logger: RecordingLogger;
  join(username: string): Promise<Player>;
}

interface Player {
  readonly client: IMemoryClient;
  readonly id: string;
}

function welcomeId(client: IMemoryClient): string {
  const welcome = client.received.find((message) => message.type === 'game:welcome');
  if (welcome === undefined || welcome.type !== 'game:welcome') {
    throw new Error('Expected a game:welcome.');
  }
  return welcome.data.playerId;
}

async function run(gamePath: string, pulseMs?: number): Promise<Running> {
  const logger = makeLogger();
  const transport = new MemoryTransport();
  const config = {
    name: 'Teleport Test World',
    gamePath,
    logger,
    // The default, as everywhere in this suite: nothing on disk, nothing shared.
    stores: makeSqliteStores({ dbPath: ':memory:', logger }),
    transports: [transport],
  };
  // Spread only when asked for: an explicit undefined is not a missing key
  // under exactOptionalPropertyTypes, and leaving it out asks for the default.
  const engine = new GameEngine(pulseMs === undefined ? config : { ...config, pulseMs });
  const clients: IMemoryClient[] = [];
  stoppers.push(async () => {
    for (const client of clients) {
      client.close();
    }
    await engine.stop();
  });
  await engine.loadWorld();
  await engine.start();

  return {
    engine,
    logger,
    join: async (username) => {
      const client = transport.connect();
      clients.push(client);
      client.send({ type: 'player:join', username });
      await settle();
      return { client, id: welcomeId(client) };
    },
  };
}

function expectMoved(result: TeleportResult): IRoomState {
  if (result.status !== 'moved') {
    throw new Error(`Expected 'moved', got '${result.status}'.`);
  }
  return result.room;
}

function contentsFrom(client: IMemoryClient, from: number): string[] {
  return client.received
    .slice(from)
    .flatMap((message: ServerMessage) => (message.type === 'game:output' ? [message.data.content] : []));
}

function typesFrom(client: IMemoryClient, from: number): string[] {
  return client.received.slice(from).map((message) => message.type);
}

function notifications(client: IMemoryClient, from: number, type: 'room:playerJoined' | 'room:playerLeft'): PlayerNotification[] {
  return client.received.slice(from).flatMap((message) => (message.type === type ? [message.data] : []));
}

function idsIn(engine: GameEngine, roomId: string): string[] {
  return engine.getRoom(roomId)?.players.map((player) => player.id) ?? [];
}

describe('moving a player to a room by its id', () => {
  it('answers moved with the destination state, updates both occupant lists and sends the mover room:update', async () => {
    const { engine, join } = await run(await writeWorld({ hub: HUB_PLAIN, vault: VAULT_PLAIN }));
    const ada = await join('Ada');
    const mark = ada.client.received.length;

    const room = expectMoved(engine.movePlayerTo(ada.id, 'vault'));

    expect(room.id).toBe('vault');
    expect(room.name).toBe('Vault');
    expect(room.players.map((player) => player.username)).toEqual(['Ada']);
    expect(idsIn(engine, 'hub')).toEqual([]);
    expect(idsIn(engine, 'vault')).toEqual([ada.id]);
    expect(engine.getPlayerRoomId(ada.id)).toBe('vault');

    const updates = ada.client.received.slice(mark).flatMap((message) => (message.type === 'room:update' ? [message.data] : []));
    expect(updates).toEqual([room]);
  });

  it('tells the origin who left and where, the destination who arrived and from where, and the mover neither', async () => {
    const { engine, join } = await run(await writeWorld({ hub: HUB_PLAIN, vault: VAULT_PLAIN }));
    const ada = await join('Ada');
    const bob = await join('Bob');
    const cy = await join('Cy');
    expectMoved(engine.movePlayerTo(cy.id, 'vault'));
    const marks = {
      ada: ada.client.received.length,
      bob: bob.client.received.length,
      cy: cy.client.received.length,
    };

    expectMoved(engine.movePlayerTo(ada.id, 'vault'));

    const left = notifications(bob.client, marks.bob, 'room:playerLeft');
    expect(left).toHaveLength(1);
    expect(left[0]?.player).toEqual({ id: ada.id, username: 'Ada' });
    expect(left[0]?.destination).toBe('Vault');
    expect(notifications(bob.client, marks.bob, 'room:playerJoined')).toEqual([]);

    const joined = notifications(cy.client, marks.cy, 'room:playerJoined');
    expect(joined).toHaveLength(1);
    expect(joined[0]?.player).toEqual({ id: ada.id, username: 'Ada' });
    expect(joined[0]?.origin).toBe('Hub');
    expect(notifications(cy.client, marks.cy, 'room:playerLeft')).toEqual([]);

    expect(notifications(ada.client, marks.ada, 'room:playerLeft')).toEqual([]);
    expect(notifications(ada.client, marks.ada, 'room:playerJoined')).toEqual([]);
  });

  it('runs the origin onLeave while the player is still there, then the destination onEnter once they have arrived', async () => {
    const { engine, join } = await run(await writeWorld({ hub: HUB_HOOKED, vault: VAULT_HOOKED }));
    const ada = await join('Ada');
    const mark = ada.client.received.length;

    expectMoved(engine.movePlayerTo(ada.id, 'vault'));

    expect(contentsFrom(ada.client, mark)).toEqual([
      'leave:hub:hub:listed=true',
      'enter:vault:vault:listed=true',
    ]);
    // The room's own state lands between the two hooks.
    expect(typesFrom(ada.client, mark)).toEqual(['game:output', 'room:update', 'game:output']);
  });

  it('names the room as narrative after room:update when asked to announce', async () => {
    const { engine, join } = await run(await writeWorld({ hub: HUB_PLAIN, vault: VAULT_PLAIN }));
    const ada = await join('Ada');
    const mark = ada.client.received.length;

    expectMoved(engine.movePlayerTo(ada.id, 'vault', { announce: true }));

    const after = ada.client.received.slice(mark);
    expect(after.map((message) => message.type)).toEqual(['room:update', 'game:output']);
    const output = after[1];
    expect(output?.type === 'game:output' ? output.data : undefined).toEqual({ type: 'narrative', content: 'Vault' });
  });

  it('sends no output at all without announce', async () => {
    const { engine, join } = await run(await writeWorld({ hub: HUB_PLAIN, vault: VAULT_PLAIN }));
    const ada = await join('Ada');
    const mark = ada.client.received.length;

    expectMoved(engine.movePlayerTo(ada.id, 'vault'));
    expectMoved(engine.movePlayerTo(ada.id, 'hub', { announce: false }));

    expect(contentsFrom(ada.client, mark)).toEqual([]);
  });

  it('reaches a room that no exit leads to', async () => {
    const { engine, join } = await run(await writeWorld({ hub: HUB_PLAIN, vault: VAULT_PLAIN }));
    const ada = await join('Ada');

    expect(engine.getRoom('hub')?.exits).toEqual([]);
    expect(expectMoved(engine.movePlayerTo(ada.id, 'vault')).id).toBe('vault');
    expect(engine.movePlayer(ada.id, 'north').status).toBe('no-exit');
  });
});

describe('a move to a room that cannot be reached', () => {
  it('answers no-room for an unknown id and leaves the player, the occupants and the hooks alone', async () => {
    const { engine, join } = await run(await writeWorld({ hub: HUB_HOOKED, vault: VAULT_HOOKED }));
    const ada = await join('Ada');
    const bob = await join('Bob');
    const marks = { ada: ada.client.received.length, bob: bob.client.received.length };

    expect(engine.movePlayerTo(ada.id, 'nowhere')).toEqual({ status: 'no-room' });
    expect(engine.movePlayerTo(ada.id, '')).toEqual({ status: 'no-room' });

    expect(engine.getPlayerRoomId(ada.id)).toBe('hub');
    expect(idsIn(engine, 'hub').sort()).toEqual([ada.id, bob.id].sort());
    expect(idsIn(engine, 'vault')).toEqual([]);
    expect(ada.client.received.length).toBe(marks.ada);
    expect(bob.client.received.length).toBe(marks.bob);
  });

  it('answers no-player for a player who is not connected', async () => {
    const { engine } = await run(await writeWorld({ hub: HUB_PLAIN, vault: VAULT_PLAIN }));

    expect(engine.movePlayerTo('nobody', 'vault')).toEqual({ status: 'no-player' });
  });

  it('answers no-player for a player whose connection has closed', async () => {
    const { engine, join } = await run(await writeWorld({ hub: HUB_PLAIN, vault: VAULT_PLAIN }));
    const ada = await join('Ada');
    ada.client.close();
    await settle();

    expect(engine.movePlayerTo(ada.id, 'vault')).toEqual({ status: 'no-player' });
  });

  it('answers no-player on an engine that has not started', async () => {
    const logger = makeLogger();
    const gamePath = await writeWorld({ hub: HUB_PLAIN, vault: VAULT_PLAIN });
    const engine = new GameEngine({
      name: 'Not Started',
      gamePath,
      logger,
      stores: makeSqliteStores({ dbPath: ':memory:', logger }),
      transports: [],
    });
    await engine.loadWorld();

    expect(engine.movePlayerTo('anyone', 'vault')).toEqual({ status: 'no-player' });
    expect(engine.movePlayerTo('anyone', 'nowhere')).toEqual({ status: 'no-player' });
  });

  // broken-world is not covered: it needs a player whose room the world does
  // not declare, and nothing public can produce one. A world edited between
  // runs is reconciled at join, so the only way there is to reach into the
  // engine's private state.
});

describe('a move to the room the player is already in', () => {
  it('answers moved with the state, runs no hooks and sends nobody anything, announce or not', async () => {
    const { engine, join } = await run(await writeWorld({ hub: HUB_HOOKED, vault: VAULT_HOOKED }));
    const ada = await join('Ada');
    const bob = await join('Bob');
    const marks = { ada: ada.client.received.length, bob: bob.client.received.length };

    const plain = expectMoved(engine.movePlayerTo(ada.id, 'hub'));
    const announced = expectMoved(engine.movePlayerTo(ada.id, 'hub', { announce: true }));

    expect(plain.id).toBe('hub');
    expect(plain.players.map((player) => player.username).sort()).toEqual(['Ada', 'Bob']);
    expect(announced).toEqual(plain);
    expect(ada.client.received.length).toBe(marks.ada);
    expect(bob.client.received.length).toBe(marks.bob);
    expect(idsIn(engine, 'hub').sort()).toEqual([ada.id, bob.id].sort());
  });
});

describe('a move ordered from inside a hook', () => {
  const TRAP = roomSource(`
    id: 'trap', name: 'Trap', exits: {},
    onEnter(playerId, engine) {
      const result = engine.movePlayerTo(playerId, 'vault');
      engine.sendTo(playerId, { type: 'system', content: 'status:' + result.status + ':at:' + engine.getPlayerRoomId(playerId) });
    },
  `);

  it('answers scheduled, leaves the player where they are when the hook returns, and moves them on the next pulse', async () => {
    const world = await writeWorld({ hub: HUB_PLAIN, vault: VAULT_PLAIN, trap: TRAP });
    const { engine, join } = await run(world, 5);
    const ada = await join('Ada');
    const mark = ada.client.received.length;

    expectMoved(engine.movePlayerTo(ada.id, 'trap'));

    // Synchronous: no pulse can have run between the call and this read.
    expect(engine.getPlayerRoomId(ada.id)).toBe('trap');
    expect(contentsFrom(ada.client, mark)).toEqual(['status:scheduled:at:trap']);

    await waitUntil(() => engine.getPlayerRoomId(ada.id) === 'vault', 'the player to arrive in the vault');
    expect(idsIn(engine, 'trap')).toEqual([]);
    expect(idsIn(engine, 'vault')).toEqual([ada.id]);
  });

  it('logs an error naming the player, the room and the target when a scheduled move names no room, and moves nobody', async () => {
    const lost = roomSource(`
      id: 'lost', name: 'Lost', exits: {},
      onEnter(playerId, engine) {
        engine.movePlayerTo(playerId, 'nowhere');
      },
    `);
    const { engine, logger, join } = await run(await writeWorld({ hub: HUB_PLAIN, lost }), 5);
    const ada = await join('Ada');

    expectMoved(engine.movePlayerTo(ada.id, 'lost'));
    await waitUntil(
      () => logger.errors.some((entry) => entry.message === SCHEDULED_NO_ROOM_MESSAGE),
      'the scheduled no-room report',
    );

    const entry = logger.errors.find((candidate) => candidate.message === SCHEDULED_NO_ROOM_MESSAGE);
    expect(entry?.context).toMatchObject({ player: 'Ada', room: 'lost', target: 'nowhere' });
    expect(engine.getPlayerRoomId(ada.id)).toBe('lost');
    expect(idsIn(engine, 'lost')).toEqual([ada.id]);
  });
});

describe('a chain of moves the world keeps ordering', () => {
  // Two rooms handing the player back and forth with a way out of each.
  const PING = roomSource(`
    id: 'ping', name: 'Ping', exits: { out: 'hub' },
    onEnter(playerId, engine) {
      engine.sendTo(playerId, { type: 'system', content: 'enter:ping' });
      engine.movePlayerTo(playerId, 'pong');
    },
  `);
  const PONG = roomSource(`
    id: 'pong', name: 'Pong', exits: { out: 'hub' },
    onEnter(playerId, engine) {
      engine.sendTo(playerId, { type: 'system', content: 'enter:pong' });
      engine.movePlayerTo(playerId, 'ping');
    },
  `);

  const enters = (client: IMemoryClient, from: number): number =>
    contentsFrom(client, from).filter((line) => line.startsWith('enter:')).length;

  async function waitForPulses(engine: GameEngine, count: number): Promise<void> {
    const target = engine.getPulseCount() + count;
    await waitUntil(() => engine.getPulseCount() >= target, `${count} more pulses`);
  }

  const stuckReports = (logger: RecordingLogger): LogEntry[] =>
    logger.errors.filter((entry) => entry.message === STUCK_MESSAGE);

  it('stops at the limit with one report, and the player can then walk out with an ordinary move', async () => {
    const { engine, logger, join } = await run(await writeWorld({ hub: HUB_PLAIN, ping: PING, pong: PONG }), 3);
    const ada = await join('Ada');
    const mark = ada.client.received.length;

    expectMoved(engine.movePlayerTo(ada.id, 'ping'));
    await waitUntil(() => stuckReports(logger).length > 0, 'the stuck report');
    const stoppedIn = engine.getPlayerRoomId(ada.id);
    await waitForPulses(engine, 5);

    // The move the player asked for, then exactly the limit's worth the world did.
    expect(enters(ada.client, mark)).toBe(1 + WORLD_MOVE_LIMIT);
    expect(stuckReports(logger)).toHaveLength(1);
    expect(stuckReports(logger)[0]?.context).toMatchObject({ player: 'Ada', limit: WORLD_MOVE_LIMIT });

    expect(['ping', 'pong']).toContain(stoppedIn);
    // Held there: nothing is scheduled any more, so a pulse moves nobody.
    expect(engine.getPlayerRoomId(ada.id)).toBe(stoppedIn);

    expect(engine.movePlayer(ada.id, 'out').status).toBe('moved');
    await waitForPulses(engine, 3);
    expect(engine.getPlayerRoomId(ada.id)).toBe('hub');
    expect(stuckReports(logger)).toHaveLength(1);
  });

  it('counts exit moves and room moves against the same limit', async () => {
    const a = roomSource(`
      id: 'a', name: 'A', exits: { next: 'b' },
      onEnter(playerId, engine) {
        engine.sendTo(playerId, { type: 'system', content: 'enter:a' });
        engine.movePlayer(playerId, 'next');
      },
    `);
    const b = roomSource(`
      id: 'b', name: 'B', exits: { out: 'hub' },
      onEnter(playerId, engine) {
        engine.sendTo(playerId, { type: 'system', content: 'enter:b' });
        engine.movePlayerTo(playerId, 'a');
      },
    `);
    const { engine, logger, join } = await run(await writeWorld({ hub: HUB_PLAIN, a, b }), 3);
    const ada = await join('Ada');
    const mark = ada.client.received.length;

    expectMoved(engine.movePlayerTo(ada.id, 'a'));
    await waitUntil(() => stuckReports(logger).length > 0, 'the stuck report');
    await waitForPulses(engine, 5);

    // Counted apart, each kind would have gone on to the limit by itself.
    expect(enters(ada.client, mark)).toBe(1 + WORLD_MOVE_LIMIT);
    expect(stuckReports(logger)).toHaveLength(1);
  });

  it('does not spend the count on a scheduled move to the room the player is already in', async () => {
    const spin = roomSource(`
      id: 'spin', name: 'Spin', exits: {},
      onEnter(playerId, engine) {
        engine.sendTo(playerId, { type: 'system', content: 'enter:spin' });
        for (let i = 0; i < ${WORLD_MOVE_LIMIT + 20}; i += 1) {
          engine.movePlayerTo(playerId, 'spin');
        }
        engine.movePlayerTo(playerId, 'ping');
      },
    `);
    const { engine, logger, join } = await run(await writeWorld({ hub: HUB_PLAIN, spin, ping: PING, pong: PONG }), 3);
    const ada = await join('Ada');
    const mark = ada.client.received.length;

    expectMoved(engine.movePlayerTo(ada.id, 'spin'));
    await waitUntil(() => stuckReports(logger).length > 0, 'the stuck report');
    await waitForPulses(engine, 5);

    const lines = contentsFrom(ada.client, mark);
    // The spin room's hook ran once: staying put runs none.
    expect(lines.filter((line) => line === 'enter:spin')).toHaveLength(1);
    // Had the stay-put requests been counted, the ping-pong would never have started.
    expect(lines.filter((line) => line === 'enter:ping' || line === 'enter:pong')).toHaveLength(WORLD_MOVE_LIMIT);
    expect(stuckReports(logger)).toHaveLength(1);
  });
});

describe('a teleported position', () => {
  it('survives an engine restart against the same file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mudloom-teleport-restart-'));
    directories.push(dir);
    const gamePath = join(dir, 'game');
    const dbPath = join(dir, 'world.db');
    await writeWorld({ hub: HUB_PLAIN, vault: VAULT_PLAIN }, gamePath);
    const logger = makeLogger();

    // The first run, stopped before the second starts: an in-memory database
    // would not outlive it, and this is the form of the claim that matters.
    const firstTransport = new MemoryTransport();
    const first = new GameEngine({
      name: 'Teleport Restart World',
      gamePath,
      logger,
      stores: makeSqliteStores({ dbPath, logger }),
      transports: [firstTransport],
    });
    await first.loadWorld();
    await first.start();
    let playerId: string;
    try {
      const client = firstTransport.connect();
      client.send({ type: 'player:join', username: 'Ada' });
      await settle();
      playerId = welcomeId(client);

      expectMoved(first.movePlayerTo(playerId, 'vault'));
      client.close();
    } finally {
      await first.stop();
    }

    const secondTransport = new MemoryTransport();
    const second = new GameEngine({
      name: 'Teleport Restart World',
      gamePath,
      logger,
      stores: makeSqliteStores({ dbPath, logger }),
      transports: [secondTransport],
    });
    await second.loadWorld();
    await second.start();
    try {
      const client = secondTransport.connect();
      client.send({ type: 'player:join', username: 'Ada' });
      await settle();

      const welcome = client.received.find((message) => message.type === 'game:welcome');
      if (welcome === undefined || welcome.type !== 'game:welcome') {
        throw new Error('Expected a game:welcome.');
      }
      expect(welcome.data.playerId).toBe(playerId);
      expect(welcome.data.room.id).toBe('vault');
      expect(second.getPlayerRoomId(playerId)).toBe('vault');
      client.close();
    } finally {
      await second.stop();
    }
    expect(logger.errors).toEqual([]);
  });
});

// What a hook does after it has stopped being the synchronous body of a call:
// past an await, or in a timer it started. Every world below that could loop
// keeps its own hard count of hops and stops moving at HOP_CAP, so a bound that
// does not hold fails an assertion on the count instead of hanging the runner.
const HOP_CAP = 200;

interface Probe {
  hops: number;
  // The pulse the engine was on at each hop, which is how a test sees that the
  // world went through a macrotask between two of them.
  pulses: number[];
  statuses: string[];
  rooms: (string | undefined)[];
  pulseCount: () => number;
  fire: () => void;
  release: () => void;
  gate: Promise<void>;
}

let probeCounter = 0;

// A probe the fixture modules reach through globalThis under a key of its own,
// removed when the test ends. The only channel a world file written to a temp
// directory has back to the test besides the connection.
function installProbe(): { key: string; probe: Probe } {
  probeCounter += 1;
  const key = `__mudloomHookScope_${process.pid}_${probeCounter}`;
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const probe: Probe = {
    hops: 0,
    pulses: [],
    statuses: [],
    rooms: [],
    pulseCount: () => 0,
    fire: () => {},
    release,
    gate,
  };
  Reflect.set(globalThis, key, probe);
  stoppers.push(async () => {
    Reflect.deleteProperty(globalThis, key);
  });
  return { key, probe };
}

type MoveKind = 'exit' | 'room';
type Resumption = 'await' | 'timer';

// The call a hook makes to ask for a move, in the form under test.
function moveCall(kind: MoveKind, other: string): string {
  return kind === 'exit'
    ? `engine.movePlayer(playerId, 'next')`
    : `engine.movePlayerTo(playerId, '${other}')`;
}

// A room whose hook hands the player to the other one after an await or from a
// timer, and stops of its own accord at HOP_CAP.
function handingRoom(id: string, other: string, key: string, kind: MoveKind, how: Resumption): string {
  const prelude = `
    const probe = globalThis['${key}'];
    probe.hops += 1;
    probe.pulses.push(probe.pulseCount());
    const hop = () => {
      if (probe.hops >= ${HOP_CAP}) return;
      ${moveCall(kind, other)};
    };`;
  const body =
    how === 'await'
      ? `async onEnter(playerId, engine) {${prelude}
    await null;
    hop();
  },`
      : `onEnter(playerId, engine) {${prelude}
    setTimeout(hop, 0);
  },`;
  return roomSource(`id: '${id}', name: '${id}', exits: { next: '${other}', out: 'hub' },\n${body}`);
}

function stuckReportsOf(logger: RecordingLogger): LogEntry[] {
  return logger.errors.filter((entry) => entry.message === STUCK_MESSAGE);
}

async function pulses(engine: GameEngine, count: number): Promise<void> {
  const target = engine.getPulseCount() + count;
  await waitUntil(() => engine.getPulseCount() >= target, `${count} more pulses`);
}

describe('a hook that is no longer on the stack is still the world', () => {
  const LIMIT_AND_ONE = 1 + WORLD_MOVE_LIMIT;

  describe.each([
    { how: 'await' as const, kind: 'exit' as const, call: 'movePlayer' },
    { how: 'await' as const, kind: 'room' as const, call: 'movePlayerTo' },
    { how: 'timer' as const, kind: 'exit' as const, call: 'movePlayer' },
    { how: 'timer' as const, kind: 'room' as const, call: 'movePlayerTo' },
  ])('$call after $how', ({ how, kind, call }) => {
    it('answers scheduled, leaves the player where they are, and lands the move on a later pulse', async () => {
      const { key, probe } = installProbe();
      const target = roomSource(`
        id: 'trap', name: 'Trap', exits: { out: 'vault' },
        ${how === 'await' ? 'async ' : ''}onEnter(playerId, engine) {
          const probe = globalThis['${key}'];
          const ask = () => {
            const result = ${kind === 'exit' ? `engine.movePlayer(playerId, 'out')` : `engine.movePlayerTo(playerId, 'vault')`};
            probe.statuses.push(result.status);
            probe.rooms.push(engine.getPlayerRoomId(playerId));
          };
          ${how === 'await' ? 'await null; ask();' : 'setTimeout(ask, 0);'}
        },
      `);
      const { engine, join } = await run(await writeWorld({ hub: HUB_PLAIN, vault: VAULT_PLAIN, trap: target }), 5);
      probe.pulseCount = () => engine.getPulseCount();
      const ada = await join('Ada');

      expectMoved(engine.movePlayerTo(ada.id, 'trap'));
      await waitUntil(() => probe.statuses.length > 0, `the ${call} answer`);

      // Read by the hook on the line after the call: nothing can have moved
      // the player between the two but the call itself.
      expect(probe.statuses).toEqual(['scheduled']);
      expect(probe.rooms).toEqual(['trap']);

      await waitUntil(() => engine.getPlayerRoomId(ada.id) === 'vault', 'the scheduled move to land');
      expect(idsIn(engine, 'trap')).toEqual([]);
      expect(idsIn(engine, 'vault')).toEqual([ada.id]);
    });

    it('stops a chain of such moves at the limit, with one report, and a pulse between hops', async () => {
      const { key, probe } = installProbe();
      const rooms = {
        hub: HUB_PLAIN,
        ping: handingRoom('ping', 'pong', key, kind, how),
        pong: handingRoom('pong', 'ping', key, kind, how),
      };
      const { engine, logger, join } = await run(await writeWorld(rooms), 3);
      probe.pulseCount = () => engine.getPulseCount();
      const ada = await join('Ada');

      expectMoved(engine.movePlayerTo(ada.id, 'ping'));
      await waitUntil(
        () => stuckReportsOf(logger).length > 0 || probe.hops >= HOP_CAP,
        'the chain to be stopped or to reach the test cap',
      );
      await pulses(engine, 5);

      // The move the player asked for, then exactly the limit's worth.
      expect(probe.hops).toBe(LIMIT_AND_ONE);
      expect(stuckReportsOf(logger)).toHaveLength(1);
      expect(stuckReportsOf(logger)[0]?.context).toMatchObject({ player: 'Ada', limit: WORLD_MOVE_LIMIT });
      // Hops were spread over pulses rather than run on one turn of the loop.
      expect(new Set(probe.pulses).size).toBeGreaterThan(1);
      expect(['ping', 'pong']).toContain(engine.getPlayerRoomId(ada.id));
    });
  });
});

describe('who a command counts as', () => {
  function probeCommand(key: string): string {
    return `
export default {
  name: 'probe',
  description: 'Asks to be moved and reports the answer.',
  usage: 'probe',
  execute(playerId, _args, engine) {
    const probe = globalThis['${key}'];
    probe.statuses.push(engine.movePlayerTo(playerId, 'vault').status);
    probe.rooms.push(engine.getPlayerRoomId(playerId));
  },
};
`;
  }

  // Two rooms that fire the probe's client command: from inside the hook, and
  // from a callback the hook scheduled for after it has returned.
  async function worldWithProbe(key: string): Promise<string> {
    const now = roomSource(`
      id: 'now', name: 'Now', exits: {},
      onEnter() { globalThis['${key}'].fire(); },
    `);
    const later = roomSource(`
      id: 'later', name: 'Later', exits: {},
      onEnter() { setImmediate(() => globalThis['${key}'].fire()); },
    `);
    const dir = await writeWorld({ hub: HUB_PLAIN, vault: VAULT_PLAIN, now, later });
    await writeFile(join(dir, 'commands', 'probe.ts'), probeCommand(key), 'utf8');
    return dir;
  }

  it('answers scheduled for an in-process command sent from a callback a hook scheduled, and lands the move on a later pulse', async () => {
    const { key, probe } = installProbe();
    const { engine, join } = await run(await worldWithProbe(key), 5);
    const ada = await join('Ada');
    probe.fire = () => ada.client.send({ type: 'player:command', input: 'probe' });

    expectMoved(engine.movePlayerTo(ada.id, 'later'));
    await waitUntil(() => probe.statuses.length > 0, 'the command to run');

    // That client is called from the hook's own descendants, so it is the world
    // acting, and the hook has long returned by the time the answer is read.
    expect(probe.statuses).toEqual(['scheduled']);
    expect(probe.rooms).toEqual(['later']);

    await waitUntil(() => engine.getPlayerRoomId(ada.id) === 'vault', 'the scheduled move to land');
    expect(idsIn(engine, 'later')).toEqual([]);
    expect(idsIn(engine, 'vault')).toEqual([ada.id]);
  });

  it('still defers a command dispatched synchronously from inside a running hook', async () => {
    const { key, probe } = installProbe();
    const { engine, join } = await run(await worldWithProbe(key), 5);
    const ada = await join('Ada');
    probe.fire = () => ada.client.send({ type: 'player:command', input: 'probe' });

    expectMoved(engine.movePlayerTo(ada.id, 'now'));

    expect(probe.statuses).toEqual(['scheduled']);
    expect(probe.rooms).toEqual(['now']);
    await waitUntil(() => engine.getPlayerRoomId(ada.id) === 'vault', 'the deferred move to land');
  });

  it('bounds a chain in which each hook sends a command whose async continuation moves the player', async () => {
    const { key, probe } = installProbe();
    const room = (id: string): string =>
      roomSource(`
        id: '${id}', name: '${id}', exits: {},
        onEnter() {
          const probe = globalThis['${key}'];
          probe.hops += 1;
          probe.pulses.push(probe.pulseCount());
          if (probe.hops >= ${HOP_CAP}) return;
          probe.fire();
        },
      `);
    const asyncCommand = `
export default {
  name: 'hop',
  description: 'Moves the player to the other room after an await.',
  usage: 'hop',
  async execute(playerId, _args, engine) {
    const here = engine.getPlayerRoomId(playerId);
    await null;
    engine.movePlayerTo(playerId, here === 'ping' ? 'pong' : 'ping');
  },
};
`;
    const dir = await writeWorld({ hub: HUB_PLAIN, ping: room('ping'), pong: room('pong') });
    await writeFile(join(dir, 'commands', 'hop.ts'), asyncCommand, 'utf8');
    const { engine, logger, join: joinAs } = await run(dir, 3);
    probe.pulseCount = () => engine.getPulseCount();
    const ada = await joinAs('Ada');
    probe.fire = () => ada.client.send({ type: 'player:command', input: 'hop' });

    expectMoved(engine.movePlayerTo(ada.id, 'ping'));
    await waitUntil(
      () => stuckReportsOf(logger).length > 0 || probe.hops >= HOP_CAP,
      'the chain to be stopped or to reach the test cap',
    );
    await pulses(engine, 5);

    expect(probe.hops).toBe(1 + WORLD_MOVE_LIMIT);
    expect(stuckReportsOf(logger)).toHaveLength(1);
    expect(new Set(probe.pulses).size).toBeGreaterThan(1);
  });
});

describe('a hook that resumes between two runs of the engine', () => {
  it('carries no move into the next run, for a player who rejoined with the same id', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mudloom-teleport-resume-'));
    directories.push(dir);
    const { key, probe } = installProbe();
    const hub = roomSource(`
      id: 'hub', name: 'Hub', start: true, exits: {},
      async onEnter(playerId, engine) {
        const probe = globalThis['${key}'];
        probe.hops += 1;
        if (probe.hops !== 1) return;
        await probe.gate;
        probe.statuses.push(engine.movePlayerTo(playerId, 'vault').status);
      },
    `);
    const gamePath = await writeWorld({ hub, vault: VAULT_PLAIN }, join(dir, 'game'));
    const logger = makeLogger();
    const transport = new MemoryTransport();
    const engine = new GameEngine({
      name: 'Teleport Resume World',
      gamePath,
      logger,
      pulseMs: 5,
      stores: makeSqliteStores({ dbPath: join(dir, 'world.db'), logger }),
      transports: [transport],
    });
    probe.pulseCount = () => engine.getPulseCount();
    const clients: IMemoryClient[] = [];
    stoppers.push(async () => {
      for (const client of clients) {
        client.close();
      }
      await engine.stop();
    });
    await engine.loadWorld();
    await engine.start();

    const first = transport.connect();
    clients.push(first);
    first.send({ type: 'player:join', username: 'Ada' });
    await settle();
    const adaId = welcomeId(first);
    expect(probe.hops).toBe(1);

    await engine.stop();
    // The hook was parked on the gate through the stop and resumes only now,
    // with the engine down and before the next run has started.
    probe.release();
    await settle();
    // A stopped engine has nobody to move and no pulse to carry a move out, so
    // anything but no-player would be a promise nothing can keep.
    expect(probe.statuses).toEqual(['no-player']);

    await engine.start();
    const second = transport.connect();
    clients.push(second);
    second.send({ type: 'player:join', username: 'Ada' });
    await settle();
    expect(welcomeId(second)).toBe(adaId);
    expect(probe.hops).toBe(2);

    await pulses(engine, 5);

    expect(engine.getPlayerRoomId(adaId)).toBe('hub');
    expect(idsIn(engine, 'hub')).toEqual([adaId]);
    expect(idsIn(engine, 'vault')).toEqual([]);
  });
});

describe('a hook that resumes while the engine is stopping', () => {
  it('has its move scheduled, and the next run does not carry it out', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mudloom-teleport-stopping-'));
    directories.push(dir);
    const { key, probe } = installProbe();
    const hub = roomSource(`
      id: 'hub', name: 'Hub', start: true, exits: {},
      async onEnter(playerId, engine) {
        const probe = globalThis['${key}'];
        probe.hops += 1;
        if (probe.hops !== 1) return;
        await probe.gate;
        probe.statuses.push(engine.movePlayerTo(playerId, 'vault').status);
      },
    `);
    const gamePath = await writeWorld({ hub, vault: VAULT_PLAIN }, join(dir, 'game'));
    const logger = makeLogger();
    const inner = makeSqliteStores({ dbPath: join(dir, 'world.db'), logger });
    // The hook is released from inside the stores' close: after the queue of
    // scheduled moves has been emptied and before the session handler is dropped.
    const stores = {
      ...inner,
      close: async (): Promise<void> => {
        probe.release();
        await settle();
        await inner.close();
      },
    };
    const transport = new MemoryTransport();
    const engine = new GameEngine({
      name: 'Teleport Stopping World',
      gamePath,
      logger,
      pulseMs: 5,
      stores,
      transports: [transport],
    });
    probe.pulseCount = () => engine.getPulseCount();
    const clients: IMemoryClient[] = [];
    stoppers.push(async () => {
      for (const client of clients) {
        client.close();
      }
      await engine.stop();
    });
    await engine.loadWorld();
    await engine.start();

    const first = transport.connect();
    clients.push(first);
    first.send({ type: 'player:join', username: 'Ada' });
    await settle();
    const adaId = welcomeId(first);

    await engine.stop();
    expect(probe.statuses).toEqual(['scheduled']);

    await engine.start();
    const second = transport.connect();
    clients.push(second);
    second.send({ type: 'player:join', username: 'Ada' });
    await settle();
    expect(welcomeId(second)).toBe(adaId);

    await pulses(engine, 5);

    expect(engine.getPlayerRoomId(adaId)).toBe('hub');
    expect(idsIn(engine, 'hub')).toEqual([adaId]);
    expect(idsIn(engine, 'vault')).toEqual([]);
  });
});

interface WireClient {
  // Every line of output the server has sent, in order.
  readonly lines: string[];
  say(input: string): void;
  close(): void;
}

// The two real wires, each opened on port 0 and driven the way its own suite
// drives it. onLine is called for every output line as it arrives.
interface Wire {
  readonly name: string;
  // Lines of filler the hook writes after its signal, to keep a write started
  // inside the hook draining.
  readonly filler: number;
  makeTransport(): ITransport & { getPort(): number | undefined };
  connect(port: number, username: string, onLine: (line: string) => void): Promise<WireClient>;
}

const SOCKETIO_WIRE: Wire = {
  name: 'SocketIOTransport',
  filler: 0,
  makeTransport: () => new SocketIOTransport({ port: 0 }),
  connect: (port, username, onLine) =>
    new Promise((resolve, reject) => {
      const socket = ioClient(`http://localhost:${port}`, { reconnection: false, transports: ['websocket'] });
      const lines: string[] = [];
      socket.on('game:output', (data: GameOutput) => {
        lines.push(data.content);
        onLine(data.content);
      });
      socket.once('connect', () => {
        socket.emit('player:join', { username, protocol: PROTOCOL_VERSION });
        resolve({
          lines,
          say: (input) => {
            socket.emit('player:command', { input });
          },
          close: () => {
            socket.close();
          },
        });
      });
      socket.once('connect_error', (error: Error) => reject(error));
    }),
};

const TELNET_WIRE: Wire = {
  name: 'TelnetTransport',
  filler: 400,
  makeTransport: () => new TelnetTransport({ port: 0 }),
  connect: (port, username, onLine) =>
    new Promise((resolve, reject) => {
      const socket = createConnection({ port, host: '127.0.0.1' });
      const lines: string[] = [];
      let pending = '';
      socket.on('data', (chunk: Buffer) => {
        pending += chunk.toString('utf8');
        let newline = pending.indexOf('\n');
        while (newline !== -1) {
          const raw = pending.slice(0, newline);
          pending = pending.slice(newline + 1);
          const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
          lines.push(line);
          onLine(line);
          newline = pending.indexOf('\n');
        }
      });
      socket.once('error', reject);
      socket.once('connect', () => {
        socket.write(`${username}\n`);
        resolve({
          lines,
          say: (input) => {
            socket.write(`${input}\n`);
          },
          close: () => {
            socket.end();
          },
        });
      });
    }),
};

describe.each([SOCKETIO_WIRE, TELNET_WIRE])('a command arriving over $name', (wire) => {
  it('is the player acting even when it answers output a hook sent, so it moves at once', async () => {
    const filler = 'x'.repeat(1024);
    const later = roomSource(`
      id: 'later', name: 'Later', exits: {},
      onEnter(playerId, engine) {
        engine.sendTo(playerId, { type: 'system', content: 'go' });
        for (let i = 0; i < ${wire.filler}; i += 1) {
          engine.sendTo(playerId, { type: 'system', content: 'filler:${filler}' });
        }
      },
    `);
    const probeCmd = `
export default {
  name: 'probe',
  description: 'Asks to be moved and reports the answer.',
  usage: 'probe',
  execute(playerId, _args, engine) {
    const status = engine.movePlayerTo(playerId, 'vault').status;
    engine.sendTo(playerId, { type: 'system', content: 'status:' + status + ':at:' + engine.getPlayerRoomId(playerId) });
  },
};
`;
    const dir = await writeWorld({ hub: HUB_PLAIN, vault: VAULT_PLAIN, later });
    await writeFile(join(dir, 'commands', 'probe.ts'), probeCmd, 'utf8');

    const logger = makeLogger();
    const transport = wire.makeTransport();
    const engine = new GameEngine({
      name: 'Teleport Wire World',
      gamePath: dir,
      logger,
      pulseMs: 5,
      stores: makeSqliteStores({ dbPath: ':memory:', logger }),
      transports: [transport],
    });
    let client: WireClient | undefined;
    stoppers.push(async () => {
      client?.close();
      await engine.stop();
    });
    await engine.loadWorld();
    await engine.start();
    const port = transport.getPort();
    if (port === undefined) {
      throw new Error(`${wire.name} has no bound port.`);
    }

    let armed = false;
    const connected = await wire.connect(port, 'Ada', (line) => {
      if (armed && line === 'go') {
        armed = false;
        connected.say('probe');
      }
    });
    client = connected;
    await waitUntil(() => (engine.getRoom('hub')?.players.length ?? 0) === 1, 'the player to join');
    const adaId = idsIn(engine, 'hub')[0];
    if (adaId === undefined) {
      throw new Error('Expected a player in the hub.');
    }

    armed = true;
    expectMoved(engine.movePlayerTo(adaId, 'later'));
    await waitUntil(() => connected.lines.some((line) => line.startsWith('status:')), 'the command answer');

    expect(connected.lines.filter((line) => line.startsWith('status:'))).toEqual(['status:moved:at:vault']);
    expect(engine.getPlayerRoomId(adaId)).toBe('vault');
    expect(logger.errors).toEqual([]);
  });
});

// When the count of consecutive world moves clears. It clears on a real step
// the player took themselves, and when a pulse passes with no world move
// requested for them. It does not clear on a failed move, a move to the room
// the player already stands in, or another player's command — even one that
// really relocates them.
describe('what clears the count of consecutive world moves', () => {
  const LIMIT_AND_ONE = 1 + WORLD_MOVE_LIMIT;

  interface PolicyProbe extends Probe {
    victimId: string;
    // Room moves another player's command really carried out on the victim.
    external: number;
    // How many times the world's pulse hook has ordered something.
    orders: number;
    active: boolean;
    teleportTo: string | undefined;
    // A chain the hub's onEnter starts once, when armed.
    armed: boolean;
    // The hop count the moment a command really relocated its own caller.
    hopsAtShove: number;
  }

  function policyProbe(): { key: string; probe: PolicyProbe } {
    const { key, probe } = installProbe();
    const extended = Object.assign(probe, {
      victimId: '',
      external: 0,
      orders: 0,
      active: false,
      teleportTo: undefined as string | undefined,
      armed: false,
      hopsAtShove: -1,
    });
    return { key, probe: extended };
  }

  // A room that counts every onEnter and hands the player to the other room,
  // stopping of its own accord at HOP_CAP so a bound that fails cannot hang.
  function chainRoom(id: string, other: string, key: string, exits: string): string {
    return roomSource(`
      id: '${id}', name: '${id}', exits: ${exits},
      onEnter(playerId, engine) {
        const probe = globalThis['${key}'];
        probe.hops += 1;
        if (probe.hops >= ${HOP_CAP}) return;
        engine.movePlayerTo(playerId, '${other}');
      },
    `);
  }

  // A room that only counts its arrivals.
  function countingRoom(id: string, key: string): string {
    return roomSource(`
      id: '${id}', name: '${id}', exits: {},
      onEnter() { globalThis['${key}'].hops += 1; },
    `);
  }

  // One command, three things it can do to whoever it names (the caller when
  // no name is given): ask for a missing exit, ask for the room they are in,
  // or really relocate them to the other chain room.
  function pokeCommand(key: string): string {
    return `
export default {
  name: 'poke',
  description: 'Does one thing to a player.',
  usage: 'poke <missing|same|shove|walk> [name]',
  execute(playerId, args, engine) {
    const probe = globalThis['${key}'];
    const target = args[1] === undefined ? engine.getPlayer(playerId) : engine.getPlayers().find((p) => p.username === args[1]);
    if (target === undefined) return;
    const here = engine.getPlayerRoomId(target.id);
    if (args[0] === 'missing') engine.movePlayer(target.id, 'nowhere');
    if (args[0] === 'same') engine.movePlayerTo(target.id, here);
    if (args[0] === 'walk') engine.movePlayer(target.id, 'out');
    if (args[0] === 'shove') {
      probe.hopsAtShove = probe.hops;
      const result = engine.movePlayerTo(target.id, here === 'ping' ? 'pong' : 'ping');
      if (result.status === 'moved') probe.external += 1;
    }
  },
};
`;
  }

  function worldSource(key: string): string {
    return `
export default {
  onPulse(pulse, engine) {
    const probe = globalThis['${key}'];
    if (probe.teleportTo !== undefined) {
      const target = probe.teleportTo;
      probe.teleportTo = undefined;
      engine.movePlayerTo(probe.victimId, target);
    }
    if (!probe.active || probe.orders >= ${HOP_CAP}) return;
    probe.orders += 1;
    const here = engine.getPlayerRoomId(probe.victimId);
    const real = () => engine.movePlayerTo(probe.victimId, here === 'a' ? 'b' : 'a');
    if (probe.mode === 'every') real();
    if (probe.mode === 'alternate') {
      if (probe.orders % 2 === 1) real();
      else engine.movePlayer(probe.victimId, 'nowhere');
    }
  },
};
`;
  }

  async function world(
    key: string,
    rooms: Record<string, string>,
    withWorldHook = false,
  ): Promise<string> {
    const dir = await writeWorld({ hub: HUB_PLAIN, ...rooms });
    await writeFile(join(dir, 'commands', 'poke.ts'), pokeCommand(key), 'utf8');
    if (withWorldHook) {
      await writeFile(join(dir, 'world.ts'), worldSource(key), 'utf8');
    }
    return dir;
  }

  // Runs `act` once per pulse for as long as the chain is alive, then lets a
  // few more pulses pass so whatever is still in flight has landed.
  async function actWhileChaining(
    engine: GameEngine,
    logger: RecordingLogger,
    probe: Probe,
    act: () => void,
  ): Promise<void> {
    const over = (): boolean => stuckReportsOf(logger).length > 0 || probe.hops >= HOP_CAP;
    await waitUntil(() => engine.getPulseCount() > 0, 'the first pulse');
    while (!over()) {
      act();
      const target = engine.getPulseCount() + 1;
      await waitUntil(() => engine.getPulseCount() >= target || over(), 'the next pulse');
    }
    await pulses(engine, 5);
  }

  describe.each([
    { what: 'a missing exit', input: 'poke missing' },
    { what: 'the room they are already in', input: 'poke same' },
  ])('the player\'s own command asking for $what', ({ input }) => {
    it('does not extend a chain of world moves', async () => {
      const { key, probe } = policyProbe();
      const dir = await world(key, {
        ping: chainRoom('ping', 'pong', key, `{ out: 'hub' }`),
        pong: chainRoom('pong', 'ping', key, `{ out: 'hub' }`),
      });
      const { engine, logger, join } = await run(dir, 3);
      const ada = await join('Ada');

      expectMoved(engine.movePlayerTo(ada.id, 'ping'));
      await actWhileChaining(engine, logger, probe, () => {
        ada.client.send({ type: 'player:command', input });
      });

      expect(probe.hops).toBe(LIMIT_AND_ONE);
      expect(stuckReportsOf(logger)).toHaveLength(1);
    });
  });

  describe.each([
    { what: 'a missing exit', input: 'poke missing Ada' },
    { what: 'the room the victim is already in', input: 'poke same Ada' },
  ])('another player\'s command asking for $what', ({ input }) => {
    it('does not extend a chain of world moves', async () => {
      const { key, probe } = policyProbe();
      const dir = await world(key, {
        ping: chainRoom('ping', 'pong', key, `{ out: 'hub' }`),
        pong: chainRoom('pong', 'ping', key, `{ out: 'hub' }`),
      });
      const { engine, logger, join } = await run(dir, 3);
      const ada = await join('Ada');
      const bob = await join('Bob');

      expectMoved(engine.movePlayerTo(ada.id, 'ping'));
      await actWhileChaining(engine, logger, probe, () => {
        bob.client.send({ type: 'player:command', input });
      });

      expect(probe.hops).toBe(LIMIT_AND_ONE);
      expect(stuckReportsOf(logger)).toHaveLength(1);
    });
  });

  it('is not cleared by another player\'s command that really relocates the victim', async () => {
    const { key, probe } = policyProbe();
    const dir = await world(key, {
      ping: chainRoom('ping', 'pong', key, `{ out: 'hub' }`),
      pong: chainRoom('pong', 'ping', key, `{ out: 'hub' }`),
    });
    const { engine, logger, join } = await run(dir, 3);
    const ada = await join('Ada');
    const bob = await join('Bob');

    expectMoved(engine.movePlayerTo(ada.id, 'ping'));
    await actWhileChaining(engine, logger, probe, () => {
      bob.client.send({ type: 'player:command', input: 'poke shove Ada' });
    });

    // Every relocation is an onEnter, the command's included, so the world's
    // own moves are what is left once the player's first step (one hop) and
    // the relocations the command really carried out (probe.external) are
    // taken off the hops the rooms counted.
    const worldMoves = probe.hops - 1 - probe.external;
    expect(worldMoves).toBe(WORLD_MOVE_LIMIT);
    expect(stuckReportsOf(logger).length).toBeGreaterThan(0);
  });

  it('is cleared by the player\'s own command that walks them out, so a later chain gets the full allowance', async () => {
    const { key, probe } = policyProbe();
    // The hub starts the second chain from its own onEnter, once armed, so
    // nothing but the walk stands between the two chains.
    const hub = roomSource(`
      id: 'hub', name: 'Hub', start: true, exits: {},
      onEnter(playerId, engine) {
        const probe = globalThis['${key}'];
        if (!probe.armed) return;
        probe.armed = false;
        engine.movePlayerTo(playerId, 'ping');
      },
    `);
    const dir = await world(key, {
      hub,
      ping: chainRoom('ping', 'pong', key, `{ out: 'hub' }`),
      pong: chainRoom('pong', 'ping', key, `{ out: 'hub' }`),
    });
    const { engine, logger, join } = await run(dir, 3);
    const ada = await join('Ada');

    expectMoved(engine.movePlayerTo(ada.id, 'ping'));
    await waitUntil(() => stuckReportsOf(logger).length > 0 || probe.hops >= HOP_CAP, 'the first chain to stop');
    await pulses(engine, 3);
    expect(probe.hops).toBe(LIMIT_AND_ONE);

    probe.armed = true;
    ada.client.send({ type: 'player:command', input: 'poke walk' });
    await waitUntil(
      () => stuckReportsOf(logger).length > 1 || probe.hops >= HOP_CAP,
      'the second chain to stop',
    );
    await pulses(engine, 5);

    // The full allowance again: exactly the limit's worth of world moves.
    expect(probe.hops - LIMIT_AND_ONE).toBe(WORLD_MOVE_LIMIT);
    expect(stuckReportsOf(logger)).toHaveLength(2);
  });

  it('is cleared by the player\'s own real step in the middle of a live chain, with no quiet pulse anywhere', async () => {
    const { key, probe } = policyProbe();
    const dir = await world(key, {
      ping: chainRoom('ping', 'pong', key, `{ out: 'hub' }`),
      pong: chainRoom('pong', 'ping', key, `{ out: 'hub' }`),
    });
    const { engine, logger, join } = await run(dir, 10);
    const ada = await join('Ada');

    expectMoved(engine.movePlayerTo(ada.id, 'ping'));
    await waitUntil(() => probe.hops >= 20, 'the chain to be partway through its allowance');
    // Her own command, outside any hook: ping to pong, or pong to ping.
    ada.client.send({ type: 'player:command', input: 'poke shove' });
    await waitUntil(
      () => stuckReportsOf(logger).length > 0 || probe.hops >= HOP_CAP,
      'the chain to be stopped or to reach the test cap',
    );
    await pulses(engine, 5);

    // How this is counted. Every relocation is one onEnter, one hop. The
    // command recorded the hop count just before its step, so hopsAtShove - 1
    // world moves were carried out before it (the first hop is the player's
    // own direct call), the step itself is one more hop, and every hop after
    // that is a world move. The step landed in the room the pending request
    // already asked for, which carries nobody and so adds no hop.
    expect(probe.external).toBe(1);
    expect(probe.hopsAtShove).toBeGreaterThanOrEqual(20);
    expect(probe.hopsAtShove).toBeLessThan(WORLD_MOVE_LIMIT);
    const worldMovesBefore = probe.hopsAtShove - 1;
    const worldMovesAfter = probe.hops - probe.hopsAtShove - 1;

    expect(worldMovesAfter).toBe(WORLD_MOVE_LIMIT);
    expect(worldMovesBefore + worldMovesAfter).toBeGreaterThan(WORLD_MOVE_LIMIT);
    expect(stuckReportsOf(logger)).toHaveLength(1);
  });

  it('clears after a quiet pulse, so a world teleport from a pulse hook lands from a room with no exits', async () => {
    const { key, probe } = policyProbe();
    const dir = await world(
      key,
      {
        ping: chainRoom('ping', 'pong', key, '{}'),
        pong: chainRoom('pong', 'ping', key, '{}'),
      },
      true,
    );
    const { engine, logger, join } = await run(dir, 3);
    const ada = await join('Ada');
    probe.victimId = ada.id;

    expectMoved(engine.movePlayerTo(ada.id, 'ping'));
    await waitUntil(() => stuckReportsOf(logger).length > 0 || probe.hops >= HOP_CAP, 'the chain to stop');
    // The pulse after the refusal asks for nothing for this player.
    await pulses(engine, 3);
    const reportsBefore = stuckReportsOf(logger).length;

    probe.teleportTo = 'hub';
    await pulses(engine, 5);

    expect(engine.getPlayerRoomId(ada.id)).toBe('hub');
    expect(stuckReportsOf(logger)).toHaveLength(reportsBefore);
  });

  it('is not freed by its own refusals when a pulse hook orders a real move on every pulse', async () => {
    const { key, probe } = policyProbe();
    const dir = await world(key, { a: countingRoom('a', key), b: countingRoom('b', key) }, true);
    const { engine, logger, join } = await run(dir, 3);
    const ada = await join('Ada');
    probe.victimId = ada.id;
    Reflect.set(probe, 'mode', 'every');
    probe.active = true;

    await waitUntil(() => probe.hops >= WORLD_MOVE_LIMIT, 'the limit to be reached');
    await pulses(engine, 3);
    const stoppedIn = engine.getPlayerRoomId(ada.id);
    await waitUntil(() => probe.orders >= HOP_CAP, 'the world to stop ordering');
    await pulses(engine, 3);

    // The player was relocated exactly the limit's worth, and nothing after.
    expect(probe.hops).toBe(WORLD_MOVE_LIMIT);
    expect(engine.getPlayerRoomId(ada.id)).toBe(stoppedIn);
    expect(stuckReportsOf(logger).length).toBeGreaterThan(0);
  });

  it('is not freed by a failed request alternating with real moves from a pulse hook', async () => {
    const { key, probe } = policyProbe();
    const dir = await world(key, { a: countingRoom('a', key), b: countingRoom('b', key) }, true);
    const { engine, logger, join } = await run(dir, 3);
    const ada = await join('Ada');
    probe.victimId = ada.id;
    Reflect.set(probe, 'mode', 'alternate');
    probe.active = true;

    await waitUntil(() => probe.orders >= HOP_CAP, 'the world to stop ordering');
    await pulses(engine, 3);

    expect(probe.hops).toBe(WORLD_MOVE_LIMIT);
    expect(stuckReportsOf(logger).length).toBeGreaterThan(0);
  });
});
