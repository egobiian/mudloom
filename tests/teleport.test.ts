import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate, setTimeout } from 'node:timers';

import { afterEach, describe, expect, it } from 'vitest';

import type { IRoomState, PlayerNotification, TeleportResult } from '@mudloom/shared';

// Straight from source by relative .ts path, the same reasoning every other
// suite in this repository gives for its own imports.
import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type { ServerMessage } from '../packages/server/src/net/transport.ts';
import { makeSqliteStores } from '../storage/src/index.ts';
import { MemoryTransport } from '../transports/memory/index.ts';
import type { IMemoryClient } from '../transports/memory/index.ts';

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
