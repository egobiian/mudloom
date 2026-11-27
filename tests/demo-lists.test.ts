import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate } from 'node:timers';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { IEnemyDef, IItemDef, IRoomDef, ItemPlace } from '@mudloom/shared';

import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type { ServerMessage } from '../packages/server/src/net/transport.ts';
import { respawnPulsesOf } from '../game/behaviour/item-respawn.ts';
import { lootTableOf } from '../game/behaviour/loot.ts';
import { TICK_PULSES } from '../game/behaviour/rhythm.ts';
import world from '../game/world.ts';
import { makeSqliteStores } from '../packages/storage-sqlite/src/index.ts';
import { MemoryTransport } from '../packages/transport-memory/src/index.ts';
import type { IMemoryClient } from '../packages/transport-memory/src/index.ts';

// The demo world finds some of its own content through hand-kept lists of
// imports, because the engine gives world code no way to list rooms or reach a
// creature's definition. A definition file added to game/ and forgotten in one
// of those lists fails quietly at play time. This suite reads the directories
// themselves, so a file added later is covered with no edit here, and turns
// "forgot to add it to the list" into a failure that names the file and the list.

const silentLogger: ILogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

const gamePath = join(import.meta.dirname, '..', 'game');

// A pulse period the engine's own timer never reaches, so every pulse in this
// file is one the test hands to the world's hook itself.
const IDLE_PULSE_MS = 2_000_000_000;

// The prototype used as loot lying on a floor: the demo's droppable item, which
// the loot sweep stamps and clears. Checked to exist in game/items/ below.
const FLOOR_ITEM = 'healing-draught';

interface IFound<T> {
  readonly file: string;
  readonly def: T;
}

// Every file in a game/ directory, with its default export. Read from disk and
// imported, so the suite has no list of its own to forget.
async function discover<T extends { readonly id: string }>(directory: string): Promise<Array<IFound<T>>> {
  const files = readdirSync(join(gamePath, directory))
    .filter((name) => name.endsWith('.ts'))
    .sort();
  const found: Array<IFound<T>> = [];

  for (const name of files) {
    const loaded = (await import(/* @vite-ignore */ join(gamePath, directory, name))) as {
      default?: unknown;
    };
    const def = loaded.default;

    if (typeof def !== 'object' || def === null || typeof (def as { id?: unknown }).id !== 'string') {
      throw new Error(`game/${directory}/${name} has no default-exported definition with an id.`);
    }

    found.push({ file: `game/${directory}/${name}`, def: def as T });
  }

  return found;
}

const enemies = await discover<IEnemyDef>('enemies');
const rooms = await discover<IRoomDef>('rooms');
const items = await discover<IItemDef>('items');

function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

const engines: GameEngine[] = [];
const clients: IMemoryClient[] = [];

afterEach(async () => {
  // First, so a stubbed Date.now or a spied react is never left behind by a
  // failing test.
  vi.restoreAllMocks();

  for (const client of clients.splice(0)) {
    client.close();
  }
  for (const engine of engines.splice(0)) {
    await engine.stop();
  }
});

interface IRunning {
  readonly engine: GameEngine;
  join(username: string): Promise<IMemoryClient>;
}

async function start(): Promise<IRunning> {
  const transport = new MemoryTransport();
  const engine = new GameEngine({
    name: 'Demo Lists Test World',
    gamePath,
    logger: silentLogger,
    stores: makeSqliteStores({ dbPath: ':memory:', logger: silentLogger }),
    transports: [transport],
    pulseMs: IDLE_PULSE_MS,
  });
  engines.push(engine);
  await engine.loadWorld();
  await engine.start();

  return {
    engine,
    async join(username) {
      const client = transport.connect();
      clients.push(client);
      client.send({ type: 'player:join', username });
      await settle();
      return client;
    },
  };
}

function welcomeId(client: IMemoryClient): string {
  const welcome = client.received[0];
  if (welcome === undefined || welcome.type !== 'game:welcome') {
    throw new Error('Expected a game:welcome first.');
  }
  return welcome.data.playerId;
}

function say(client: IMemoryClient, input: string): void {
  client.send({ type: 'player:command', input });
}

function lines(client: IMemoryClient, mark = 0): string[] {
  return client.received.slice(mark).flatMap((message: ServerMessage) =>
    message.type === 'game:output' ? [message.data.content] : [],
  );
}

// A player standing in the given room, wherever the world put the start.
async function standIn(running: IRunning, username: string, roomId: string): Promise<IMemoryClient> {
  const client = await running.join(username);
  const moved = running.engine.movePlayerTo(welcomeId(client), roomId);
  expect(moved).toMatchObject({ status: 'moved' });
  return client;
}

describe('the directories the suite discovers', () => {
  it('hold definitions, so a layout change cannot turn every test below into an empty loop', () => {
    expect(enemies.length).toBeGreaterThan(0);
    expect(rooms.length).toBeGreaterThan(0);
    expect(items.length).toBeGreaterThan(0);
    expect(items.map(({ def }) => def.id)).toContain(FLOOR_ITEM);
  });
});

// A health that could not be drawn as a bar counts as none, which is the rule
// the combat list applies; only an enemy with a usable one is meant to be fought.
const fightable = enemies.filter(
  ({ def }) => def.health !== undefined && Number.isFinite(def.health) && def.health > 0,
);

describe('every enemy with a usable health can be fought', () => {
  it.each(fightable.map(({ file, def }) => [file, def] as const))(
    '%s answers attack with a fight',
    async (file, def) => {
      const running = await start();
      const roomId = def.room;
      expect(roomId, `${file} declares no room, so it cannot be placed to fight`).toBeDefined();
      const client = await standIn(running, 'Fighter', roomId ?? '');
      const mark = client.received.length;

      say(client, `attack ${def.name}`);

      const refusal = `The ${def.name} cannot be fought.`;
      expect(
        lines(client, mark),
        `${file} is missing from the \`enemies\` list in game/behaviour/combat.ts`,
      ).not.toContain(refusal);
    },
  );
});

describe('every room is swept for expired loot', () => {
  it.each(rooms.map(({ file, def }) => [file, def] as const))(
    '%s has its expired loot cleared on the tick',
    async (file, def) => {
      const now = Date.now();
      const running = await start();
      const place: ItemPlace = { kind: 'room', id: def.id };
      expect(running.engine.createItem(FLOOR_ITEM, place).status).toBe('created');
      const [dropped] = (running.engine.getRoom(def.id)?.items ?? []).filter(
        (item) => item.protoId === FLOOR_ITEM,
      );
      if (dropped === undefined) {
        throw new Error(`Expected a ${FLOOR_ITEM} on the floor of ${def.id}.`);
      }
      // Already past its expiry, as loot is once its lifetime has run.
      expect(running.engine.setItemValue(place, dropped.id, 'expiresAt', now - 1)).toEqual({
        status: 'set',
      });

      world.onPulse?.(TICK_PULSES, running.engine);

      const left = (running.engine.getRoom(def.id)?.items ?? []).filter(
        (item) => item.protoId === FLOOR_ITEM,
      );
      expect(
        left,
        `${file} is missing from the \`floors\` list in game/behaviour/loot.ts`,
      ).toEqual([]);
    },
  );
});

describe('every item an enemy can drop is in the drops list', () => {
  const entries = enemies.flatMap(({ file, def }) => {
    const table: unknown = (def as { loot?: unknown }).loot;
    if (!Array.isArray(table)) {
      return [];
    }
    return table.flatMap((entry: unknown): Array<readonly [string, IEnemyDef, string, number]> => {
      const { item, chance } = (entry ?? {}) as { item?: unknown; chance?: unknown };
      return typeof item === 'string' && typeof chance === 'number' && chance > 0 && chance <= 1
        ? [[file, def, item, chance]]
        : [];
    });
  });

  it('is exercised by at least one loot entry', () => {
    expect(entries.length).toBeGreaterThan(0);
  });

  it.each(entries.map((entry) => [`${entry[0]} drops ${entry[2]}`, ...entry] as const))(
    '%s',
    (_name, file, def, itemId, chance) => {
      const found = items.find(({ def: item }) => item.id === itemId);
      expect(found, `${file} names ${itemId} in its loot, and game/items/ has no such item`).toBeDefined();

      // An item that seeds itself with spawn is meant to be refused as a drop.
      if (found === undefined || found.def.spawn !== undefined) {
        return;
      }

      expect(
        lootTableOf(def),
        `${found.file} is missing from the \`drops\` list in game/behaviour/loot.ts (named in the loot of ${file})`,
      ).toContainEqual({ item: itemId, chance });
    },
  );
});

describe('every item that declares respawnPulses comes back', () => {
  const respawning = items.filter(({ def }) => respawnPulsesOf(def) !== undefined);

  it('is exercised by at least one item', () => {
    expect(respawning.length).toBeGreaterThan(0);
  });

  it.each(respawning.map(({ file, def }) => [file, def] as const))(
    '%s is put back on its floor',
    async (file, def) => {
      const period = respawnPulsesOf(def) ?? 0;
      const spawn = def.spawn ?? [];
      expect(spawn.length, `${file} declares respawnPulses but no spawn room to restock`).toBeGreaterThan(0);
      const running = await start();
      const copies = (roomId: string): number =>
        (running.engine.getRoom(roomId)?.items ?? []).filter((item) => item.protoId === def.id).length;

      // Carried off: every copy on the floors it is meant to be restocked on.
      for (const roomId of spawn) {
        const place: ItemPlace = { kind: 'room', id: roomId };
        for (const item of running.engine.getRoom(roomId)?.items ?? []) {
          if (item.protoId === def.id) {
            expect(running.engine.destroyItem(place, item.id).status).toBe('destroyed');
          }
        }
        expect(copies(roomId)).toBe(0);
      }

      // The first pulse starts the countdown, so the copy is due a period later.
      for (let pulse = 1; pulse <= period + 1; pulse += 1) {
        world.onPulse?.(pulse, running.engine);
      }

      for (const roomId of spawn) {
        expect(
          copies(roomId),
          `${file} is missing from the \`stocked\` list in game/behaviour/item-respawn.ts`,
        ).toBe(1);
      }
    },
  );
});

describe('every enemy that declares a reaction reacts', () => {
  const reactive = enemies.filter(({ def }) => typeof (def as { react?: unknown }).react === 'function');

  it('is exercised by at least one enemy', () => {
    expect(reactive.length).toBeGreaterThan(0);
  });

  it.each(reactive.map(({ file, def }) => [file, def] as const))(
    '%s is called when a player looks in its room',
    async (file, def) => {
      // The definition is the very object game/behaviour/provoke.ts holds, so
      // replacing its react here is seen there, and a creature missing from that
      // list is never called. Replaced and not just watched, so no roll of the
      // creature's own can make the outcome depend on chance.
      const react = vi.spyOn(def as unknown as { react: () => void }, 'react').mockImplementation(() => {});
      const running = await start();
      const roomId = def.room;
      expect(roomId, `${file} declares no room, so a player cannot stand with it`).toBeDefined();
      const client = await standIn(running, 'Watcher', roomId ?? '');

      say(client, 'look');

      expect(
        react,
        `${file} declares react but is missing from the \`enemies\` list in game/behaviour/provoke.ts`,
      ).toHaveBeenCalled();
    },
  );
});
