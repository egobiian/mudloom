import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers';

import { afterEach, describe, expect, it } from 'vitest';

import type { JsonValue } from '@mudloom/shared';

// Not exported from @mudloom/server's public entry point on purpose, the same
// reasoning every other suite in this repository gives for its own imports:
// straight from source by relative .ts path, so this file never depends on
// packages/server having been built.
import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type { IStores } from '../packages/server/src/persistence/stores.ts';
import { MAX_JSON_BYTES } from '../packages/server/src/persistence/json-value.ts';
// Every engine here gets an in-memory database unless it restarts: isolation
// with nothing on disk. The one test that restarts points both engines at a
// file in its own temporary directory. Nothing here ever reaches the project's
// own data/.
import { makeSqliteStores } from '../storage/src/index.ts';
import { MemoryTransport } from '../transports/memory/index.ts';
import type { IMemoryClient } from '../transports/memory/index.ts';

const silentLogger: ILogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

// What a world's file hands the engine is whatever it likes, because world
// files run type-stripped. Every refusal below needs to send something the
// signature forbids, and this is the one place that says so.
function unchecked(value: unknown): JsonValue {
  return value as JsonValue;
}

function isDeepFrozen(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) {
    return true;
  }
  return Object.isFrozen(value) && Object.values(value).every(isDeepFrozen);
}

// One macrotask, enough for a join to reach the store and answer.
function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

// ── Throwaway worlds ─────────────────────────────────

interface IWorldFiles {
  // File name (without extension) to the source it holds.
  rooms: Record<string, string>;
  npcs?: Record<string, string>;
  enemies?: Record<string, string>;
}

const tempDirs: string[] = [];
const engines: GameEngine[] = [];
const clients: IMemoryClient[] = [];

// A fresh directory per world: Node caches an import by its URL, so a path
// reused between worlds would hand the second one the first one's modules.
async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeWorld(files: IWorldFiles): Promise<string> {
  const dir = await makeTempDir('mudloom-live-characters-world-');
  // Empty rather than absent: the loader only fails on a missing directory.
  await mkdir(join(dir, 'commands'));
  const sections: [string, Record<string, string> | undefined][] = [
    ['rooms', files.rooms],
    ['npcs', files.npcs],
    ['enemies', files.enemies],
  ];
  for (const [name, sources] of sections) {
    if (sources === undefined) {
      continue;
    }
    await mkdir(join(dir, name));
    for (const [file, source] of Object.entries(sources)) {
      await writeFile(join(dir, name, `${file}.ts`), source, 'utf8');
    }
  }
  return dir;
}

function roomSource(id: string, start: boolean, exits: Record<string, string> = {}): string {
  return `export default { id: '${id}', name: '${id}', ${start ? 'start: true, ' : ''}exits: ${JSON.stringify(exits)} };`;
}

function characterSource(id: string, room: string, extra = ''): string {
  return `export default { id: '${id}', name: '${id}', room: '${room}'${extra} };`;
}

// One room with two NPCs and two enemies in it: enough for every value test.
function standardWorld(): Promise<string> {
  return writeWorld({
    rooms: { hub: roomSource('hub', true, { north: 'vault' }), vault: roomSource('vault', false, { south: 'hub' }) },
    npcs: {
      innkeeper: characterSource('innkeeper', 'hub', ", dialogue: { greeting: 'secret dialogue' }"),
      smith: characterSource('smith', 'hub'),
    },
    enemies: {
      rat: characterSource('rat', 'hub', ', health: 7, damage: 2'),
      wolf: characterSource('wolf', 'hub', ', health: 9, damage: 3'),
    },
  });
}

interface IRunning {
  readonly engine: GameEngine;
  readonly transport: MemoryTransport;
  join(username: string): Promise<{ id: string; client: IMemoryClient }>;
}

function makeEngine(gamePath: string, stores: IStores = makeSqliteStores({ dbPath: ':memory:', logger: silentLogger })): {
  engine: GameEngine;
  transport: MemoryTransport;
} {
  const transport = new MemoryTransport();
  const engine = new GameEngine({
    name: 'Live Characters Test World',
    gamePath,
    logger: silentLogger,
    stores,
    transports: [transport],
  });
  engines.push(engine);
  return { engine, transport };
}

async function startEngine(
  gamePath: string,
  stores?: IStores,
): Promise<IRunning> {
  const { engine, transport } = makeEngine(gamePath, stores);
  await engine.loadWorld();
  await engine.start();
  return {
    engine,
    transport,
    join: async (username) => {
      const client = transport.connect();
      clients.push(client);
      client.send({ type: 'player:join', username });
      await settle();
      const welcome = client.received[0];
      if (welcome === undefined || welcome.type !== 'game:welcome') {
        throw new Error('Expected game:welcome after joining.');
      }
      return { id: welcome.data.playerId, client };
    },
  };
}

afterEach(async () => {
  for (const client of clients.splice(0)) {
    client.close();
  }
  // stop() on an engine that never started or already stopped is a no-op.
  for (const engine of engines.splice(0)) {
    await engine.stop();
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── Values ───────────────────────────────────────────

describe('character values: reading and setting', () => {
  it('round-trips a value for an NPC and for an enemy', async () => {
    const { engine } = await startEngine(await standardWorld());

    expect(engine.setCharacterValue('innkeeper', 'mood', { calm: true, n: [1, 2] })).toEqual({ status: 'set' });
    expect(engine.setCharacterValue('rat', 'hp', 4)).toEqual({ status: 'set' });

    expect(engine.getCharacterValue('innkeeper', 'mood')).toEqual({ calm: true, n: [1, 2] });
    expect(engine.getCharacterValue('rat', 'hp')).toBe(4);
  });

  it('keeps two characters independent under one key', async () => {
    const { engine } = await startEngine(await standardWorld());

    engine.setCharacterValue('rat', 'hp', 4);
    engine.setCharacterValue('wolf', 'hp', 8);
    engine.setCharacterValue('innkeeper', 'hp', 'n/a');

    expect(engine.getCharacterValue('rat', 'hp')).toBe(4);
    expect(engine.getCharacterValue('wolf', 'hp')).toBe(8);
    expect(engine.getCharacterValue('innkeeper', 'hp')).toBe('n/a');
    expect(engine.getCharacterValue('smith', 'hp')).toBeUndefined();
  });

  it('answers undefined on get and no-target on set for an unknown character', async () => {
    const { engine } = await startEngine(await standardWorld());

    expect(engine.getCharacterValue('ghost', 'hp')).toBeUndefined();
    expect(engine.setCharacterValue('ghost', 'hp', 1)).toEqual({ status: 'no-target' });
    // A room id is not a character id.
    expect(engine.setCharacterValue('hub', 'hp', 1)).toEqual({ status: 'no-target' });
  });

  it('answers undefined for a key that was never set', async () => {
    const { engine } = await startEngine(await standardWorld());

    expect(engine.getCharacterValue('rat', 'never-set')).toBeUndefined();
  });

  it('works with nobody connected', async () => {
    const { engine } = await startEngine(await standardWorld());

    expect(engine.getPlayers()).toEqual([]);
    expect(engine.setCharacterValue('wolf', 'hp', 1)).toEqual({ status: 'set' });
    expect(engine.getCharacterValue('wolf', 'hp')).toBe(1);
  });
});

describe('character values: refusals', () => {
  it.each([
    ['an empty key', ''],
    ['a whitespace key', '   '],
    ['a tab and newline key', '\t\n'],
    ['a number key', 42],
    ['an undefined key', undefined],
    ['a null key', null],
  ])('refuses %s with invalid-key', async (_label, key) => {
    const { engine } = await startEngine(await standardWorld());

    expect(engine.setCharacterValue('rat', key as string, 1)).toEqual({ status: 'invalid-key' });
  });

  const cycle: Record<string, unknown> = {};
  cycle['self'] = cycle;

  it.each([
    ['a function', () => 1],
    ['undefined', undefined],
    ['NaN', Number.NaN],
    ['a cycle', cycle],
    ['a value over 64 KiB', 'x'.repeat(MAX_JSON_BYTES + 1)],
  ])('refuses %s with invalid-value and keeps the old value', async (_label, bad) => {
    const { engine } = await startEngine(await standardWorld());
    engine.setCharacterValue('rat', 'hp', 'old');

    expect(engine.setCharacterValue('rat', 'hp', unchecked(bad))).toEqual({ status: 'invalid-value' });

    expect(engine.getCharacterValue('rat', 'hp')).toBe('old');
  });

  it('answers no-target for an unknown character even when the key is also invalid', async () => {
    const { engine } = await startEngine(await standardWorld());

    expect(engine.setCharacterValue('ghost', '', 1)).toEqual({ status: 'no-target' });
  });
});

describe('character values: what comes back', () => {
  it('is frozen at every depth', async () => {
    const { engine } = await startEngine(await standardWorld());
    engine.setCharacterValue('rat', 'state', { a: [{ b: { c: [1, 2] } }], d: 'x' });

    const value = engine.getCharacterValue('rat', 'state');

    expect(value).toEqual({ a: [{ b: { c: [1, 2] } }], d: 'x' });
    expect(isDeepFrozen(value)).toBe(true);
  });

  it('is a private copy: mutating the object passed in afterwards changes nothing', async () => {
    const { engine } = await startEngine(await standardWorld());
    const source = { list: [1, 2], nested: { n: 1 } };
    engine.setCharacterValue('wolf', 'k', source);

    source.list.push(3);
    source.nested.n = 99;

    expect(Object.isFrozen(source)).toBe(false);
    expect(engine.getCharacterValue('wolf', 'k')).toEqual({ list: [1, 2], nested: { n: 1 } });
  });
});

describe('character values: staying on the server', () => {
  const SECRET = 'value-that-must-not-leak-9137';

  it('never appears in getRoom', async () => {
    const { engine } = await startEngine(await standardWorld());
    engine.setCharacterValue('rat', 'secret', SECRET);
    engine.setCharacterValue('innkeeper', 'secret', { inner: SECRET });

    const room = engine.getRoom('hub');

    expect(room?.enemies?.length).toBe(2);
    expect(JSON.stringify(room)).not.toContain(SECRET);
  });

  it('never appears in a room:update a connected client receives', async () => {
    const { engine, join } = await startEngine(await standardWorld());
    const ada = await join('Ada');
    engine.setCharacterValue('rat', 'secret', SECRET);
    engine.setCharacterValue('smith', 'secret', SECRET);
    const mark = ada.client.received.length;

    engine.movePlayerTo(ada.id, 'vault');
    engine.movePlayerTo(ada.id, 'hub');

    const updates = ada.client.received.slice(mark).filter((message) => message.type === 'room:update');
    expect(updates.length).toBeGreaterThan(0);
    expect(JSON.stringify(ada.client.received)).not.toContain(SECRET);
  });

  it('sends nothing to a connected client at the moment of a set', async () => {
    const { engine, join } = await startEngine(await standardWorld());
    const ada = await join('Ada');
    const mark = ada.client.received.length;

    engine.setCharacterValue('rat', 'hp', 1);
    await settle();

    expect(ada.client.received.length).toBe(mark);
  });
});

describe('character values: persistence', () => {
  it('writes nothing to a store for a set', async () => {
    const raw = makeSqliteStores({ dbPath: ':memory:', logger: silentLogger });
    let writes = 0;
    const stores: IStores = {
      players: {
        listAll: () => raw.players.listAll(),
        findByUsername: (username) => raw.players.findByUsername(username),
        create: (player) => raw.players.create(player),
        setRoom: (playerId, roomId) => raw.players.setRoom(playerId, roomId),
        touch: (playerId) => raw.players.touch(playerId),
        listValues: () => raw.players.listValues(),
        setValue: (playerId, key, value) => {
          writes += 1;
          return raw.players.setValue(playerId, key, value);
        },
      },
      items: raw.items,
      open: () => raw.open(),
      close: () => raw.close(),
    };
    const { engine, join } = await startEngine(await standardWorld(), stores);
    await join('Ada');

    engine.setCharacterValue('rat', 'hp', 3);
    engine.setCharacterValue('innkeeper', 'mood', 'calm');
    await settle();
    await engine.stop();

    expect(writes).toBe(0);
  });

  it('is absent in a second engine on the same file database', async () => {
    const dir = await makeTempDir('mudloom-live-characters-db-');
    const dbPath = join(dir, 'world.db');
    const world = await standardWorld();

    const first = await startEngine(world, makeSqliteStores({ dbPath, logger: silentLogger }));
    first.engine.setCharacterValue('rat', 'hp', 3);
    expect(first.engine.getCharacterValue('rat', 'hp')).toBe(3);
    await first.engine.stop();

    const second = await startEngine(world, makeSqliteStores({ dbPath, logger: silentLogger }));

    expect(second.engine.getCharacterValue('rat', 'hp')).toBeUndefined();
    expect(second.engine.setCharacterValue('rat', 'hp', 5)).toEqual({ status: 'set' });
  });
});

describe('character values: each run starts empty', () => {
  it('are gone after stop() and start() on one engine', async () => {
    const { engine } = await startEngine(await standardWorld());
    engine.setCharacterValue('rat', 'hp', 3);
    engine.setCharacterValue('innkeeper', 'mood', 'calm');

    await engine.stop();
    await engine.start();

    expect(engine.getCharacterValue('rat', 'hp')).toBeUndefined();
    expect(engine.getCharacterValue('innkeeper', 'mood')).toBeUndefined();
    expect(engine.setCharacterValue('rat', 'hp', 1)).toEqual({ status: 'set' });
  });

  it('are kept when a second start() is refused', async () => {
    const { engine } = await startEngine(await standardWorld());
    engine.setCharacterValue('rat', 'hp', 3);

    await expect(engine.start()).rejects.toThrow(/already started/);

    expect(engine.getCharacterValue('rat', 'hp')).toBe(3);
  });
});

// ── Duplicate ids at load ────────────────────────────

describe('duplicate character ids at load', () => {
  async function loadFails(files: IWorldFiles): Promise<Error> {
    const { engine } = makeEngine(await writeWorld(files));
    try {
      await engine.loadWorld();
    } catch (error) {
      if (error instanceof Error) {
        return error;
      }
      throw error;
    }
    throw new Error('Expected loadWorld() to throw.');
  }

  const rooms = { hub: roomSource('hub', true) };

  it('throws for two NPCs with one id, naming both files and the id', async () => {
    const error = await loadFails({
      rooms,
      npcs: { first: characterSource('twin', 'hub'), second: characterSource('twin', 'hub') },
    });

    expect(error.message).toContain("'twin'");
    expect(error.message).toContain('first.ts');
    expect(error.message).toContain('second.ts');
  });

  it('throws for two enemies with one id, naming both files and the id', async () => {
    const error = await loadFails({
      rooms,
      enemies: { alpha: characterSource('twin', 'hub'), beta: characterSource('twin', 'hub') },
    });

    expect(error.message).toContain("'twin'");
    expect(error.message).toContain('alpha.ts');
    expect(error.message).toContain('beta.ts');
  });

  it('throws for an NPC and an enemy with one id, naming both files and the id', async () => {
    const error = await loadFails({
      rooms,
      npcs: { villager: characterSource('twin', 'hub') },
      enemies: { beast: characterSource('twin', 'hub') },
    });

    expect(error.message).toContain("'twin'");
    expect(error.message).toContain('villager.ts');
    expect(error.message).toContain('beast.ts');
  });

  it('loads a room and a character that share an id', async () => {
    const { engine } = await startEngine(
      await writeWorld({
        rooms: { well: roomSource('well', true) },
        npcs: { well: characterSource('well', 'well') },
      }),
    );

    expect(engine.getRoom('well')?.npcs?.map((npc) => npc.id)).toEqual(['well']);
    expect(engine.setCharacterValue('well', 'k', 1)).toEqual({ status: 'set' });
  });
});
