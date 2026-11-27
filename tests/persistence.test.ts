import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { IItemPublic, WelcomePayload } from '@mudloom/shared';

// Not exported from @mudloom/server's public entry point on purpose, the same
// reasoning every other suite in this repository gives for its own imports:
// straight from source by relative .ts path, so this file never depends on
// packages/server having been built.
import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type { ServerMessage } from '../packages/server/src/net/transport.ts';
// The factory under test, and the one piece of the SQLite package this file
// names directly by its real path — everything else about a store's own
// behaviour is store-contract.ts's job, run against this factory below.
import { makeSqliteStores } from '../packages/storage-sqlite/src/index.ts';
// The schema's own length, read rather than hardcoded, so the "database from
// the future" case below stays correct as the schema grows instead of
// silently testing a version that is no longer ahead of anything.
import { MIGRATIONS } from '../packages/storage-sqlite/src/migrations.ts';

// The one transport this file drives: connect() is a plain function call and
// send() is a synchronous array push, so a failure here is a bug in the
// engine or the store, never in a wire — the same reasoning
// tests/memory-transport-session.test.ts gives for its own import.
import { MemoryTransport } from '../packages/transport-memory/src/index.ts';
import type { IMemoryClient } from '../packages/transport-memory/src/index.ts';

import { runStoreContractSuite } from './store-contract.ts';

// Injected so the suite never prints the engine's own output, the same
// reasoning every other suite gives for its own copy.
const silentLogger: ILogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

// The whole battery persistence/stores.ts asks of an implementation, run once
// against makeSqliteStores. Every store this factory produces is
// ':memory:' — a fresh, isolated database per call, since each call to
// node:sqlite's ':memory:' opens its own anonymous database rather than
// sharing one with any other call — which is exactly the isolation
// StoreContractConfig.createStore() asks for.
runStoreContractSuite({
  name: 'SQLite (makeSqliteStores)',
  createStore: () => makeSqliteStores({ dbPath: ':memory:', logger: silentLogger }),
});

// Every world built here lives under the OS temp directory and is removed
// once the test that built it is done — never under the project's own
// game/rooms/, the same reasoning tests/world-manager.test.ts gives for its
// own throwaway worlds.
async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'mudloom-persistence-'));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Writes just enough of a game/ directory for GameEngine.loadWorld() to
// accept it: rooms/ (required) and commands/ (required but may be empty —
// CommandLoader only fails on a missing directory, and no test in this file
// runs a world command; every one below drives the engine's own API
// directly, the same way tests/npcs.test.ts calls interactWith() rather than
// typing a verb). items/ is written only when a test actually declares one.
interface WorldSpec {
  rooms: Record<string, Record<string, unknown>>;
  items?: Record<string, Record<string, unknown>>;
}

async function writeWorld(gamePath: string, spec: WorldSpec): Promise<void> {
  await mkdir(join(gamePath, 'rooms'), { recursive: true });
  await mkdir(join(gamePath, 'commands'), { recursive: true });

  for (const [filename, def] of Object.entries(spec.rooms)) {
    await writeFile(
      join(gamePath, 'rooms', `${filename}.ts`),
      `export default ${JSON.stringify(def, null, 2)};\n`,
      'utf8',
    );
  }

  if (spec.items !== undefined) {
    await mkdir(join(gamePath, 'items'), { recursive: true });
    for (const [filename, def] of Object.entries(spec.items)) {
      await writeFile(
        join(gamePath, 'items', `${filename}.ts`),
        `export default ${JSON.stringify(def, null, 2)};\n`,
        'utf8',
      );
    }
  }
}

function welcomeDataOf(message: ServerMessage | undefined): WelcomePayload {
  if (message === undefined || message.type !== 'game:welcome') {
    throw new Error(
      `Expected 'game:welcome', got ${message === undefined ? 'nothing' : `'${message.type}'`}.`,
    );
  }
  return message.data;
}

function inventoryDataOf(message: ServerMessage | undefined): IItemPublic[] {
  if (message === undefined || message.type !== 'inventory:update') {
    throw new Error(
      `Expected 'inventory:update', got ${message === undefined ? 'nothing' : `'${message.type}'`}.`,
    );
  }
  return message.data;
}

// A join with nothing to answer but a username, the same reasoning and the
// same shape as tests/npcs.test.ts's joinPlayer(): the join reads the store,
// so its welcome lands on a later turn, and a macrotask is what waits for it
// without waiting on a duration.
async function joinAndWelcome(client: IMemoryClient, username: string): Promise<WelcomePayload> {
  client.send({ type: 'player:join', username });
  await new Promise<void>((settle) => {
    setImmediate(settle);
  });
  return welcomeDataOf(client.received[0]);
}

// A recording ILogger for the two migration tests below, which have nothing
// else to observe: makeSqliteStores() returns a working IStores whether or
// not it just ran a migration, so what tells the two cases apart is what it
// told the logger while doing it.
interface LoggedCall {
  message: string;
  data: Record<string, unknown> | undefined;
}

function createRecordingLogger(): { logger: ILogger; info: LoggedCall[] } {
  const info: LoggedCall[] = [];
  const logger: ILogger = {
    debug: () => {},
    info: (message, data) => {
      info.push({ message, data });
    },
    warn: () => {},
    error: () => {},
  };
  return { logger, info };
}

describe('migrations', () => {
  it('applies its migrations on a clean start and logs what it applied', async () => {
    await withTempDir(async (dir) => {
      const { logger, info } = createRecordingLogger();

      const stores = makeSqliteStores({ dbPath: join(dir, 'fresh.db'), logger });
      try {
        const applied = info.find((entry) => entry.message.includes('Applied database migrations'));
        expect(applied).toBeDefined();
        expect((applied?.data?.['applied'] as number | undefined) ?? 0).toBeGreaterThan(0);
      } finally {
        await stores.close();
      }
    });
  });

  it('does not repeat its migrations against a database that already has them', async () => {
    await withTempDir(async (dir) => {
      const dbPath = join(dir, 'reused.db');

      // The first open, whose migration this test has nothing to say about —
      // tested above, and the whole reason a fresh file gets one at all.
      const first = makeSqliteStores({ dbPath, logger: silentLogger });
      await first.close();

      const { logger, info } = createRecordingLogger();
      const second = makeSqliteStores({ dbPath, logger });
      try {
        // Database.open() only logs "Applied database migrations" when it
        // actually ran a pending one (applied > 0 in its own comment's
        // words); a schema this file already carries has none pending, so
        // the absence of that line is what proves nothing ran twice.
        const applied = info.find((entry) => entry.message.includes('Applied database migrations'));
        expect(applied).toBeUndefined();
      } finally {
        await second.close();
      }
    });
  });

  it('refuses to open a database whose schema is ahead of what this build knows, naming both versions', async () => {
    await withTempDir(async (dir) => {
      const dbPath = join(dir, 'from-the-future.db');
      const aheadVersion = MIGRATIONS.length + 1;

      // Fabricated directly with node:sqlite rather than through
      // makeSqliteStores: what is under test is the one branch the public
      // seam deliberately keeps unreachable — a database written by a build
      // ahead of this one — so it has to be produced by a tool this suite
      // controls instead of by the storage layer under test.
      const raw = new DatabaseSync(dbPath);
      raw.exec(`PRAGMA user_version = ${aheadVersion}`);
      raw.close();

      expect(() => makeSqliteStores({ dbPath, logger: silentLogger })).toThrow(
        new RegExp(`schema version ${aheadVersion}.*this build knows ${MIGRATIONS.length}`),
      );
    });
  });
});

describe("':memory:' leaves no file on disk", () => {
  it('creates and uses a working database without adding anything to the current working directory', async () => {
    // No test anywhere in this repository writes into process.cwd() — every
    // throwaway world and every restart fixture lives under the OS temp
    // directory instead — so a directory listing taken immediately before
    // and after is a fair before/after for this one file's own behaviour.
    const before = await readdir(process.cwd());

    const stores = makeSqliteStores({ dbPath: ':memory:', logger: silentLogger });
    await stores.players.create({ username: 'Ghost', roomId: 'nowhere' });
    await stores.close();

    const after = await readdir(process.cwd());
    expect(after).toEqual(before);
  });
});

describe('a stored player, their room and their inventory survive a restart', () => {
  it('returns the same id, the room they last stood in and what they were carrying to a second engine against the same file', async () => {
    await withTempDir(async (dir) => {
      const dbPath = join(dir, 'world.db');
      const gamePath = join(dir, 'game');
      await writeWorld(gamePath, {
        rooms: {
          start: { id: 'start-room', name: 'Start Room', start: true, exits: { east: 'garden' } },
          garden: { id: 'garden', name: 'Garden', exits: { west: 'start-room' } },
        },
        items: { trinket: { id: 'trinket', name: 'Trinket', spawn: ['garden'] } },
      });

      // The first run: join, walk east, pick up what is there, and leave —
      // every write this makes goes through the engine's own WriteQueue,
      // which stop() drains before the stores it is about to close, so by
      // the time this returns the file on disk agrees with what happened
      // here.
      async function bootFirstRun(): Promise<{ playerId: string; itemId: string }> {
        const transport = new MemoryTransport();
        const engine = new GameEngine({
          name: 'Restart Test World',
          gamePath,
          logger: silentLogger,
          stores: makeSqliteStores({ dbPath, logger: silentLogger }),
          transports: [transport],
        });
        await engine.loadWorld();
        await engine.start();
        try {
          const client = transport.connect();
          const welcome = await joinAndWelcome(client, 'Wanderer');

          const moved = engine.movePlayer(welcome.playerId, 'east');
          if (moved.status !== 'moved') {
            throw new Error(`Expected 'moved', got '${moved.status}'.`);
          }

          const taken = engine.takeItem(welcome.playerId, 'Trinket');
          if (taken.status !== 'taken') {
            throw new Error(`Expected 'taken', got '${taken.status}'.`);
          }

          client.close();
          return { playerId: welcome.playerId, itemId: taken.item.id };
        } finally {
          await engine.stop();
        }
      }

      const { playerId, itemId } = await bootFirstRun();

      // A brand new GameEngine and a brand new IStores, pointed at the same
      // file — never the same objects the first run held, which is the
      // whole difference between this and every other suite's in-memory
      // engine: nothing here is still running for a restart to prove
      // anything against.
      const secondTransport = new MemoryTransport();
      const secondEngine = new GameEngine({
        name: 'Restart Test World',
        gamePath,
        logger: silentLogger,
        stores: makeSqliteStores({ dbPath, logger: silentLogger }),
        transports: [secondTransport],
      });
      await secondEngine.loadWorld();
      await secondEngine.start();
      try {
        const client = secondTransport.connect();
        const welcome = await joinAndWelcome(client, 'Wanderer');

        expect(welcome.playerId).toBe(playerId);
        expect(welcome.room.id).toBe('garden');
        expect(inventoryDataOf(client.received[1])).toEqual([
          { id: itemId, name: 'Trinket', protoId: 'trinket' },
        ]);

        client.close();
      } finally {
        await secondEngine.stop();
      }
    });
  });
});

describe('reconciliation at load', () => {
  it('returns a player whose stored room the world no longer declares to the start room', async () => {
    await withTempDir(async (dir) => {
      const dbPath = join(dir, 'world.db');

      const gamePathWithGarden = join(dir, 'game-with-garden');
      await writeWorld(gamePathWithGarden, {
        rooms: {
          start: { id: 'start-room', name: 'Start Room', start: true, exits: { east: 'garden' } },
          garden: { id: 'garden', name: 'Garden', exits: { west: 'start-room' } },
        },
      });

      async function bootAndWalkToGarden(): Promise<string> {
        const transport = new MemoryTransport();
        const engine = new GameEngine({
          name: 'Reconciliation Test World',
          gamePath: gamePathWithGarden,
          logger: silentLogger,
          stores: makeSqliteStores({ dbPath, logger: silentLogger }),
          transports: [transport],
        });
        await engine.loadWorld();
        await engine.start();
        try {
          const client = transport.connect();
          const welcome = await joinAndWelcome(client, 'Displaced');

          const moved = engine.movePlayer(welcome.playerId, 'east');
          if (moved.status !== 'moved') {
            throw new Error(`Expected 'moved', got '${moved.status}'.`);
          }

          client.close();
          return welcome.playerId;
        } finally {
          await engine.stop();
        }
      }

      const playerId = await bootAndWalkToGarden();

      // The world a second boot reads: the creator removed the garden, so the
      // row this player left behind names a room that no longer exists.
      const gamePathWithoutGarden = join(dir, 'game-without-garden');
      await writeWorld(gamePathWithoutGarden, {
        rooms: { start: { id: 'start-room', name: 'Start Room', start: true, exits: {} } },
      });

      const secondTransport = new MemoryTransport();
      const secondEngine = new GameEngine({
        name: 'Reconciliation Test World',
        gamePath: gamePathWithoutGarden,
        logger: silentLogger,
        stores: makeSqliteStores({ dbPath, logger: silentLogger }),
        transports: [secondTransport],
      });
      await secondEngine.loadWorld();
      await secondEngine.start();
      try {
        const client = secondTransport.connect();
        const welcome = await joinAndWelcome(client, 'Displaced');

        expect(welcome.playerId).toBe(playerId);
        expect(welcome.room.id).toBe('start-room');

        client.close();
      } finally {
        await secondEngine.stop();
      }
    });
  });
});

describe('resuming a session after disconnecting', () => {
  // One engine, in memory, for the whole block: neither case here needs a
  // restart, so the default isolation applies — nothing on disk, nothing
  // shared with any other file.
  let engine: GameEngine;
  let transport: MemoryTransport;
  let dir: string;
  const clients: IMemoryClient[] = [];

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mudloom-persistence-resume-'));
    await writeWorld(dir, {
      rooms: { start: { id: 'start-room', name: 'Start Room', start: true, exits: {} } },
    });

    transport = new MemoryTransport();
    engine = new GameEngine({
      name: 'Resume Test World',
      gamePath: dir,
      logger: silentLogger,
      stores: makeSqliteStores({ dbPath: ':memory:', logger: silentLogger }),
      transports: [transport],
    });
    await engine.loadWorld();
    await engine.start();
  });

  afterAll(async () => {
    for (const client of clients) {
      client.close();
    }
    await engine.stop();
    await rm(dir, { recursive: true, force: true });
  });

  function connect(): IMemoryClient {
    const client = transport.connect();
    clients.push(client);
    return client;
  }

  it('refuses the same name while its owner is still connected', async () => {
    const holder = connect();
    await joinAndWelcome(holder, 'Holder');

    const impostor = connect();
    impostor.send({ type: 'player:join', username: 'Holder' });
    await new Promise<void>((settle) => {
      setImmediate(settle);
    });

    const rejection = impostor.received[0];
    if (rejection === undefined || rejection.type !== 'game:rejected') {
      throw new Error(
        `Expected 'game:rejected', got ${rejection === undefined ? 'nothing' : `'${rejection.type}'`}.`,
      );
    }
    expect(rejection.data.reason).toBe('name-taken');
  });

  it('resumes the same player, not a new one, once the original connection is gone', async () => {
    const original = connect();
    const originalWelcome = await joinAndWelcome(original, 'Resumable');

    original.close();

    const resumer = connect();
    const resumedWelcome = await joinAndWelcome(resumer, 'Resumable');

    expect(resumedWelcome.playerId).toBe(originalWelcome.playerId);
  });
});
