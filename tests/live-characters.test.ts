import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers';

import { afterEach, describe, expect, it } from 'vitest';

import type { IRoomState, JsonValue } from '@mudloom/shared';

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

// ── Placement ────────────────────────────────────────

// Three rooms so that a notification can be told apart from its absence: hub
// and vault each hold characters, and cellar holds none and is where a bystander
// stands. Vault may carry an onEnter hook, given as source.
function placementWorld(vaultHook = ''): Promise<string> {
  const vault = `export default { id: 'vault', name: 'vault', exits: { south: 'hub' }${vaultHook} };`;
  return writeWorld({
    rooms: {
      hub: roomSource('hub', true, { north: 'vault' }),
      vault,
      cellar: roomSource('cellar', false),
    },
    npcs: {
      innkeeper: characterSource('innkeeper', 'hub', ", dialogue: { greeting: 'secret dialogue' }"),
      smith: characterSource('smith', 'hub'),
      guard: characterSource('guard', 'vault'),
    },
    enemies: {
      rat: characterSource('rat', 'hub', ', health: 7, damage: 2'),
      wolf: characterSource('wolf', 'hub', ', health: 9, damage: 3'),
      bat: characterSource('bat', 'vault', ', health: 3, damage: 1'),
    },
  });
}

function npcIds(engine: GameEngine, roomId: string): string[] | undefined {
  return engine.getRoom(roomId)?.npcs?.map((npc) => npc.id);
}

function enemyIds(engine: GameEngine, roomId: string): string[] | undefined {
  return engine.getRoom(roomId)?.enemies?.map((enemy) => enemy.id);
}

function roomUpdates(client: IMemoryClient, mark: number): IRoomState[] {
  return client.received.slice(mark).flatMap((message) => (message.type === 'room:update' ? [message.data] : []));
}

interface IPopulated extends IRunning {
  readonly ada: { id: string; client: IMemoryClient };
  readonly bob: { id: string; client: IMemoryClient };
  readonly cy: { id: string; client: IMemoryClient };
}

// Ada stands in hub, Bob in vault and Cy in cellar. Nothing a test asserts on
// has been received yet when this answers: the marks are taken after the moves.
async function populate(gamePath: string): Promise<IPopulated> {
  const running = await startEngine(gamePath);
  const ada = await running.join('Ada');
  const bob = await running.join('Bob');
  const cy = await running.join('Cy');
  running.engine.movePlayerTo(bob.id, 'vault');
  running.engine.movePlayerTo(cy.id, 'cellar');
  await settle();
  return { ...running, ada, bob, cy };
}

describe('removing a character', () => {
  it('answers removed and takes an NPC out of getRoom and getCharacterRoomId', async () => {
    const { engine } = await startEngine(await placementWorld());

    expect(engine.getCharacterRoomId('smith')).toBe('hub');
    expect(engine.removeCharacter('smith')).toEqual({ status: 'removed' });

    expect(npcIds(engine, 'hub')).toEqual(['innkeeper']);
    expect(enemyIds(engine, 'hub')).toEqual(['rat', 'wolf']);
    expect(engine.getCharacterRoomId('smith')).toBeUndefined();
  });

  it('answers removed and takes an enemy out of getRoom and getCharacterRoomId', async () => {
    const { engine } = await startEngine(await placementWorld());

    expect(engine.getCharacterRoomId('rat')).toBe('hub');
    expect(engine.removeCharacter('rat')).toEqual({ status: 'removed' });

    expect(enemyIds(engine, 'hub')).toEqual(['wolf']);
    expect(npcIds(engine, 'hub')).toEqual(['innkeeper', 'smith']);
    expect(engine.getCharacterRoomId('rat')).toBeUndefined();
  });

  it('can no longer be interacted with, and present leaves it out', async () => {
    const { engine, ada } = await populate(await placementWorld());
    expect(engine.interactWith(ada.id, 'rat').status).toBe('interacted');

    engine.removeCharacter('rat');
    const result = engine.interactWith(ada.id, 'rat');

    expect(result.status).toBe('not-found');
    if (result.status !== 'not-found') {
      throw new Error('Expected not-found.');
    }
    expect(result.present).not.toContain('rat');
    expect(result.present).toContain('wolf');
    expect(result.present).toContain('innkeeper');
  });

  it('sends one room:update without it to the room it left, and nothing elsewhere', async () => {
    const { engine, ada, bob, cy } = await populate(await placementWorld());
    const marks = [ada, bob, cy].map((who) => who.client.received.length);

    engine.removeCharacter('rat');
    await settle();

    const inHub = roomUpdates(ada.client, marks[0] ?? 0);
    expect(inHub.length).toBe(1);
    expect(inHub[0]?.id).toBe('hub');
    expect(inHub[0]?.enemies.map((enemy) => enemy.id)).toEqual(['wolf']);
    expect(ada.client.received.length).toBe((marks[0] ?? 0) + 1);
    expect(bob.client.received.length).toBe(marks[1]);
    expect(cy.client.received.length).toBe(marks[2]);
  });

  it('keeps its values while it is out of the world', async () => {
    const { engine } = await startEngine(await placementWorld());
    engine.setCharacterValue('rat', 'hp', 4);

    engine.removeCharacter('rat');

    expect(engine.getCharacterValue('rat', 'hp')).toBe(4);
    expect(engine.setCharacterValue('rat', 'hp', 2)).toEqual({ status: 'set' });
    expect(engine.getCharacterValue('rat', 'hp')).toBe(2);
  });

  it('answers not-found for an unknown id, changing and sending nothing', async () => {
    const { engine, ada } = await populate(await placementWorld());
    const mark = ada.client.received.length;

    expect(engine.removeCharacter('ghost')).toEqual({ status: 'not-found' });
    // A room id is not a character id.
    expect(engine.removeCharacter('hub')).toEqual({ status: 'not-found' });
    await settle();

    expect(enemyIds(engine, 'hub')).toEqual(['rat', 'wolf']);
    expect(ada.client.received.length).toBe(mark);
  });

  it('answers not-placed for one already removed, sending nothing', async () => {
    const { engine, ada } = await populate(await placementWorld());
    engine.removeCharacter('rat');
    await settle();
    const mark = ada.client.received.length;

    expect(engine.removeCharacter('rat')).toEqual({ status: 'not-placed' });
    await settle();

    expect(ada.client.received.length).toBe(mark);
    expect(enemyIds(engine, 'hub')).toEqual(['wolf']);
  });
});

describe('placing a character', () => {
  it('restores a removed character to getRoom, getCharacterRoomId and interactWith', async () => {
    const { engine, ada } = await populate(await placementWorld());
    engine.removeCharacter('rat');
    await settle();
    const mark = ada.client.received.length;

    expect(engine.placeCharacter('rat', 'hub')).toEqual({ status: 'placed' });
    await settle();

    expect(enemyIds(engine, 'hub')).toEqual(['wolf', 'rat']);
    expect(engine.getCharacterRoomId('rat')).toBe('hub');
    expect(engine.interactWith(ada.id, 'rat').status).toBe('interacted');
    const updates = roomUpdates(ada.client, mark);
    expect(updates.length).toBe(1);
    expect(updates[0]?.enemies.map((enemy) => enemy.id)).toEqual(['wolf', 'rat']);
  });

  it('places a removed character in a room other than its authored one', async () => {
    const { engine, bob, ada } = await populate(await placementWorld());
    engine.removeCharacter('smith');
    await settle();
    const adaMark = ada.client.received.length;
    const bobMark = bob.client.received.length;

    expect(engine.placeCharacter('smith', 'vault')).toEqual({ status: 'placed' });
    await settle();

    expect(npcIds(engine, 'vault')).toEqual(['guard', 'smith']);
    expect(engine.getCharacterRoomId('smith')).toBe('vault');
    expect(roomUpdates(bob.client, bobMark).length).toBe(1);
    expect(ada.client.received.length).toBe(adaMark);
  });

  it('moves a character standing elsewhere, notifying each room once with its own state', async () => {
    const { engine, ada, bob, cy } = await populate(await placementWorld());
    const marks = [ada, bob, cy].map((who) => who.client.received.length);

    expect(engine.placeCharacter('wolf', 'vault')).toEqual({ status: 'placed' });
    await settle();

    expect(enemyIds(engine, 'hub')).toEqual(['rat']);
    expect(enemyIds(engine, 'vault')).toEqual(['bat', 'wolf']);
    expect(engine.getCharacterRoomId('wolf')).toBe('vault');

    const inHub = roomUpdates(ada.client, marks[0] ?? 0);
    expect(inHub.length).toBe(1);
    expect(inHub[0]?.id).toBe('hub');
    expect(inHub[0]?.enemies.map((enemy) => enemy.id)).toEqual(['rat']);

    const inVault = roomUpdates(bob.client, marks[1] ?? 0);
    expect(inVault.length).toBe(1);
    expect(inVault[0]?.id).toBe('vault');
    expect(inVault[0]?.enemies.map((enemy) => enemy.id)).toEqual(['bat', 'wolf']);

    expect(cy.client.received.length).toBe(marks[2]);
  });

  it('is never listed in two rooms, and an enemy stays an enemy and an NPC an NPC', async () => {
    const { engine } = await startEngine(await placementWorld());

    engine.placeCharacter('wolf', 'vault');
    engine.placeCharacter('smith', 'cellar');

    for (const roomId of ['hub', 'vault', 'cellar']) {
      const room = engine.getRoom(roomId);
      const ids = [...(room?.npcs ?? []), ...(room?.enemies ?? [])].map((character) => character.id);
      expect(ids.filter((id) => id === 'wolf' || id === 'smith').length).toBe(roomId === 'hub' ? 0 : 1);
    }
    expect(enemyIds(engine, 'vault')).toContain('wolf');
    expect(npcIds(engine, 'vault')).not.toContain('wolf');
    expect(npcIds(engine, 'cellar')).toEqual(['smith']);
    expect(enemyIds(engine, 'cellar')).toEqual([]);
  });

  it('answers placed where it already stands, sending nothing and keeping the order', async () => {
    const { engine, ada, bob } = await populate(await placementWorld());
    const marks = [ada, bob].map((who) => who.client.received.length);

    expect(engine.placeCharacter('rat', 'hub')).toEqual({ status: 'placed' });
    expect(engine.placeCharacter('smith', 'hub')).toEqual({ status: 'placed' });
    await settle();

    expect(enemyIds(engine, 'hub')).toEqual(['rat', 'wolf']);
    expect(npcIds(engine, 'hub')).toEqual(['innkeeper', 'smith']);
    expect(ada.client.received.length).toBe(marks[0]);
    expect(bob.client.received.length).toBe(marks[1]);
  });

  it('answers not-found for an unknown character, changing and sending nothing', async () => {
    const { engine, ada } = await populate(await placementWorld());
    const mark = ada.client.received.length;

    expect(engine.placeCharacter('ghost', 'hub')).toEqual({ status: 'not-found' });
    await settle();

    expect(ada.client.received.length).toBe(mark);
    expect(engine.getCharacterRoomId('ghost')).toBeUndefined();
  });

  it('answers no-room for an undeclared room, changing and sending nothing', async () => {
    const { engine, ada, bob } = await populate(await placementWorld());
    engine.removeCharacter('bat');
    await settle();
    const marks = [ada, bob].map((who) => who.client.received.length);

    expect(engine.placeCharacter('rat', 'nowhere')).toEqual({ status: 'no-room' });
    expect(engine.placeCharacter('bat', 'nowhere')).toEqual({ status: 'no-room' });
    // A character id is not a room id.
    expect(engine.placeCharacter('rat', 'wolf')).toEqual({ status: 'no-room' });
    await settle();

    expect(engine.getCharacterRoomId('rat')).toBe('hub');
    expect(engine.getCharacterRoomId('bat')).toBeUndefined();
    expect(enemyIds(engine, 'hub')).toEqual(['rat', 'wolf']);
    expect(ada.client.received.length).toBe(marks[0]);
    expect(bob.client.received.length).toBe(marks[1]);
  });
});

describe('placement timing and lifecycle', () => {
  it('takes effect immediately from inside a hook, with no pulse', async () => {
    const hook = `, onEnter: (_playerId, engine) => {
      const removed = engine.removeCharacter('rat');
      const ratAfter = engine.getCharacterRoomId('rat') ?? 'none';
      const placed = engine.placeCharacter('wolf', 'vault');
      const wolfAfter = engine.getCharacterRoomId('wolf') ?? 'none';
      const hubEnemies = engine.getRoom('hub').enemies.map((enemy) => enemy.id).join(',');
      const vaultEnemies = engine.getRoom('vault').enemies.map((enemy) => enemy.id).join(',');
      engine.setCharacterValue('smith', 'seen', {
        removed: removed.status, ratAfter, placed: placed.status, wolfAfter, hubEnemies, vaultEnemies,
      });
    }`;
    const { engine, ada } = await startEngine(await placementWorld(hook)).then(async (running) => ({
      engine: running.engine,
      ada: await running.join('Ada'),
    }));

    engine.movePlayerTo(ada.id, 'vault');

    expect(engine.getCharacterValue('smith', 'seen')).toEqual({
      removed: 'removed',
      ratAfter: 'none',
      placed: 'placed',
      wolfAfter: 'vault',
      hubEnemies: '',
      vaultEnemies: 'bat,wolf',
    });
    expect(enemyIds(engine, 'hub')).toEqual([]);
    expect(enemyIds(engine, 'vault')).toEqual(['bat', 'wolf']);
  });

  it('works on a loaded engine that has not started', async () => {
    const { engine } = makeEngine(await placementWorld());
    await engine.loadWorld();

    expect(engine.getCharacterRoomId('rat')).toBe('hub');
    expect(engine.removeCharacter('rat')).toEqual({ status: 'removed' });
    expect(engine.placeCharacter('wolf', 'vault')).toEqual({ status: 'placed' });
    expect(engine.placeCharacter('rat', 'cellar')).toEqual({ status: 'placed' });

    expect(enemyIds(engine, 'hub')).toEqual([]);
    expect(enemyIds(engine, 'vault')).toEqual(['bat', 'wolf']);
    expect(enemyIds(engine, 'cellar')).toEqual(['rat']);
    expect(engine.getCharacterRoomId('wolf')).toBe('vault');
  });

  it('restores authored placement and load order on a new run', async () => {
    const { engine } = await startEngine(await placementWorld());
    const authored = Object.fromEntries(
      ['hub', 'vault', 'cellar'].map((id) => [id, { npcs: npcIds(engine, id), enemies: enemyIds(engine, id) }]),
    );
    expect(authored['hub']).toEqual({ npcs: ['innkeeper', 'smith'], enemies: ['rat', 'wolf'] });

    engine.removeCharacter('rat');
    engine.placeCharacter('wolf', 'vault');
    // Leaves and returns to its own room, so it is no longer where load put it
    // in the list.
    engine.placeCharacter('innkeeper', 'cellar');
    engine.placeCharacter('innkeeper', 'hub');
    expect(npcIds(engine, 'hub')).toEqual(['smith', 'innkeeper']);

    await engine.stop();
    await engine.start();

    for (const id of ['hub', 'vault', 'cellar']) {
      expect({ npcs: npcIds(engine, id), enemies: enemyIds(engine, id) }).toEqual(authored[id]);
    }
    expect(engine.getCharacterRoomId('rat')).toBe('hub');
    expect(engine.getCharacterRoomId('wolf')).toBe('hub');
    expect(engine.getCharacterRoomId('innkeeper')).toBe('hub');
  });

  it('does not restore anything when a second start() is refused', async () => {
    const { engine } = await startEngine(await placementWorld());
    engine.removeCharacter('rat');
    engine.placeCharacter('wolf', 'vault');

    await expect(engine.start()).rejects.toThrow(/already started/);

    expect(engine.getCharacterRoomId('rat')).toBeUndefined();
    expect(engine.getCharacterRoomId('wolf')).toBe('vault');
    expect(enemyIds(engine, 'hub')).toEqual([]);
    expect(enemyIds(engine, 'vault')).toEqual(['bat', 'wolf']);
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
