import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers';

import { DatabaseSync } from 'node:sqlite';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { IItemPublic, ItemPlace, JsonValue, WelcomePayload } from '@mudloom/shared';

// Straight from source by relative .ts path, the same reasoning
// tests/items.test.ts gives: this file never depends on a build.
import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type { ServerMessage } from '../packages/server/src/net/transport.ts';
import type { IItemStore, IStoredItem, IStores } from '../packages/server/src/persistence/stores.ts';
// In-memory by default; the restart and seeding tests use a file in a temp
// directory instead. Nothing here ever reaches the project's own data/.
import { makeSqliteStores } from '../storage/src/index.ts';
import { MIGRATIONS } from '../storage/src/migrations.ts';
import { MemoryTransport } from '../transports/memory/index.ts';
import type { IMemoryClient } from '../transports/memory/index.ts';

// The engine takes its timers from node:timers by name, which a named import
// binds at load, so the autosave is put on a clock the test advances by hand:
// vi.useFakeTimers would patch globals the engine never reads. Only the two
// interval functions are replaced, setImmediate stays real, and nothing that
// does not call advance() ever sees an interval fire, so no test waits on a
// duration.
const clock = vi.hoisted(() => {
  interface IInterval {
    run: () => void;
    every: number;
    next: number;
  }
  const intervals = new Map<number, IInterval>();
  let now = 0;
  let nextHandle = 1;

  return {
    reset(): void {
      intervals.clear();
      now = 0;
    },
    setInterval(run: () => void, every: number): number {
      const handle = nextHandle;
      nextHandle += 1;
      intervals.set(handle, { run, every, next: now + every });
      return handle;
    },
    clearInterval(handle: number | undefined): void {
      if (handle !== undefined) {
        intervals.delete(handle);
      }
    },
    advance(ms: number): void {
      const target = now + ms;
      for (;;) {
        let dueHandle: number | undefined;
        let due: IInterval | undefined;
        for (const [handle, interval] of intervals) {
          if (interval.next <= target && (due === undefined || interval.next < due.next)) {
            dueHandle = handle;
            due = interval;
          }
        }
        if (due === undefined || dueHandle === undefined) {
          break;
        }
        now = due.next;
        due.next += due.every;
        due.run();
      }
      now = target;
    },
  };
});

vi.mock('node:timers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:timers')>()),
  setInterval: clock.setInterval,
  clearInterval: clock.clearInterval,
}));

const silentLogger: ILogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

const WORLD = {
  rooms: {
    start: { id: 'start-room', name: 'Start Room', start: true, exits: { north: 'other-room' } },
    other: { id: 'other-room', name: 'Other Room', exits: { south: 'start-room' } },
  },
  items: {
    lamp: {
      id: 'lamp',
      name: 'Lamp',
      description: 'A brass lamp.',
      portable: true,
    },
    // Declares spawn on purpose: the seeding tests need a prototype the
    // boot-time pass seeds.
    relic: { id: 'relic', name: 'Relic', spawn: ['start-room'] },
  },
};

async function writeWorld(
  gamePath: string,
  spec: { rooms: Record<string, unknown>; items: Record<string, unknown> },
): Promise<void> {
  await mkdir(join(gamePath, 'rooms'), { recursive: true });
  await mkdir(join(gamePath, 'commands'), { recursive: true });
  await mkdir(join(gamePath, 'items'), { recursive: true });
  for (const [dirName, entries] of [
    ['rooms', spec.rooms],
    ['items', spec.items],
  ] as const) {
    for (const [filename, def] of Object.entries(entries)) {
      await writeFile(
        join(gamePath, dirName, `${filename}.ts`),
        `export default ${JSON.stringify(def, null, 2)};\n`,
        'utf8',
      );
    }
  }
}

function turn(): Promise<void> {
  return new Promise<void>((settle) => {
    setImmediate(settle);
  });
}

async function joinAndWelcome(client: IMemoryClient, username: string): Promise<WelcomePayload> {
  client.send({ type: 'player:join', username });
  await turn();
  const welcome = client.received[0];
  if (welcome === undefined || welcome.type !== 'game:welcome') {
    throw new Error(`Expected 'game:welcome', got ${welcome === undefined ? 'nothing' : `'${welcome.type}'`}.`);
  }
  return welcome.data;
}

function createdItem(result: { status: string; item?: IItemPublic }): IItemPublic {
  if (result.status !== 'created' || result.item === undefined) {
    throw new Error(`Expected 'created', got '${result.status}'.`);
  }
  return result.item;
}

// Whether a message batch holds a room:update listing the instance on the floor.
function roomUpdatesWith(messages: readonly ServerMessage[], itemId: string): number {
  return messages.filter(
    (m) => m.type === 'room:update' && m.data.items.some((i) => i.id === itemId),
  ).length;
}

function roomUpdates(messages: readonly ServerMessage[]): number {
  return messages.filter((m) => m.type === 'room:update').length;
}

function inventoryUpdates(messages: readonly ServerMessage[]): IItemPublic[][] {
  const payloads: IItemPublic[][] = [];
  for (const message of messages) {
    if (message.type === 'inventory:update') {
      payloads.push(message.data);
    }
  }
  return payloads;
}

async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'mudloom-item-lifecycle-'));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('creating and destroying items on a running engine', () => {
  let engine: GameEngine;
  let transport: MemoryTransport;
  let dir: string;
  const clients: IMemoryClient[] = [];

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mudloom-item-lifecycle-live-'));
    await writeWorld(join(dir, 'game'), WORLD);
    transport = new MemoryTransport();
    engine = new GameEngine({
      name: 'Item Lifecycle Test World',
      gamePath: join(dir, 'game'),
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

  async function joinPlayer(
    username: string,
    roomId?: string,
  ): Promise<{ playerId: string; client: IMemoryClient }> {
    const client = transport.connect();
    clients.push(client);
    const welcome = await joinAndWelcome(client, username);
    if (roomId !== undefined) {
      engine.movePlayerTo(welcome.playerId, roomId);
    }
    return { playerId: welcome.playerId, client };
  }

  describe('createItem', () => {
    it('creates in a room: a fresh id, the public shape, listed by getRoom, and told to that room only', async () => {
      const here = await joinPlayer('RoomWatcherHere');
      const there = await joinPlayer('RoomWatcherThere', 'other-room');
      const hereBefore = here.client.received.length;
      const thereBefore = there.client.received.length;

      const first = createdItem(engine.createItem('lamp', { kind: 'room', id: 'start-room' }));
      const second = createdItem(engine.createItem('lamp', { kind: 'room', id: 'start-room' }));

      expect(first).toEqual({
        id: first.id,
        name: 'Lamp',
        protoId: 'lamp',
        description: 'A brass lamp.',
      });
      expect(first.id).not.toBe(second.id);
      expect(engine.getRoom('start-room')?.items.map((i) => i.id)).toEqual(
        expect.arrayContaining([first.id, second.id]),
      );
      expect(engine.getRoom('other-room')?.items.some((i) => i.id === first.id)).toBe(false);

      const hereNew = here.client.received.slice(hereBefore);
      expect(roomUpdatesWith(hereNew, first.id)).toBeGreaterThan(0);
      expect(roomUpdatesWith(hereNew, second.id)).toBeGreaterThan(0);
      expect(roomUpdates(there.client.received.slice(thereBefore))).toBe(0);
    });

    it("creates in a connected player's inventory and tells that player alone", async () => {
      const owner = await joinPlayer('PackOwner');
      const bystander = await joinPlayer('PackBystander');
      const ownerBefore = owner.client.received.length;
      const bystanderBefore = bystander.client.received.length;

      const item = createdItem(engine.createItem('lamp', { kind: 'player', id: owner.playerId }));

      expect(engine.getInventory(owner.playerId)).toEqual([item]);
      expect(engine.getInventory(bystander.playerId)).toEqual([]);
      const updates = inventoryUpdates(owner.client.received.slice(ownerBefore));
      expect(updates).toHaveLength(1);
      expect(updates[0]).toEqual([item]);
      expect(inventoryUpdates(bystander.client.received.slice(bystanderBefore))).toHaveLength(0);
      // A carried item is not on the floor, so the room is not told.
      expect(roomUpdates(bystander.client.received.slice(bystanderBefore))).toBe(0);
    });

    it('answers no-prototype for an unknown prototype id, including one that is not a string', () => {
      expect(engine.createItem('nothing-like-it', { kind: 'room', id: 'start-room' })).toEqual({
        status: 'no-prototype',
      });
      const bogus = 42 as unknown as string;
      expect(engine.createItem(bogus, { kind: 'room', id: 'start-room' })).toEqual({
        status: 'no-prototype',
      });
    });

    it('answers no-place for an unknown room, an unknown player and a player who left', async () => {
      const leaver = await joinPlayer('Leaver');
      leaver.client.close();
      await turn();

      expect(engine.createItem('lamp', { kind: 'room', id: 'no-such-room' })).toEqual({ status: 'no-place' });
      expect(engine.createItem('lamp', { kind: 'player', id: 'no-such-player' })).toEqual({ status: 'no-place' });
      expect(engine.createItem('lamp', { kind: 'player', id: leaver.playerId })).toEqual({ status: 'no-place' });
    });

    it('answers no-place, and does not throw, for a malformed place', () => {
      const malformed: unknown[] = [
        null,
        undefined,
        'start-room',
        {},
        { kind: 'room' },
        { kind: 'floor', id: 'start-room' },
        { kind: 'room', id: 7 },
        { kind: 'player', id: null },
      ];
      for (const place of malformed) {
        expect(engine.createItem('lamp', place as ItemPlace)).toEqual({ status: 'no-place' });
        expect(engine.destroyItem(place as ItemPlace, 'whatever')).toEqual({ status: 'no-place' });
      }
    });
  });

  describe('destroyItem', () => {
    it('destroys in a room: removed from memory, the room told, the item handed back', async () => {
      const watcher = await joinPlayer('DestroyWatcher');
      const item = createdItem(engine.createItem('lamp', { kind: 'room', id: 'start-room' }));
      const before = watcher.client.received.length;

      const result = engine.destroyItem({ kind: 'room', id: 'start-room' }, item.id);

      expect(result).toEqual({ status: 'destroyed', item });
      expect(engine.getRoom('start-room')?.items.some((i) => i.id === item.id)).toBe(false);
      const told = watcher.client.received.slice(before);
      expect(roomUpdates(told)).toBe(1);
      expect(roomUpdatesWith(told, item.id)).toBe(0);
    });

    it("destroys in an inventory: removed from memory, that player told, the item handed back", async () => {
      const owner = await joinPlayer('DestroyOwner');
      const other = await joinPlayer('DestroyOther');
      const item = createdItem(engine.createItem('lamp', { kind: 'player', id: owner.playerId }));
      const ownerBefore = owner.client.received.length;
      const otherBefore = other.client.received.length;

      const result = engine.destroyItem({ kind: 'player', id: owner.playerId }, item.id);

      expect(result).toEqual({ status: 'destroyed', item });
      expect(engine.getInventory(owner.playerId)).toEqual([]);
      const updates = inventoryUpdates(owner.client.received.slice(ownerBefore));
      expect(updates).toHaveLength(1);
      expect(updates[0]).toEqual([]);
      expect(inventoryUpdates(other.client.received.slice(otherBefore))).toHaveLength(0);
    });

    it('answers no-place for an unknown room and for an offline player', async () => {
      const leaver = await joinPlayer('DestroyLeaver');
      leaver.client.close();
      await turn();

      expect(engine.destroyItem({ kind: 'room', id: 'no-such-room' }, 'x')).toEqual({ status: 'no-place' });
      expect(engine.destroyItem({ kind: 'player', id: leaver.playerId }, 'x')).toEqual({ status: 'no-place' });
    });

    it('answers not-found for an id the place does not hold, and moves nothing, including an id held elsewhere', async () => {
      const owner = await joinPlayer('NotFoundOwner');
      const inRoom = createdItem(engine.createItem('lamp', { kind: 'room', id: 'other-room' }));
      const inPack = createdItem(engine.createItem('lamp', { kind: 'player', id: owner.playerId }));

      expect(engine.destroyItem({ kind: 'room', id: 'start-room' }, 'no-such-id')).toEqual({ status: 'not-found' });
      expect(engine.destroyItem({ kind: 'room', id: 'start-room' }, inRoom.id)).toEqual({ status: 'not-found' });
      expect(engine.destroyItem({ kind: 'room', id: 'other-room' }, inPack.id)).toEqual({ status: 'not-found' });
      expect(engine.destroyItem({ kind: 'player', id: owner.playerId }, inRoom.id)).toEqual({ status: 'not-found' });
      const notAString = 5 as unknown as string;
      expect(engine.destroyItem({ kind: 'room', id: 'start-room' }, notAString)).toEqual({ status: 'not-found' });

      expect(engine.getRoom('other-room')?.items.some((i) => i.id === inRoom.id)).toBe(true);
      expect(engine.getInventory(owner.playerId)).toEqual([inPack]);
    });
  });
});

describe('an engine that is not started', () => {
  it('answers no-place to both operations, for a room that is loaded as well as for one that is not', async () => {
    await withTempDir(async (dir) => {
      await writeWorld(join(dir, 'game'), WORLD);
      const engine = new GameEngine({
        name: 'Item Lifecycle Idle World',
        gamePath: join(dir, 'game'),
        logger: silentLogger,
        stores: makeSqliteStores({ dbPath: ':memory:', logger: silentLogger }),
        transports: [],
      });
      try {
        await engine.loadWorld();
        expect(engine.createItem('lamp', { kind: 'room', id: 'start-room' })).toEqual({ status: 'no-place' });
        expect(engine.createItem('lamp', { kind: 'player', id: 'someone' })).toEqual({ status: 'no-place' });
        expect(engine.destroyItem({ kind: 'room', id: 'start-room' }, 'x')).toEqual({ status: 'no-place' });
      } finally {
        await engine.stop();
      }
    });
  });
});

describe('items across a restart', () => {
  function buildEngine(dir: string, dbPath: string, transport: MemoryTransport) {
    const stores = makeSqliteStores({ dbPath, logger: silentLogger });
    const engine = new GameEngine({
      name: 'Item Lifecycle Restart World',
      gamePath: join(dir, 'game'),
      logger: silentLogger,
      stores,
      transports: [transport],
    });
    return { engine, stores };
  }

  it('keeps a created room item and a created carried item with their ids, and not a destroyed one', async () => {
    await withTempDir(async (dir) => {
      await writeWorld(join(dir, 'game'), WORLD);
      const dbPath = join(dir, 'world.db');

      const firstTransport = new MemoryTransport();
      const first = buildEngine(dir, dbPath, firstTransport);
      await first.engine.loadWorld();
      await first.engine.start();
      const client = firstTransport.connect();
      const welcome = await joinAndWelcome(client, 'Persistent');
      const roomItem = createdItem(first.engine.createItem('lamp', { kind: 'room', id: 'other-room' }));
      const packItem = createdItem(first.engine.createItem('lamp', { kind: 'player', id: welcome.playerId }));
      const goneRoomItem = createdItem(first.engine.createItem('lamp', { kind: 'room', id: 'other-room' }));
      const gonePackItem = createdItem(first.engine.createItem('lamp', { kind: 'player', id: welcome.playerId }));
      first.engine.destroyItem({ kind: 'room', id: 'other-room' }, goneRoomItem.id);
      first.engine.destroyItem({ kind: 'player', id: welcome.playerId }, gonePackItem.id);
      client.close();
      await first.engine.stop();

      const secondTransport = new MemoryTransport();
      const second = buildEngine(dir, dbPath, secondTransport);
      let rejoiner: IMemoryClient | undefined;
      try {
        await second.engine.loadWorld();
        await second.engine.start();
        rejoiner = secondTransport.connect();

        const roomIds = second.engine.getRoom('other-room')?.items.map((i) => i.id) ?? [];
        expect(roomIds).toContain(roomItem.id);
        expect(roomIds).not.toContain(goneRoomItem.id);

        const back = await joinAndWelcome(rejoiner, 'Persistent');
        expect(back.playerId).toBe(welcome.playerId);
        expect(second.engine.getInventory(back.playerId)).toEqual([packItem]);
      } finally {
        rejoiner?.close();
        await second.engine.stop();
      }
    });
  });

  it('leaves no row behind for an item created and destroyed back to back in one turn', async () => {
    await withTempDir(async (dir) => {
      await writeWorld(join(dir, 'game'), WORLD);
      const transport = new MemoryTransport();
      const { engine } = buildEngine(dir, join(dir, 'world.db'), transport);
      await engine.loadWorld();
      await engine.start();

      const item = createdItem(engine.createItem('lamp', { kind: 'room', id: 'other-room' }));
      const result = engine.destroyItem({ kind: 'room', id: 'other-room' }, item.id);
      expect(result.status).toBe('destroyed');
      await engine.stop();

      const rows: readonly IStoredItem[] = await readAllRows(dir);
      expect(rows.some((row) => row.id === item.id)).toBe(false);
    });
  });
});

// The stores are closed by engine.stop(), so the file is reopened to read what
// actually reached disk.
async function readAllRows(dir: string): Promise<readonly IStoredItem[]> {
  const stores = makeSqliteStores({ dbPath: join(dir, 'world.db'), logger: silentLogger });
  try {
    return await stores.items.listAll();
  } finally {
    await stores.close();
  }
}

describe('seeding after a destroy (documented behaviour a world must design around)', () => {
  async function bootDestroyAndReboot(prototypeId: string, destroyOnly: boolean): Promise<{
    firstId: string;
    after: readonly IStoredItem[];
  }> {
    return withTempDir(async (dir) => {
      await writeWorld(join(dir, 'game'), WORLD);
      const dbPath = join(dir, 'world.db');
      const build = () =>
        new GameEngine({
          name: 'Item Lifecycle Seeding World',
          gamePath: join(dir, 'game'),
          logger: silentLogger,
          stores: makeSqliteStores({ dbPath, logger: silentLogger }),
          transports: [new MemoryTransport()],
        });

      const first = build();
      await first.loadWorld();
      await first.start();
      let firstId: string;
      if (destroyOnly) {
        // The prototype was seeded at load: destroy that very instance.
        const seeded = first.getRoom('start-room')?.items.find((i) => i.protoId === prototypeId);
        if (seeded === undefined) {
          throw new Error(`Expected a seeded '${prototypeId}' in start-room.`);
        }
        firstId = seeded.id;
        expect(first.destroyItem({ kind: 'room', id: 'start-room' }, seeded.id).status).toBe('destroyed');
      } else {
        // No spawn: made by hand, then destroyed — the only instance there was.
        const made = createdItem(first.createItem(prototypeId, { kind: 'room', id: 'start-room' }));
        firstId = made.id;
        expect(first.destroyItem({ kind: 'room', id: 'start-room' }, made.id).status).toBe('destroyed');
      }
      await first.stop();

      const second = build();
      try {
        await second.loadWorld();
      } finally {
        await second.stop();
      }
      return { firstId, after: await readAllRows(dir) };
    });
  }

  it('seeds a prototype that declares spawn again once its last instance was destroyed — intended, so a consumable or loot prototype must not declare spawn', async () => {
    const { firstId, after } = await bootDestroyAndReboot('relic', true);
    const relics = after.filter((row) => row.prototypeId === 'relic');
    expect(relics).toHaveLength(1);
    expect(relics[0]?.id).not.toBe(firstId);
    expect(relics[0]?.holder).toEqual({ kind: 'room', id: 'start-room' });
  });

  it('does not bring back a prototype without spawn whose last instance was destroyed', async () => {
    const { firstId, after } = await bootDestroyAndReboot('lamp', false);
    expect(after.filter((row) => row.prototypeId === 'lamp')).toEqual([]);
    expect(after.some((row) => row.id === firstId)).toBe(false);
  });
});

// Item values, over the real engine. Every engine here is built fresh, because
// the assertions count writes and a previous test's instance would make the
// count a lie.
describe('item values', () => {
  const FLUSH = 1_000;
  const LAMP_AT_START: ItemPlace = { kind: 'room', id: 'start-room' };

  interface ISetDataCall {
    itemId: string;
    data: unknown;
  }

  interface IHarness {
    readonly engine: GameEngine;
    readonly rawStores: IStores;
    readonly setDataCalls: ISetDataCall[];
    // While failures.remaining is above zero a setData is recorded and rejected.
    readonly failures: { remaining: number };
    join(username: string, roomId?: string): Promise<{ playerId: string; client: IMemoryClient }>;
    tick(ms: number): Promise<void>;
    teardown(): Promise<void>;
  }

  let worldDir = '';

  beforeAll(async () => {
    worldDir = await mkdtemp(join(tmpdir(), 'mudloom-item-values-world-'));
    await writeWorld(join(worldDir, 'game'), WORLD);
  });

  afterAll(async () => {
    await rm(worldDir, { recursive: true, force: true });
  });

  async function buildHarness(
    options: { valueFlushMs?: number; rawStores?: IStores; start?: boolean } = {},
  ): Promise<IHarness> {
    clock.reset();
    const rawStores =
      options.rawStores ?? makeSqliteStores({ dbPath: ':memory:', logger: silentLogger });
    const setDataCalls: ISetDataCall[] = [];
    const failures = { remaining: 0 };
    const items: IItemStore = {
      listAll: () => rawStores.items.listAll(),
      create: (item) => rawStores.items.create(item),
      insert: (item) => rawStores.items.insert(item),
      setHolder: (itemId, holder) => rawStores.items.setHolder(itemId, holder),
      delete: (itemId) => rawStores.items.delete(itemId),
      async setData(itemId, data) {
        setDataCalls.push({ itemId, data });
        if (failures.remaining > 0) {
          failures.remaining -= 1;
          throw new Error('the store failed on purpose');
        }
        await rawStores.items.setData(itemId, data);
      },
    };
    const stores: IStores = {
      players: rawStores.players,
      items,
      open: () => rawStores.open(),
      close: () => rawStores.close(),
    };
    const transport = new MemoryTransport();
    const engine = new GameEngine({
      name: 'Item Values Test World',
      gamePath: join(worldDir, 'game'),
      logger: silentLogger,
      stores,
      transports: [transport],
      valueFlushMs: options.valueFlushMs ?? FLUSH,
    });
    await engine.loadWorld();
    if (options.start !== false) {
      await engine.start();
    }
    const clients: IMemoryClient[] = [];

    return {
      engine,
      rawStores,
      setDataCalls,
      failures,
      async join(username, roomId) {
        const client = transport.connect();
        clients.push(client);
        const welcome = await joinAndWelcome(client, username);
        if (roomId !== undefined) {
          engine.movePlayerTo(welcome.playerId, roomId);
        }
        return { playerId: welcome.playerId, client };
      },
      async tick(ms) {
        clock.advance(ms);
        await turn();
      },
      async teardown() {
        for (const client of clients) {
          client.close();
        }
        await engine.stop();
      },
    };
  }

  async function withHarness(
    options: Parameters<typeof buildHarness>[0],
    run: (harness: IHarness) => Promise<void>,
  ): Promise<void> {
    const harness = await buildHarness(options);
    try {
      await run(harness);
    } finally {
      await harness.teardown();
    }
  }

  function makeLamp(engine: GameEngine, place: ItemPlace): IItemPublic {
    return createdItem(engine.createItem('lamp', place));
  }

  function isDeepFrozen(value: unknown): boolean {
    if (typeof value !== 'object' || value === null) {
      return true;
    }
    return Object.isFrozen(value) && Object.values(value).every(isDeepFrozen);
  }

  describe('set and get', () => {
    it('sets and reads a value on a room instance', async () => {
      await withHarness({}, async ({ engine }) => {
        const lamp = makeLamp(engine, LAMP_AT_START);

        expect(engine.getItemValue(LAMP_AT_START, lamp.id, 'charges')).toBeUndefined();
        expect(engine.setItemValue(LAMP_AT_START, lamp.id, 'charges', 3)).toEqual({ status: 'set' });

        expect(engine.getItemValue(LAMP_AT_START, lamp.id, 'charges')).toBe(3);
      });
    });

    it('sets and reads a value on a carried instance', async () => {
      await withHarness({}, async (harness) => {
        const { playerId } = await harness.join('Carrier');
        const place: ItemPlace = { kind: 'player', id: playerId };
        const lamp = makeLamp(harness.engine, place);

        expect(harness.engine.setItemValue(place, lamp.id, 'oil', { level: [1, 2] })).toEqual({
          status: 'set',
        });

        expect(harness.engine.getItemValue(place, lamp.id, 'oil')).toEqual({ level: [1, 2] });
      });
    });

    it('keeps the values of two instances apart, and a later set of a key replaces the earlier one', async () => {
      await withHarness({}, async ({ engine }) => {
        const first = makeLamp(engine, LAMP_AT_START);
        const second = makeLamp(engine, LAMP_AT_START);

        engine.setItemValue(LAMP_AT_START, first.id, 'k', 'one');
        engine.setItemValue(LAMP_AT_START, second.id, 'k', 'two');
        engine.setItemValue(LAMP_AT_START, first.id, 'k', 'uno');

        expect(engine.getItemValue(LAMP_AT_START, first.id, 'k')).toBe('uno');
        expect(engine.getItemValue(LAMP_AT_START, second.id, 'k')).toBe('two');
      });
    });

    it('hands out a frozen value, deeply', async () => {
      await withHarness({}, async ({ engine }) => {
        const lamp = makeLamp(engine, LAMP_AT_START);
        const source = { list: [1, { inner: true }] };

        engine.setItemValue(LAMP_AT_START, lamp.id, 'k', source);
        const read = engine.getItemValue(LAMP_AT_START, lamp.id, 'k');

        expect(isDeepFrozen(read)).toBe(true);
        // A later change to what was passed in does not reach what is held.
        source.list.push(2);
        expect(engine.getItemValue(LAMP_AT_START, lamp.id, 'k')).toEqual({ list: [1, { inner: true }] });
      });
    });
  });

  describe('failures', () => {
    it('answers no-target, and reads undefined, for an unknown room, an unknown player and an offline player', async () => {
      await withHarness({}, async (harness) => {
        const leaver = await harness.join('ValueLeaver');
        const lamp = makeLamp(harness.engine, { kind: 'player', id: leaver.playerId });
        leaver.client.close();
        await turn();
        const places: ItemPlace[] = [
          { kind: 'room', id: 'no-such-room' },
          { kind: 'player', id: 'no-such-player' },
          { kind: 'player', id: leaver.playerId },
        ];

        for (const place of places) {
          expect(harness.engine.setItemValue(place, lamp.id, 'k', 1)).toEqual({ status: 'no-target' });
          expect(harness.engine.getItemValue(place, lamp.id, 'k')).toBeUndefined();
        }
      });
    });

    it('answers no-target for an id that is not at that place, including one held elsewhere and one that is not a string', async () => {
      await withHarness({}, async (harness) => {
        const owner = await harness.join('ElsewhereOwner');
        const inRoom = makeLamp(harness.engine, { kind: 'room', id: 'other-room' });
        const inPack = makeLamp(harness.engine, { kind: 'player', id: owner.playerId });
        const notAString = 5 as unknown as string;
        harness.engine.setItemValue({ kind: 'room', id: 'other-room' }, inRoom.id, 'k', 'safe');

        expect(harness.engine.setItemValue(LAMP_AT_START, 'no-such-id', 'k', 1)).toEqual({ status: 'no-target' });
        expect(harness.engine.setItemValue(LAMP_AT_START, inRoom.id, 'k', 1)).toEqual({ status: 'no-target' });
        expect(harness.engine.setItemValue({ kind: 'room', id: 'other-room' }, inPack.id, 'k', 1)).toEqual({ status: 'no-target' });
        expect(harness.engine.setItemValue({ kind: 'player', id: owner.playerId }, inRoom.id, 'k', 1)).toEqual({ status: 'no-target' });
        expect(harness.engine.setItemValue(LAMP_AT_START, notAString, 'k', 1)).toEqual({ status: 'no-target' });
        expect(harness.engine.getItemValue(LAMP_AT_START, inRoom.id, 'k')).toBeUndefined();
        expect(harness.engine.getItemValue({ kind: 'room', id: 'other-room' }, inRoom.id, 'k')).toBe('safe');
      });
    });

    it('answers no-target for a malformed place without throwing', async () => {
      await withHarness({}, async ({ engine }) => {
        const lamp = makeLamp(engine, LAMP_AT_START);
        const malformed: unknown[] = [null, undefined, 'start-room', {}, { kind: 'floor', id: 'start-room' }, { kind: 'room', id: 7 }];

        for (const place of malformed) {
          expect(engine.setItemValue(place as ItemPlace, lamp.id, 'k', 1)).toEqual({ status: 'no-target' });
          expect(engine.getItemValue(place as ItemPlace, lamp.id, 'k')).toBeUndefined();
        }
      });
    });

    it('answers no-target and undefined on an engine that is not started, for a loaded room as well', async () => {
      const harness = await buildHarness({ start: false });
      try {
        expect(harness.engine.setItemValue(LAMP_AT_START, 'x', 'k', 1)).toEqual({ status: 'no-target' });
        expect(harness.engine.getItemValue(LAMP_AT_START, 'x', 'k')).toBeUndefined();
      } finally {
        await harness.teardown();
      }
    });

    it('answers invalid-key for a blank key and stores nothing', async () => {
      await withHarness({}, async ({ engine }) => {
        const lamp = makeLamp(engine, LAMP_AT_START);

        for (const key of ['', '   ', '\t\n']) {
          expect(engine.setItemValue(LAMP_AT_START, lamp.id, key, 1)).toEqual({ status: 'invalid-key' });
        }
        expect(engine.setItemValue(LAMP_AT_START, lamp.id, 7 as unknown as string, 1)).toEqual({ status: 'invalid-key' });
        expect(engine.getItemValue(LAMP_AT_START, lamp.id, '')).toBeUndefined();
      });
    });

    it('answers invalid-value for a function, a symbol, a bigint, undefined, NaN and a cyclic object, and keeps the old value', async () => {
      await withHarness({}, async ({ engine }) => {
        const lamp = makeLamp(engine, LAMP_AT_START);
        engine.setItemValue(LAMP_AT_START, lamp.id, 'k', 'kept');
        const cyclic: Record<string, unknown> = {};
        cyclic['self'] = cyclic;
        const refused: unknown[] = [() => 1, Symbol('s'), 10n, undefined, Number.NaN, Infinity, cyclic, { nested: () => 1 }];

        for (const value of refused) {
          expect(engine.setItemValue(LAMP_AT_START, lamp.id, 'k', value as JsonValue)).toEqual({ status: 'invalid-value' });
        }
        expect(engine.getItemValue(LAMP_AT_START, lamp.id, 'k')).toBe('kept');
      });
    });

    it('answers invalid-value above 64 KiB and accepts a value just under it', async () => {
      await withHarness({}, async ({ engine }) => {
        const lamp = makeLamp(engine, LAMP_AT_START);

        expect(engine.setItemValue(LAMP_AT_START, lamp.id, 'big', 'x'.repeat(64 * 1024))).toEqual({ status: 'invalid-value' });
        expect(engine.setItemValue(LAMP_AT_START, lamp.id, 'big', { text: 'x'.repeat(70_000) })).toEqual({ status: 'invalid-value' });
        expect(engine.getItemValue(LAMP_AT_START, lamp.id, 'big')).toBeUndefined();
        expect(engine.setItemValue(LAMP_AT_START, lamp.id, 'big', 'x'.repeat(60 * 1024))).toEqual({ status: 'set' });
      });
    });
  });

  describe('what never leaves the server', () => {
    it('puts no key or value in any message a client received, nor in the public shapes', async () => {
      await withHarness({}, async (harness) => {
        const watcher = await harness.join('ValueWatcher');
        const place: ItemPlace = { kind: 'player', id: watcher.playerId };
        const carried = makeLamp(harness.engine, place);
        const onFloor = makeLamp(harness.engine, LAMP_AT_START);
        const KEY = 'secret-key-9f3a';
        const VALUE = 'secret-value-7c1b';

        harness.engine.setItemValue(place, carried.id, KEY, VALUE);
        harness.engine.setItemValue(LAMP_AT_START, onFloor.id, KEY, { [VALUE]: [VALUE] });
        // Everything that makes the server speak about these two instances.
        makeLamp(harness.engine, LAMP_AT_START);
        makeLamp(harness.engine, place);
        await harness.tick(FLUSH);
        harness.engine.dropItem(watcher.playerId, 'lamp');
        harness.engine.takeItem(watcher.playerId, 'lamp');

        const wire = JSON.stringify(watcher.client.received);
        expect(wire).not.toContain(KEY);
        expect(wire).not.toContain(VALUE);
        expect(wire).toContain('lamp');
        const shapes = JSON.stringify([
          harness.engine.getRoom('start-room'),
          harness.engine.getInventory(watcher.playerId),
          harness.engine.getPlayer(watcher.playerId),
        ]);
        expect(shapes).not.toContain(KEY);
        expect(shapes).not.toContain(VALUE);
      });
    });
  });

  describe('travelling with the instance', () => {
    it('keeps its values through takeItem and dropItem', async () => {
      await withHarness({}, async (harness) => {
        const { playerId } = await harness.join('Mover', 'other-room');
        const floor: ItemPlace = { kind: 'room', id: 'other-room' };
        const pack: ItemPlace = { kind: 'player', id: playerId };
        const lamp = makeLamp(harness.engine, floor);
        harness.engine.setItemValue(floor, lamp.id, 'charges', 5);

        expect(harness.engine.takeItem(playerId, 'lamp').status).toBe('taken');
        expect(harness.engine.getItemValue(pack, lamp.id, 'charges')).toBe(5);
        expect(harness.engine.getItemValue(floor, lamp.id, 'charges')).toBeUndefined();

        harness.engine.setItemValue(pack, lamp.id, 'charges', 4);
        expect(harness.engine.dropItem(playerId, 'lamp').status).toBe('dropped');
        expect(harness.engine.getItemValue(floor, lamp.id, 'charges')).toBe(4);
        expect(harness.engine.getItemValue(pack, lamp.id, 'charges')).toBeUndefined();
      });
    });

    it('keeps the values of a carried instance through the carrier leaving and coming back', async () => {
      await withHarness({}, async (harness) => {
        const first = await harness.join('Returner');
        const pack: ItemPlace = { kind: 'player', id: first.playerId };
        const lamp = makeLamp(harness.engine, pack);
        harness.engine.setItemValue(pack, lamp.id, 'k', 'v');
        first.client.close();
        await turn();
        expect(harness.engine.getItemValue(pack, lamp.id, 'k')).toBeUndefined();

        const again = await harness.join('Returner');

        expect(again.playerId).toBe(first.playerId);
        expect(harness.engine.getItemValue(pack, lamp.id, 'k')).toBe('v');
      });
    });

    it('stores a taken instance with its values, and the moved holder, after the flush', async () => {
      await withHarness({}, async (harness) => {
        const { playerId } = await harness.join('StoredMover', 'other-room');
        const floor: ItemPlace = { kind: 'room', id: 'other-room' };
        const lamp = makeLamp(harness.engine, floor);
        harness.engine.setItemValue(floor, lamp.id, 'k', [1]);
        harness.engine.takeItem(playerId, 'lamp');

        await harness.tick(FLUSH);

        const row = (await harness.rawStores.items.listAll()).find((candidate) => candidate.id === lamp.id);
        expect(row?.data).toEqual({ k: [1] });
        expect(row?.holder).toEqual({ kind: 'player', id: playerId });
      });
    });
  });

  describe('writing', () => {
    it('writes nothing before the interval, then the whole bag once it elapses', async () => {
      await withHarness({}, async (harness) => {
        const lamp = makeLamp(harness.engine, LAMP_AT_START);
        harness.engine.setItemValue(LAMP_AT_START, lamp.id, 'a', 1);
        harness.engine.setItemValue(LAMP_AT_START, lamp.id, 'b', 2);

        await harness.tick(FLUSH - 1);
        expect(harness.setDataCalls).toEqual([]);
        await harness.tick(1);

        expect(harness.setDataCalls).toEqual([{ itemId: lamp.id, data: { a: 1, b: 2 } }]);
      });
    });

    it('turns many sets of one instance between flushes into one setData carrying the last state', async () => {
      await withHarness({ valueFlushMs: 100 }, async (harness) => {
        const lamp = makeLamp(harness.engine, LAMP_AT_START);
        for (let count = 0; count < 100; count += 1) {
          harness.engine.setItemValue(LAMP_AT_START, lamp.id, 'counter', count);
          harness.engine.setItemValue(LAMP_AT_START, lamp.id, `key-${count % 3}`, count);
        }

        await harness.tick(100);

        expect(harness.setDataCalls).toEqual([
          { itemId: lamp.id, data: { counter: 99, 'key-0': 99, 'key-1': 97, 'key-2': 98 } },
        ]);

        // Nothing changed since, so the next interval writes nothing.
        await harness.tick(100);
        expect(harness.setDataCalls).toHaveLength(1);

        harness.engine.setItemValue(LAMP_AT_START, lamp.id, 'counter', 100);
        await harness.tick(100);
        expect(harness.setDataCalls).toHaveLength(2);
      });
    });

    it('writes once per changed instance, and not at all for an instance nothing was set on', async () => {
      await withHarness({}, async (harness) => {
        const touched = makeLamp(harness.engine, LAMP_AT_START);
        const other = makeLamp(harness.engine, LAMP_AT_START);
        makeLamp(harness.engine, LAMP_AT_START);
        harness.engine.setItemValue(LAMP_AT_START, touched.id, 'k', 1);
        harness.engine.setItemValue(LAMP_AT_START, other.id, 'k', 2);

        await harness.tick(FLUSH);

        expect(harness.setDataCalls.map((call) => call.itemId).sort()).toEqual([touched.id, other.id].sort());
      });
    });

    it('retries a failed setData on the next flush, with nothing set again', async () => {
      await withHarness({}, async (harness) => {
        const lamp = makeLamp(harness.engine, LAMP_AT_START);
        harness.engine.setItemValue(LAMP_AT_START, lamp.id, 'k', 'v');
        harness.failures.remaining = 1;

        await harness.tick(FLUSH);
        expect(harness.setDataCalls).toHaveLength(1);
        let row = (await harness.rawStores.items.listAll()).find((candidate) => candidate.id === lamp.id);
        expect(row?.data).toEqual({});

        await harness.tick(FLUSH);

        expect(harness.setDataCalls).toHaveLength(2);
        row = (await harness.rawStores.items.listAll()).find((candidate) => candidate.id === lamp.id);
        expect(row?.data).toEqual({ k: 'v' });
        // And the mark is cleared again: no third write.
        await harness.tick(FLUSH);
        expect(harness.setDataCalls).toHaveLength(2);
      });
    });

    it('leaves no row and no setData behind for a set followed by a destroy in one turn', async () => {
      await withHarness({}, async (harness) => {
        const lamp = makeLamp(harness.engine, LAMP_AT_START);
        harness.engine.setItemValue(LAMP_AT_START, lamp.id, 'k', 'v');
        expect(harness.engine.destroyItem(LAMP_AT_START, lamp.id).status).toBe('destroyed');
        harness.engine.setItemValue(LAMP_AT_START, lamp.id, 'k', 'again');

        await harness.tick(FLUSH);
        await harness.tick(FLUSH);

        expect(harness.setDataCalls).toEqual([]);
        const rows = await harness.rawStores.items.listAll();
        expect(rows.some((row) => row.id === lamp.id)).toBe(false);
        expect(harness.engine.getItemValue(LAMP_AT_START, lamp.id, 'k')).toBeUndefined();
      });
    });

    it('does not resurrect a destroyed instance whose write failed before the destroy', async () => {
      await withHarness({}, async (harness) => {
        const lamp = makeLamp(harness.engine, LAMP_AT_START);
        harness.engine.setItemValue(LAMP_AT_START, lamp.id, 'k', 'v');
        harness.failures.remaining = 1;
        await harness.tick(FLUSH);
        expect(harness.setDataCalls).toHaveLength(1);

        harness.engine.destroyItem(LAMP_AT_START, lamp.id);
        await harness.tick(FLUSH);
        await harness.tick(FLUSH);

        expect(harness.setDataCalls).toHaveLength(1);
        const rows = await harness.rawStores.items.listAll();
        expect(rows.some((row) => row.id === lamp.id)).toBe(false);
      });
    });
  });

  describe('across a restart', () => {
    it('writes a set value at stop() even when the interval is far away, and the next engine reads it back', async () => {
      await withTempDir(async (dir) => {
        const dbPath = join(dir, 'world.db');
        const open = () => makeSqliteStores({ dbPath, logger: silentLogger });
        const floor: ItemPlace = { kind: 'room', id: 'other-room' };

        const first = await buildHarness({ valueFlushMs: 3_600_000, rawStores: open() });
        const owner = await first.join('RestartOwner');
        const pack: ItemPlace = { kind: 'player', id: owner.playerId };
        const onFloor = makeLamp(first.engine, floor);
        const carried = makeLamp(first.engine, pack);
        first.engine.setItemValue(floor, onFloor.id, 'where', { room: 'other', n: [1, 2, 3] });
        first.engine.setItemValue(pack, carried.id, 'where', 'pack');
        first.engine.setItemValue(pack, carried.id, 'gone', 'dropped from the bag later');
        first.engine.setItemValue(pack, carried.id, 'weird\u0000 "key"', 'O\'Brien 100% café 名前');
        expect(first.setDataCalls).toEqual([]);
        await first.teardown();

        const second = await buildHarness({ rawStores: open() });
        try {
          const back = await second.join('RestartOwner');
          expect(back.playerId).toBe(owner.playerId);
          expect(second.engine.getItemValue(floor, onFloor.id, 'where')).toEqual({ room: 'other', n: [1, 2, 3] });
          expect(second.engine.getItemValue(pack, carried.id, 'where')).toBe('pack');
          expect(second.engine.getItemValue(pack, carried.id, 'weird\u0000 "key"')).toBe('O\'Brien 100% café 名前');
          expect(second.engine.getItemValue(pack, carried.id, 'never-set')).toBeUndefined();
        } finally {
          await second.teardown();
        }
      });
    });

    it('does not restore a value on an instance that was destroyed before the stop', async () => {
      await withTempDir(async (dir) => {
        const dbPath = join(dir, 'world.db');
        const first = await buildHarness({
          valueFlushMs: 3_600_000,
          rawStores: makeSqliteStores({ dbPath, logger: silentLogger }),
        });
        const lamp = makeLamp(first.engine, LAMP_AT_START);
        first.engine.setItemValue(LAMP_AT_START, lamp.id, 'k', 'v');
        first.engine.destroyItem(LAMP_AT_START, lamp.id);
        await first.teardown();

        expect(first.setDataCalls).toEqual([]);
        const rows = await readAllRows(dir);
        expect(rows.some((row) => row.id === lamp.id)).toBe(false);
      });
    });

    it('loads an instance whose stored values include one the engine refuses, keeping the rest', async () => {
      await withTempDir(async (dir) => {
        const dbPath = join(dir, 'world.db');
        const seedStores = makeSqliteStores({ dbPath, logger: silentLogger });
        const huge = 'x'.repeat(70_000);
        await seedStores.items.insert({
          id: 'hand-written',
          prototypeId: 'lamp',
          holder: { kind: 'room', id: 'other-room' },
          data: { good: 1, huge },
        });
        await seedStores.close();

        const harness = await buildHarness({ rawStores: makeSqliteStores({ dbPath, logger: silentLogger }) });
        try {
          const floor: ItemPlace = { kind: 'room', id: 'other-room' };
          expect(harness.engine.getItemValue(floor, 'hand-written', 'good')).toBe(1);
          expect(harness.engine.getItemValue(floor, 'hand-written', 'huge')).toBeUndefined();
        } finally {
          await harness.teardown();
        }
      });
    });
  });
});

describe('the item data migration', () => {
  it('opens a database at the previous schema with an item row, and reads that row back with an empty data bag', async () => {
    await withTempDir(async (dir) => {
      const dbPath = join(dir, 'previous.db');
      const previous = MIGRATIONS.length - 1;
      // Built with node:sqlite directly: what is under test is a file written
      // by the build before this one, which the store under test cannot make.
      const raw = new DatabaseSync(dbPath);
      for (const statement of MIGRATIONS.slice(0, previous)) {
        raw.exec(statement);
      }
      raw.exec(`PRAGMA user_version = ${previous}`);
      raw
        .prepare('INSERT INTO item_instances (id, proto_id, holder_kind, holder_id) VALUES (?, ?, ?, ?)')
        .run('old-row', 'sword', 'room', 'start');
      raw.close();

      const stores = makeSqliteStores({ dbPath, logger: silentLogger });
      try {
        await expect(stores.items.listAll()).resolves.toEqual([
          { id: 'old-row', prototypeId: 'sword', holder: { kind: 'room', id: 'start' }, data: {} },
        ]);
        await stores.items.setData('old-row', { migrated: true });
        const rows = await stores.items.listAll();
        expect(rows[0]?.data).toEqual({ migrated: true });
      } finally {
        await stores.close();
      }
    });
  });
});
