import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { IItemPublic, ItemPlace, WelcomePayload } from '@mudloom/shared';

// Straight from source by relative .ts path, the same reasoning
// tests/items.test.ts gives: this file never depends on a build.
import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type { ServerMessage } from '../packages/server/src/net/transport.ts';
import type { IStoredItem } from '../packages/server/src/persistence/stores.ts';
// In-memory by default; the restart and seeding tests use a file in a temp
// directory instead. Nothing here ever reaches the project's own data/.
import { makeSqliteStores } from '../storage/src/index.ts';
import { MemoryTransport } from '../transports/memory/index.ts';
import type { IMemoryClient } from '../transports/memory/index.ts';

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
