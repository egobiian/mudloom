import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers';

import { afterEach, describe, expect, it } from 'vitest';

import type { WelcomePayload } from '@mudloom/shared';

// Not exported from @mudloom/server's public entry point on purpose, the same
// reasoning every other suite in this repository gives for its own imports:
// straight from source by relative .ts path, so this file never depends on
// packages/server having been built.
import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type { ServerMessage } from '../packages/server/src/net/transport.ts';
import type { IPlayerStore, IStores } from '../packages/server/src/persistence/stores.ts';
// Every engine in this file gets its own in-memory database: isolation with
// nothing on disk, no shared state between test files and no cleanup step, the
// same way port: 0 gets an isolated port. Nothing here ever reaches the
// project's own data/.
import { makeSqliteStores } from '../packages/storage-sqlite/src/index.ts';

// The one transport this file drives, the same reasoning
// tests/memory-transport-session.test.ts gives for its own import: connect()
// is a plain function call and send() is a synchronous array push, so what
// this file is racing is ConnectionHandler.join() against a socket dying,
// never against a wire.
import { MemoryTransport } from '../packages/transport-memory/src/index.ts';
import type { IMemoryClient } from '../packages/transport-memory/src/index.ts';

// This file exists for one race, and its own reason not to live inside
// tests/multiplayer.test.ts or tests/persistence.test.ts beside every other
// join: ConnectionHandler.join() awaits the player store twice — once to
// find the name, once more to create it when nobody has — and a connection
// that dies during either await used to be seated anyway. It was indexed
// behind a socket that would never send or receive another byte: its folded
// name sat in byFoldedName answering `name-taken` to every later join under
// it, forever, and a ghost stood in the room's occupant list. Teardown could
// never find it and clean it up, because ITransportHost.disconnected() (net/
// transport.ts, obligation 1) arrives exactly once per connection, and it
// arrived while this connection was not in byConnection yet — the one index
// that path knows how to search. The fix is the joiningConnections/
// diedJoining pair in ConnectionHandler.ts: a death that lands in that
// window is recorded rather than dropped, and admit() reads the record the
// moment its awaits are over, abandoning the seat rather than completing it.
// The same gap let a second player:join on the same connection slip past the
// duplicate-join guard, which checked byConnection alone; the fix widens it
// to check joiningConnections too.
//
// Every other suite in this repository drives its engine off
// makeSqliteStores() directly, and node:sqlite's DatabaseSync is
// synchronous under the async interface persistence/stores.ts declares: each
// `await this.players.findByUsername(...)` resumes on the microtask queue
// before a synchronous close() or a second send() gets any turn to run, so
// the window the fix closes never opens on that driver. That is not a gap
// in those suites — it is what makes them suites about the ordinary path —
// but it does mean this race is structurally unreachable anywhere in
// tests/**/*.test.ts except here. What this file adds is the one thing no
// other suite needed: a store whose findByUsername actually yields, so a
// test can park a join mid-flight and act on the connection while it waits.
const silentLogger: ILogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

// Points at the repository's own game/, never a fixture: this suite has no
// world of its own to author, and the shipped one already has a start room,
// which is everything a join needs.
const gamePath = join(import.meta.dirname, '..', 'game');

function describeMessage(message: ServerMessage | undefined): string {
  return message === undefined ? 'nothing' : `'${message.type}'`;
}

function welcomeDataOf(message: ServerMessage | undefined): WelcomePayload {
  if (message === undefined || message.type !== 'game:welcome') {
    throw new Error(`Expected 'game:welcome', got ${describeMessage(message)}.`);
  }
  return message.data;
}

// A promise the test releases on its own signal rather than on a timer,
// which is what lets a join be held open for exactly as long as a test
// needs and not a turn longer. resolve() is idempotent by construction —
// the underlying Promise executor only ever calls it once.
interface Deferred {
  readonly promise: Promise<void>;
  resolve(): void;
}

function makeDeferred(): Deferred {
  let release: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    promise,
    resolve: () => release(),
  };
}

// A delegating IStores whose players.findByUsername awaits `gate` before it
// asks the real store anything. Every other method — listAll, create,
// setRoom, touch, the two value methods, and the whole of items — passes straight through
// unchanged: the defect lives behind this one await, and this is an
// ordinary caller's move against IPlayerStore, not a second implementation
// of it.
function withGatedFindByUsername(stores: IStores, gate: Deferred): IStores {
  const players: IPlayerStore = {
    listAll: () => stores.players.listAll(),
    async findByUsername(username) {
      await gate.promise;
      return stores.players.findByUsername(username);
    },
    create: (player) => stores.players.create(player),
    setRoom: (playerId, roomId) => stores.players.setRoom(playerId, roomId),
    touch: (playerId) => stores.players.touch(playerId),
    listValues: () => stores.players.listValues(),
    setValue: (playerId, key, value) => stores.players.setValue(playerId, key, value),
    delete: (playerId) => stores.players.delete(playerId),
  };

  return {
    players,
    items: stores.items,
    open: () => stores.open(),
    close: () => stores.close(),
  };
}

// One turn of the macrotask queue. Once `gate` is released, everything
// admit() still has to await — the create() a new name takes, the touch() a
// returning one takes — resolves on the microtask queue behind it, the same
// synchronous driver every other suite in this repository relies on for the
// same wait; a setImmediate callback runs after all of it, the same
// reasoning tests/multiplayer.test.ts and tests/persistence.test.ts give for
// their own joinAndWelcome().
function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

// One engine per test, never shared: every assertion below counts exact
// occupants or exact sessions on one connection, and an engine still holding
// a previous test's players would make either count a lie. Each harness gets
// its own MemoryTransport, its own in-memory store and its own Deferred, so
// releasing one test's gate can never resume a join that belongs to another.
interface Harness {
  readonly engine: GameEngine;
  readonly gate: Deferred;
  // The store underneath the gate, kept so a test can read back what the
  // store actually holds without waiting on the gate itself — there is
  // nothing left to wait for once a row has already been written.
  readonly rawPlayers: IPlayerStore;
  connect(): IMemoryClient;
  teardown(): Promise<void>;
}

async function buildHarness(): Promise<Harness> {
  const rawStores = makeSqliteStores({ dbPath: ':memory:', logger: silentLogger });
  const gate = makeDeferred();
  const stores = withGatedFindByUsername(rawStores, gate);

  const transport = new MemoryTransport();
  const engine = new GameEngine({
    name: 'Join Race Test World',
    gamePath,
    logger: silentLogger,
    stores,
    transports: [transport],
  });
  await engine.loadWorld();
  await engine.start();

  const clients: IMemoryClient[] = [];

  return {
    engine,
    gate,
    rawPlayers: rawStores.players,
    connect: () => {
      const client = transport.connect();
      clients.push(client);
      return client;
    },
    teardown: async () => {
      for (const client of clients) {
        client.close();
      }
      await engine.stop();
    },
  };
}

describe('a join whose connection dies while the store is still answering', () => {
  it('is not seated: a fresh connection under the same name is welcomed, not name-taken, and stands alone in the room', async () => {
    const harness = await buildHarness();
    try {
      const ghost = harness.connect();
      ghost.send({ type: 'player:join', username: 'Wren' });
      // client.send() has already returned by this line, and so has the
      // join it dispatched — all the way down to admit()'s own first await,
      // findByUsername on the gated store, parked on `gate.promise`. An
      // async function runs synchronously up to the first await that is
      // actually pending, so nothing here has to wait on a macrotask to
      // reach that point: the connection is parked before this line runs.
      ghost.close();

      harness.gate.resolve();
      await settle();

      // The row create() wrote before the death check ran is left standing.
      // ConnectionHandler.ts's own comment says why: it records only that
      // this player exists and where they left off, which is true whether
      // or not the join that wrote it ever seated anyone. Read straight off
      // the underlying store, bypassing the gate: there is nothing left to
      // await, and this is the proof that the row existing did no harm.
      const abandonedRow = await harness.rawPlayers.findByUsername('Wren');
      expect(abandonedRow).toBeDefined();

      const survivor = harness.connect();
      survivor.send({ type: 'player:join', username: 'Wren' });
      await settle();

      // Welcomed, not name-taken: the ghost never reached byFoldedName, so
      // there was no holder for this join to collide with. It resumes the
      // very row the abandoned join created — the same id — rather than
      // colliding with it or duplicating it.
      const welcome = welcomeDataOf(survivor.received[0]);
      expect(welcome.playerId).toBe(abandonedRow?.id);
      expect(survivor.received).toHaveLength(5);

      // Exactly one live player in the start room: the ghost was never
      // indexed and never placed, so nothing had to be swept out for this
      // list to be right.
      const room = harness.engine.getRoom('town-square');
      expect(room?.players).toEqual([{ id: welcome.playerId, username: 'Wren' }]);
    } finally {
      await harness.teardown();
    }
  });
});

describe('a second player:join sent on the same connection while the first is still parked', () => {
  it('seats only the first name; the second never reaches the store and nothing is sent back for it', async () => {
    const harness = await buildHarness();
    try {
      const client = harness.connect();
      client.send({ type: 'player:join', username: 'Ilse' });
      // Parked on the gate, exactly as above. The guard this defect widened
      // is what the next line is aimed at: join() checks byConnection.has()
      // *or* joiningConnections.has(), and by this line byConnection does
      // not hold this connection yet — only joiningConnections does, set
      // before the first join's own await. Without that second check this
      // send would read both indexes empty and go on to ask the store about
      // a name of its own.
      client.send({ type: 'player:join', username: 'Anke' });

      harness.gate.resolve();
      await settle();

      // Anke's join was turned away before it ever called findByUsername —
      // the guard returns synchronously, ahead of any await — so no row for
      // that name exists at all, abandoned or otherwise.
      expect(await harness.rawPlayers.findByUsername('Anke')).toBeUndefined();
      const ilse = await harness.rawPlayers.findByUsername('Ilse');
      expect(ilse).toBeDefined();

      // Four messages on this connection, and all belong to Ilse's own
      // join: the welcome, the inventory:update and the engine's empty
      // player:stats a seated session always sends immediately behind it, and
      // the player:stats the demo world's onPlayerJoin publishes after those.
      // The second join produced neither a
      // welcome nor a rejection — ConnectionHandler.received() only logs a
      // warning for it — so a rejection here would be as wrong a count as a
      // second welcome would be.
      expect(client.received).toHaveLength(5);
      const welcome = welcomeDataOf(client.received[0]);
      expect(welcome.playerId).toBe(ilse?.id);

      // One player in the room, not two: the connection that tried to be
      // both never seated more than the first name it sent.
      const room = harness.engine.getRoom('town-square');
      expect(room?.players).toEqual([{ id: ilse?.id, username: 'Ilse' }]);
    } finally {
      await harness.teardown();
    }
  });
});

describe('an ordinary join through the same gated store', () => {
  it('seats the player normally once the gate is already open: the wrapper alone changes nothing', async () => {
    const harness = await buildHarness();
    try {
      // Released before anything is sent, so nothing below is ever parked —
      // this is the control the other two cases are a variation of, run
      // through the identical wrapper to show that gating findByUsername is
      // not itself what changes the outcome; only interleaving something
      // with it is.
      harness.gate.resolve();

      const client = harness.connect();
      client.send({ type: 'player:join', username: 'Odalys' });
      await settle();

      const welcome = welcomeDataOf(client.received[0]);
      expect(welcome.room.id).toBe('town-square');
      expect(client.received).toHaveLength(5);

      const room = harness.engine.getRoom('town-square');
      expect(room?.players).toEqual([{ id: welcome.playerId, username: 'Odalys' }]);
    } finally {
      await harness.teardown();
    }
  });
});

// A join whose store answer lands after the engine has stopped. Rooms outlive a
// run, so a player seated by such a join would stay in a room's occupant list
// into the next one, with the world's join hooks having fired for nobody.
describe('a join whose store answer lands after the engine stopped', () => {
  interface Probe {
    joins: number;
    enters: number;
  }

  const directories: string[] = [];
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) {
      await cleanup();
    }
    for (const dir of directories.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  let counter = 0;

  // Hooks report through a probe on globalThis under a key of its own, removed
  // when the test ends: the one channel a world file has back to the test.
  async function makeWorld(): Promise<{ dir: string; probe: Probe }> {
    counter += 1;
    const key = `__mudloomJoinRace_${process.pid}_${counter}`;
    const probe: Probe = { joins: 0, enters: 0 };
    Reflect.set(globalThis, key, probe);
    cleanups.push(async () => {
      Reflect.deleteProperty(globalThis, key);
    });

    const dir = await mkdtemp(join(tmpdir(), 'mudloom-join-race-'));
    directories.push(dir);
    await mkdir(join(dir, 'rooms'));
    await mkdir(join(dir, 'commands'));
    await writeFile(
      join(dir, 'rooms', 'hub.ts'),
      `export default {
  id: 'hub', name: 'Hub', start: true, exits: {},
  onEnter() { globalThis['${key}'].enters += 1; },
};
`,
      'utf8',
    );
    await writeFile(
      join(dir, 'world.ts'),
      `export default {
  onPlayerJoin() { globalThis['${key}'].joins += 1; },
};
`,
      'utf8',
    );
    return { dir, probe };
  }

  interface RawRoom {
    getPlayers(): string[];
  }

  // The occupant ids the Room itself holds. getRoom on the engine projects only
  // sessions it knows of and would hide a ghost, so this reads the actual Room
  // out of the engine's world.
  function rawOccupants(engine: GameEngine, roomId: string): string[] {
    const world: { getRoom(id: string): RawRoom | undefined } = Reflect.get(engine, 'world');
    return world.getRoom(roomId)?.getPlayers() ?? [];
  }

  interface Rig {
    readonly engine: GameEngine;
    readonly gate: Deferred;
    readonly probe: Probe;
    // The store beneath the gate, and every message logged as an error.
    readonly rawPlayers: IPlayerStore;
    readonly errors: string[];
    connect(): IMemoryClient;
  }

  async function rig(
    options: { onClose?: (gate: Deferred) => Promise<void> } = {},
  ): Promise<Rig> {
    const { dir, probe } = await makeWorld();
    const dbDir = await mkdtemp(join(tmpdir(), 'mudloom-join-race-db-'));
    directories.push(dbDir);
    const errors: string[] = [];
    const logger: ILogger = {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: (message) => {
        errors.push(message);
      },
    };
    const raw = makeSqliteStores({ dbPath: join(dbDir, 'world.db'), logger });
    const gate = makeDeferred();
    const gated = withGatedFindByUsername(raw, gate);
    const onClose = options.onClose;
    const stores: IStores = {
      ...gated,
      close: async () => {
        await onClose?.(gate);
        await gated.close();
      },
    };
    const transport = new MemoryTransport();
    const engine = new GameEngine({
      name: 'Join Race Stop World',
      gamePath: dir,
      logger,
      stores,
      transports: [transport],
    });
    const clients: IMemoryClient[] = [];
    cleanups.push(async () => {
      for (const client of clients) {
        client.close();
      }
      await engine.stop();
    });
    await engine.loadWorld();
    await engine.start();
    return {
      engine,
      gate,
      probe,
      rawPlayers: raw.players,
      errors,
      connect: () => {
        const client = transport.connect();
        clients.push(client);
        return client;
      },
    };
  }

  it('is abandoned when it lands after a full restart: no hook ran, no ghost, and the name is free', async () => {
    const { engine, gate, probe, connect } = await rig();
    const parked = connect();
    parked.send({ type: 'player:join', username: 'Ada' });
    await settle();

    await engine.stop();
    await engine.start();
    gate.resolve();
    await settle();
    await settle();

    expect(probe).toEqual({ joins: 0, enters: 0 });
    expect(engine.getPlayers()).toEqual([]);
    expect(rawOccupants(engine, 'hub')).toEqual([]);

    const fresh = connect();
    fresh.send({ type: 'player:join', username: 'Ada' });
    await settle();
    await settle();

    const welcome = fresh.received.find((message) => message.type === 'game:welcome');
    expect(welcome).toBeDefined();
    expect(fresh.received.some((message) => message.type === 'game:rejected')).toBe(false);
    expect(engine.getPlayers().map((player) => player.username)).toEqual(['Ada']);
    expect(rawOccupants(engine, 'hub')).toHaveLength(1);
  });

  it('is abandoned when it lands in the middle of the stop itself: no hook ran, no ghost', async () => {
    const { engine, probe, connect } = await rig({
      onClose: async (gate) => {
        // After the sessions are torn down and the handler's records emptied,
        // before the stop has finished.
        gate.resolve();
        await settle();
        await settle();
      },
    });
    const parked = connect();
    parked.send({ type: 'player:join', username: 'Ada' });
    await settle();

    await engine.stop();

    expect(probe).toEqual({ joins: 0, enters: 0 });
    expect(rawOccupants(engine, 'hub')).toEqual([]);
  });

  it('writes no row for a never-stored name when it lands after a restart, and logs no failure', async () => {
    const { engine, gate, rawPlayers, errors, connect } = await rig();
    const parked = connect();
    parked.send({ type: 'player:join', username: 'Newcomer' });
    await settle();

    await engine.stop();
    await engine.start();
    gate.resolve();
    await settle();
    await settle();

    // Read from the store beneath the gate, which the released join no longer
    // waits on.
    expect(await rawPlayers.findByUsername('Newcomer')).toBeUndefined();
    expect(errors.filter((message) => message === 'Join failed')).toEqual([]);
  });

  it('still seats the player and runs both hooks when the answer lands while the engine runs', async () => {
    const { engine, gate, probe, connect } = await rig();
    const client = connect();
    client.send({ type: 'player:join', username: 'Ada' });
    await settle();

    gate.resolve();
    await settle();
    await settle();

    expect(client.received.some((message) => message.type === 'game:welcome')).toBe(true);
    expect(probe).toEqual({ joins: 1, enters: 1 });
    expect(engine.getPlayers().map((player) => player.username)).toEqual(['Ada']);
    expect(rawOccupants(engine, 'hub')).toHaveLength(1);
  });
});
