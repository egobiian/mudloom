import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { IItemDef, IItemPublic, IRoomState, WelcomePayload } from '@mudloom/shared';

// Not exported from @mudloom/server's public entry point on purpose, the same
// reasoning every other suite in this repository gives for its own imports:
// straight from source by relative .ts path, so this file never depends on
// packages/server having been built.
import { Item } from '../packages/server/src/entities/Item.ts';
import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type { ServerMessage } from '../packages/server/src/net/transport.ts';
import type { IStoredItem } from '../packages/server/src/persistence/stores.ts';
// Every engine in this file gets its own in-memory database except the two
// restart tests below, which need a file to survive the second GameEngine
// they build — the one exception the isolation rule itself names. Nothing
// here ever reaches the project's own data/.
import { makeSqliteStores } from '../packages/storage-sqlite/src/index.ts';

// The one transport this file drives, the same reasoning
// tests/memory-transport-session.test.ts gives for its own import: connect()
// is a plain function call and send() is a synchronous array push, so a
// failure here is a bug in the engine or the world, never in a wire.
import { MemoryTransport } from '../packages/transport-memory/src/index.ts';
import type { IMemoryClient } from '../packages/transport-memory/src/index.ts';

// Injected so the suite never prints the engine's own output, the same
// reasoning every other suite gives for its own copy.
const silentLogger: ILogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

describe('Item', () => {
  it("toPublic() does not leak spawn, and sends no portable key for an item that can be taken — a client learns where a prototype spawns from nothing the engine ever sends it", () => {
    const proto: IItemDef = {
      id: 'sword',
      name: 'Sword',
      description: 'A plain blade.',
      spawn: ['dark-cave'],
      portable: true,
    };
    const stored: IStoredItem = {
      id: 'instance-1',
      prototypeId: 'sword',
      holder: { kind: 'room', id: 'dark-cave' },
      data: {},
    };

    const item = new Item(stored, proto);
    const projected = item.toPublic();

    expect(projected).toEqual({
      id: 'instance-1',
      name: 'Sword',
      protoId: 'sword',
      description: 'A plain blade.',
    });
    expect('spawn' in projected).toBe(false);
    expect('portable' in projected).toBe(false);
  });

  it('toPublic() carries portable: false for an item fixed in place, so a client can leave the take off it', () => {
    const proto: IItemDef = { id: 'anvil', name: 'Anvil', portable: false };
    const stored: IStoredItem = {
      id: 'instance-2',
      prototypeId: 'anvil',
      holder: { kind: 'room', id: 'forge' },
      data: {},
    };

    expect(new Item(stored, proto).toPublic()).toEqual({
      id: 'instance-2',
      name: 'Anvil',
      protoId: 'anvil',
      portable: false,
    });
  });

  it('toPublic() carries the verb a definition declares, so a client can draw the button that sends it', () => {
    const proto: IItemDef = { id: 'lamp', name: 'Lamp', verb: 'use' };
    const stored: IStoredItem = {
      id: 'instance-3',
      prototypeId: 'lamp',
      holder: { kind: 'room', id: 'cellar' },
      data: {},
    };

    expect(new Item(stored, proto).toPublic()).toEqual({
      id: 'instance-3',
      name: 'Lamp',
      protoId: 'lamp',
      verb: 'use',
    });
  });

  it('toPublic() sends no verb key at all for an item whose definition declares none', () => {
    const proto: IItemDef = { id: 'stone', name: 'Stone' };
    const stored: IStoredItem = {
      id: 'instance-4',
      prototypeId: 'stone',
      holder: { kind: 'room', id: 'cellar' },
      data: {},
    };

    const projected = new Item(stored, proto).toPublic();

    expect(projected).toEqual({ id: 'instance-4', name: 'Stone', protoId: 'stone' });
    // toEqual treats a key set to undefined as absent, so the absence is
    // asserted on its own: an item that offers nothing sends no key.
    expect('verb' in projected).toBe(false);
  });
});

// Every world built here lives under the OS temp directory and is removed
// once the test that built it is done — never under the project's own
// game/rooms/ or game/items/, the same reasoning tests/world-manager.test.ts
// and tests/npcs.test.ts give for their own throwaway worlds.
async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'mudloom-items-'));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

interface WorldSpec {
  rooms: Record<string, Record<string, unknown>>;
  items?: Record<string, Record<string, unknown>>;
}

// rooms/ and commands/ (required, the latter possibly empty — CommandLoader
// only fails on a missing directory, and no test in this file types a
// command; every one drives takeItem/dropItem/loadWorld directly, the same
// way tests/npcs.test.ts calls interactWith() rather than a verb). items/ is
// written only for a spec that declares one, so the "prototype removed from
// the world" case can point a second boot at a world with no items/ at all.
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

function roomUpdateDataOf(message: ServerMessage | undefined): IRoomState {
  if (message === undefined || message.type !== 'room:update') {
    throw new Error(
      `Expected 'room:update', got ${message === undefined ? 'nothing' : `'${message.type}'`}.`,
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

// The same await-a-macrotask idiom tests/npcs.test.ts's own joinPlayer uses:
// a join reads the store, so its welcome lands on a later turn, and every
// promise it awaits is already resolved by the time a setImmediate callback
// runs, the store under these engines being synchronous.
async function joinAndWelcome(client: IMemoryClient, username: string): Promise<WelcomePayload> {
  client.send({ type: 'player:join', username });
  await new Promise<void>((settle) => {
    setImmediate(settle);
  });
  return welcomeDataOf(client.received[0]);
}

describe('seeding item instances at load', () => {
  it('creates one instance for a prototype with none, and does not duplicate it on a second boot against the same file', async () => {
    await withTempDir(async (dir) => {
      const dbPath = join(dir, 'world.db');
      const gamePath = join(dir, 'game');
      await writeWorld(gamePath, {
        rooms: { start: { id: 'start-room', name: 'Start Room', start: true, exits: {} } },
        items: { sword: { id: 'sword', name: 'Sword', spawn: ['start-room'] } },
      });

      // loadWorld() alone is enough: seeding happens there, before start()
      // opens anything to connect to, and the stores this closure builds are
      // read directly rather than through the engine, which never exposes
      // them.
      async function bootAndListItems(): Promise<readonly IStoredItem[]> {
        const stores = makeSqliteStores({ dbPath, logger: silentLogger });
        const engine = new GameEngine({
          name: 'Seeding Test World',
          gamePath,
          logger: silentLogger,
          stores,
          transports: [],
        });
        try {
          await engine.loadWorld();
          return await stores.items.listAll();
        } finally {
          await engine.stop();
        }
      }

      const first = await bootAndListItems();
      expect(first).toHaveLength(1);
      expect(first[0]?.prototypeId).toBe('sword');
      expect(first[0]?.holder).toEqual({ kind: 'room', id: 'start-room' });

      const second = await bootAndListItems();
      expect(second).toHaveLength(1);
      // The same row, not a second sword: an instance already exists for
      // this prototype, so loadItemInstances' own seeding pass — which reads
      // only prototypes that have none — skips it.
      expect(second[0]?.id).toBe(first[0]?.id);
    });
  });
});

describe('reconciliation: a prototype the world no longer declares', () => {
  it('deletes the stored instances of a prototype removed from the world at the next load', async () => {
    await withTempDir(async (dir) => {
      const dbPath = join(dir, 'world.db');

      const gamePathWithItem = join(dir, 'game-with-item');
      await writeWorld(gamePathWithItem, {
        rooms: { start: { id: 'start-room', name: 'Start Room', start: true, exits: {} } },
        items: {
          'ghost-sword': { id: 'ghost-sword', name: 'Ghost Sword', spawn: ['start-room'] },
        },
      });

      async function bootAndListItems(gamePath: string): Promise<readonly IStoredItem[]> {
        const stores = makeSqliteStores({ dbPath, logger: silentLogger });
        const engine = new GameEngine({
          name: 'Item Reconciliation Test World',
          gamePath,
          logger: silentLogger,
          stores,
          transports: [],
        });
        try {
          await engine.loadWorld();
          return await stores.items.listAll();
        } finally {
          await engine.stop();
        }
      }

      const seeded = await bootAndListItems(gamePathWithItem);
      expect(seeded).toHaveLength(1);
      expect(seeded[0]?.prototypeId).toBe('ghost-sword');

      // The world a second boot reads has no items/ directory at all — the
      // prototype this instance was made from is simply gone, the same edit
      // a creator makes by deleting the file.
      const gamePathWithoutItem = join(dir, 'game-without-item');
      await writeWorld(gamePathWithoutItem, {
        rooms: { start: { id: 'start-room', name: 'Start Room', start: true, exits: {} } },
      });

      const survivors = await bootAndListItems(gamePathWithoutItem);
      expect(survivors).toEqual([]);
    });
  });
});

describe('an item verb that is not one word', () => {
  // Each case is a world whose only fault is the verb, so the load can only be
  // failing on it; the message is matched on the item id and the field, which
  // is what a creator needs to find the line.
  it.each([
    ['empty', ''],
    ['containing a space', 'drink up'],
  ])('fails the load when the verb is %s', async (_label, verb) => {
    await withTempDir(async (dir) => {
      const gamePath = join(dir, 'game');
      await writeWorld(gamePath, {
        rooms: { start: { id: 'start-room', name: 'Start Room', start: true, exits: {} } },
        items: { flask: { id: 'flask', name: 'Flask', verb, spawn: ['start-room'] } },
      });

      const engine = new GameEngine({
        name: 'Bad Verb Test World',
        gamePath,
        logger: silentLogger,
        stores: makeSqliteStores({ dbPath: ':memory:', logger: silentLogger }),
        transports: [],
      });
      try {
        await expect(engine.loadWorld()).rejects.toThrow(
          `item 'flask' has verb set to ${JSON.stringify(verb)}, not a single word`,
        );
      } finally {
        await engine.stop();
      }
    });
  });
});

describe('taking and dropping items', () => {
  // One engine, in memory, for the whole block: none of these cases needs a
  // restart, so the default isolation applies. Every test below reaches for
  // its own dedicated item — trinket, boulder, coin, pebble — so the shared
  // room's state never has to be reset between tests, and none of them
  // depends on another having run first or last.
  let engine: GameEngine;
  let transport: MemoryTransport;
  let dir: string;
  const clients: IMemoryClient[] = [];

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mudloom-items-room-'));
    await writeWorld(dir, {
      rooms: { start: { id: 'start-room', name: 'Start Room', start: true, exits: {} } },
      items: {
        trinket: { id: 'trinket', name: 'Trinket', spawn: ['start-room'] },
        boulder: { id: 'boulder', name: 'Boulder', portable: false, spawn: ['start-room'] },
        // Two instances of one prototype: spawn lists the same room twice,
        // and loadItemInstances' own seeding loop creates one instance per
        // entry, so this is two distinct Coins standing on one floor.
        coin: { id: 'coin', name: 'Coin', spawn: ['start-room', 'start-room'] },
        pebble: { id: 'pebble', name: 'Pebble', spawn: ['start-room'] },
        feather: { id: 'feather', name: 'Feather', spawn: ['start-room'] },
        lantern: { id: 'lantern', name: 'Lantern', verb: 'use', spawn: ['start-room'] },
      },
    });

    transport = new MemoryTransport();
    engine = new GameEngine({
      name: 'Items Test World',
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

  async function joinPlayer(username: string): Promise<{ playerId: string; client: IMemoryClient }> {
    const client = transport.connect();
    clients.push(client);
    const welcome = await joinAndWelcome(client, username);
    return { playerId: welcome.playerId, client };
  }

  it('take moves the instance to the player and emits room:update then inventory:update; drop reverses both the move and the order', async () => {
    const { playerId, client } = await joinPlayer('Taker');

    const taken = engine.takeItem(playerId, 'Trinket');
    if (taken.status !== 'taken') {
      throw new Error(`Expected 'taken', got '${taken.status}'.`);
    }
    expect(taken.item).toEqual({ id: taken.item.id, name: 'Trinket', protoId: 'trinket' });

    // Welcome, its inventory:update, the player:stats and the group:update behind
    // it sit at 0 to 3 (memory-transport-session.test.ts's own indexing); take.ts's own comment in
    // GameEngine.ts says why the floor goes out before the pack: the room
    // changes for everyone in it first, then the taker alone is told what
    // they now carry.
    const afterTakeRoom = roomUpdateDataOf(client.received[4]);
    expect(afterTakeRoom.items.some((item) => item.name === 'Trinket')).toBe(false);
    expect(inventoryDataOf(client.received[5])).toEqual([taken.item]);

    const dropped = engine.dropItem(playerId, 'Trinket');
    if (dropped.status !== 'dropped') {
      throw new Error(`Expected 'dropped', got '${dropped.status}'.`);
    }

    // The mirror image: what the dropper carries is told first, then the
    // floor everyone else sees.
    expect(inventoryDataOf(client.received[6])).toEqual([]);
    const afterDropRoom = roomUpdateDataOf(client.received[7]);
    expect(afterDropRoom.items.some((item) => item.name === 'Trinket')).toBe(true);
  });

  it('a portable: false item answers not-portable and is left exactly where it was', async () => {
    const { playerId } = await joinPlayer('Mover');

    const result = engine.takeItem(playerId, 'Boulder');

    if (result.status !== 'not-portable') {
      throw new Error(`Expected 'not-portable', got '${result.status}'.`);
    }
    expect(result.item.name).toBe('Boulder');

    // Nothing moved: still on the floor, and the player carries nothing for
    // having tried.
    const room = engine.getRoom('start-room');
    expect(room?.items.some((item) => item.name === 'Boulder')).toBe(true);
    expect(engine.getInventory(playerId)).toEqual([]);
  });

  it('room:update tells a client which floor items are fixed: portable: false on the boulder, no portable key at all on a feather', async () => {
    const { client: watcher } = await joinPlayer('Watcher');
    const { playerId: mover } = await joinPlayer('Juggler');

    // A take and a drop of the Feather, which no other case in this block
    // touches, so the last room:update the watcher receives has it back on
    // the floor beside the Boulder nothing can ever pick up.
    expect(engine.takeItem(mover, 'Feather').status).toBe('taken');
    expect(engine.dropItem(mover, 'Feather').status).toBe('dropped');

    const updates = watcher.received.filter((message) => message.type === 'room:update');
    const floor = roomUpdateDataOf(updates.at(-1)).items;

    const boulder = floor.find((item) => item.protoId === 'boulder');
    expect(boulder).toEqual({ id: boulder?.id, name: 'Boulder', protoId: 'boulder', portable: false });

    const feather = floor.find((item) => item.protoId === 'feather');
    if (feather === undefined) {
      throw new Error('Expected the Feather back on the floor after the drop.');
    }
    expect(feather).toEqual({ id: feather.id, name: 'Feather', protoId: 'feather' });
    // toEqual treats a key set to undefined as absent, so the absence is
    // asserted on its own: the ordinary case sends no key at all.
    expect('portable' in feather).toBe(false);
  });

  it('a declared verb crosses the wire: in the welcome, in inventory:update once carried, and in room:update once dropped', async () => {
    const { client: watcher } = await joinPlayer('Lamplighter');
    const { playerId: carrier, client } = await joinPlayer('Porter');

    // The Lantern, which no other case in this block touches. The room the
    // watcher's welcome carries already shows it on the floor, verb and all,
    // before anybody moves it.
    const onFloor = welcomeDataOf(watcher.received[0]).room.items.find(
      (item) => item.protoId === 'lantern',
    );
    expect(onFloor).toEqual({ id: onFloor?.id, name: 'Lantern', protoId: 'lantern', verb: 'use' });

    const taken = engine.takeItem(carrier, 'Lantern');
    if (taken.status !== 'taken') {
      throw new Error(`Expected 'taken', got '${taken.status}'.`);
    }

    const packs = client.received.filter((message) => message.type === 'inventory:update');
    expect(inventoryDataOf(packs.at(-1))).toEqual([
      { id: taken.item.id, name: 'Lantern', protoId: 'lantern', verb: 'use' },
    ]);

    // Dropped back, so the floor this block shares ends as it began, and the
    // room:update the drop sends everyone standing there carries the verb.
    expect(engine.dropItem(carrier, 'Lantern').status).toBe('dropped');
    const after = watcher.received.filter((message) => message.type === 'room:update');
    const back = roomUpdateDataOf(after.at(-1)).items.find((item) => item.protoId === 'lantern');
    expect(back).toEqual({ id: taken.item.id, name: 'Lantern', protoId: 'lantern', verb: 'use' });
  });

  it('two instances of one prototype: a take picks up exactly one, leaving the other on the floor', async () => {
    const before = engine.getRoom('start-room');
    expect(before?.items.filter((item) => item.name === 'Coin')).toHaveLength(2);

    const { playerId } = await joinPlayer('Collector');
    const result = engine.takeItem(playerId, 'Coin');
    if (result.status !== 'taken') {
      throw new Error(`Expected 'taken', got '${result.status}'.`);
    }

    const after = engine.getRoom('start-room');
    const remaining = after?.items.filter((item) => item.name === 'Coin') ?? [];
    expect(remaining).toHaveLength(1);
    // The one left behind is not the one that moved: two coins is two
    // distinct instances, not two references to the same one.
    expect(remaining[0]?.id).not.toBe(result.item.id);
    expect(engine.getInventory(playerId)).toEqual([result.item]);
  });

  it('not-found names what is actually present, and not-carried names what is actually held', async () => {
    const { playerId } = await joinPlayer('Seeker');

    const notFound = engine.takeItem(playerId, 'Nonexistent Trinket');
    if (notFound.status !== 'not-found') {
      throw new Error(`Expected 'not-found', got '${notFound.status}'.`);
    }
    // Not an exact list: this room also holds whatever the other cases in
    // this block left on it, and this test does not depend on their order.
    // What it owns is Pebble, which no other case in this block ever
    // touches, so its presence here is never in question.
    expect(notFound.present).toContain('Pebble');

    const taken = engine.takeItem(playerId, 'Pebble');
    if (taken.status !== 'taken') {
      throw new Error(`Expected 'taken', got '${taken.status}'.`);
    }

    const notCarried = engine.dropItem(playerId, 'Something Else Entirely');
    if (notCarried.status !== 'not-carried') {
      throw new Error(`Expected 'not-carried', got '${notCarried.status}'.`);
    }
    expect(notCarried.carried).toEqual(['Pebble']);
  });
});
