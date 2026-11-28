import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { IItemDef, IItemPublic, IRoomState } from '@mudloom/shared';

import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type { IStores } from '../packages/server/src/persistence/stores.ts';
import type { ServerMessage } from '../packages/server/src/net/transport.ts';
import { RESTOCK_PULSES, respawnPulsesOf } from '../game/behaviour/item-respawn.ts';
import rustySword from '../game/items/rusty-sword.ts';
import world from '../game/world.ts';
import { makeSqliteStores } from '../packages/storage-sqlite/src/index.ts';
import { MemoryTransport } from '../packages/transport-memory/src/index.ts';
import type { IMemoryClient } from '../packages/transport-memory/src/index.ts';

const silentLogger: ILogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

// The repository's own game/, because what is under test is the demo world's
// rule for putting the cave's sword back once somebody has carried it off.
const gamePath = join(import.meta.dirname, '..', 'game');

// A pulse period the engine's own timer never reaches, so every pulse in this
// file is one the test hands to the world's hook itself.
const IDLE_PULSE_MS = 2_000_000_000;

const SWORD = 'rusty-sword';
const DELAY = 480;
const BACK_LINE = 'The Rusty Sword lies here once more.';

function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

const engines: GameEngine[] = [];
const clients: IMemoryClient[] = [];
const directories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();

  for (const client of clients.splice(0)) {
    client.close();
  }
  for (const engine of engines.splice(0)) {
    await engine.stop();
  }
  for (const dir of directories.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

interface IRunning {
  readonly engine: GameEngine;
  join(username: string): Promise<IMemoryClient>;
}

async function start(stores?: IStores): Promise<IRunning> {
  const transport = new MemoryTransport();
  const engine = new GameEngine({
    name: 'Demo Item Respawn Test World',
    gamePath,
    logger: silentLogger,
    stores: stores ?? makeSqliteStores({ dbPath: ':memory:', logger: silentLogger }),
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

interface IPlayer {
  readonly client: IMemoryClient;
  readonly id: string;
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

function roomUpdates(client: IMemoryClient, mark = 0): IRoomState[] {
  return client.received
    .slice(mark)
    .flatMap((message: ServerMessage) => (message.type === 'room:update' ? [message.data] : []));
}

async function enterCave(running: IRunning, username: string): Promise<IPlayer> {
  const client = await running.join(username);
  const id = welcomeId(client);
  say(client, 'east');
  say(client, 'northeast');
  expect(running.engine.getPlayerRoomId(id)).toBe('dark-cave');
  return { client, id };
}

function swordsOn(engine: GameEngine, roomId: string): IItemPublic[] {
  return (engine.getRoom(roomId)?.items ?? []).filter((item) => item.protoId === SWORD);
}

function swordsCarried(engine: GameEngine, playerId: string): IItemPublic[] {
  return (engine.getInventory(playerId) ?? []).filter((item) => item.protoId === SWORD);
}

function take(player: IPlayer): void {
  const mark = player.client.received.length;
  say(player.client, 'take rusty sword');
  expect(lines(player.client, mark)).toContain('You pick up the Rusty Sword.');
}

function drop(player: IPlayer): void {
  const mark = player.client.received.length;
  say(player.client, 'drop rusty sword');
  expect(lines(player.client, mark)).toContain('You set the Rusty Sword down.');
}

// Every pulse from first to last, both included, as the engine would hand them
// over: the countdown is measured against the count, so none may be skipped.
function beat(engine: GameEngine, first: number, last: number): void {
  for (let pulse = first; pulse <= last; pulse += 1) {
    world.onPulse?.(pulse, engine);
  }
}

describe('the period an item comes back after', () => {
  it('is two minutes of pulses for the rusty sword', () => {
    expect(respawnPulsesOf(rustySword)).toBe(DELAY);
  });

  it('is nothing for an item that does not opt in', () => {
    expect(respawnPulsesOf({ id: 'pebble', name: 'Pebble' })).toBeUndefined();
  });

  it.each([0, -480, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '480', null])(
    'falls back to the long default for an unusable %s',
    (respawnPulses) => {
      const def = { id: 'pebble', name: 'Pebble', respawnPulses } as unknown as IItemDef;
      expect(respawnPulsesOf(def)).toBe(RESTOCK_PULSES);
    },
  );
});

describe('the rusty sword coming back to the cave', () => {
  it('reappears once the delay has run and not a pulse before, told to the cave and listed in room:update', async () => {
    const running = await start();
    const taker = await enterCave(running, 'Ana');
    const watcher = await enterCave(running, 'Bo');
    take(taker);
    expect(swordsOn(running.engine, 'dark-cave')).toEqual([]);
    const mark = watcher.client.received.length;

    // The first pulse finds the floor bare and starts the countdown from itself.
    beat(running.engine, 1, DELAY);

    expect(swordsOn(running.engine, 'dark-cave')).toEqual([]);
    expect(lines(watcher.client, mark)).not.toContain(BACK_LINE);

    beat(running.engine, DELAY + 1, DELAY + 1);

    const [back] = swordsOn(running.engine, 'dark-cave');
    expect(swordsOn(running.engine, 'dark-cave')).toHaveLength(1);
    expect(back?.name).toBe('Rusty Sword');
    // A new instance, beside the one still in the taker's pack.
    expect(swordsCarried(running.engine, taker.id)).toHaveLength(1);
    expect(back?.id).not.toBe(swordsCarried(running.engine, taker.id)[0]?.id);
    for (const client of [taker.client, watcher.client]) {
      expect(lines(client, mark).filter((line) => line === BACK_LINE)).toHaveLength(1);
      expect(roomUpdates(client, mark).at(-1)?.items.map((item) => item.id)).toContain(back?.id);
    }

    // And only one: a floor that holds one again starts no countdown.
    beat(running.engine, DELAY + 2, DELAY * 3);

    expect(swordsOn(running.engine, 'dark-cave')).toHaveLength(1);
    expect(lines(watcher.client, mark).filter((line) => line === BACK_LINE)).toHaveLength(1);
  });

  it('makes no second sword when the first is dropped back before the delay', async () => {
    const running = await start();
    const player = await enterCave(running, 'Cai');
    take(player);
    beat(running.engine, 1, DELAY / 2);
    drop(player);

    beat(running.engine, DELAY / 2 + 1, DELAY * 3);

    expect(swordsOn(running.engine, 'dark-cave')).toHaveLength(1);
    expect(swordsCarried(running.engine, player.id)).toEqual([]);
    expect(lines(player.client)).not.toContain(BACK_LINE);
  });

  it('starts over when the sword is taken again: a dropped one cancels the countdown, it does not pause it', async () => {
    const running = await start();
    const player = await enterCave(running, 'Dee');
    take(player);
    beat(running.engine, 1, 200);
    drop(player);
    beat(running.engine, 201, 300);
    take(player);

    // Due from 301, the first bare pulse after the second take, and not from 1.
    beat(running.engine, 301, 300 + DELAY);
    expect(swordsOn(running.engine, 'dark-cave')).toEqual([]);

    beat(running.engine, 301 + DELAY, 301 + DELAY);
    expect(swordsOn(running.engine, 'dark-cave')).toHaveLength(1);
  });

  it('comes back while copies are carried in packs and lying in another room, since only the cave floor counts', async () => {
    const running = await start();
    const carrier = await enterCave(running, 'Eli');
    const walker = await enterCave(running, 'Fay');
    expect(
      running.engine.createItem(SWORD, { kind: 'player', id: carrier.id }).status,
    ).toBe('created');
    take(walker);
    say(walker.client, 'southwest');
    expect(running.engine.getPlayerRoomId(walker.id)).toBe('forest-path');
    drop(walker);
    expect(swordsOn(running.engine, 'forest-path')).toHaveLength(1);
    expect(swordsOn(running.engine, 'dark-cave')).toEqual([]);

    beat(running.engine, 1, DELAY + 1);

    expect(swordsOn(running.engine, 'dark-cave')).toHaveLength(1);
    expect(swordsOn(running.engine, 'forest-path')).toHaveLength(1);
    expect(swordsCarried(running.engine, carrier.id)).toHaveLength(1);
  });

  it('retries a whole period later when the create fails, and raises the failure from the pulse', async () => {
    const running = await start();
    const player = await enterCave(running, 'Gus');
    take(player);
    beat(running.engine, 1, DELAY);

    const create = vi
      .spyOn(running.engine, 'createItem')
      .mockReturnValueOnce({ status: 'no-place' });

    expect(() => world.onPulse?.(DELAY + 1, running.engine)).toThrow(
      'Item respawn failed: Could not put rusty-sword back in dark-cave: no-place',
    );
    expect(create).toHaveBeenCalledTimes(1);
    expect(swordsOn(running.engine, 'dark-cave')).toEqual([]);

    beat(running.engine, DELAY + 2, DELAY * 2);
    expect(swordsOn(running.engine, 'dark-cave')).toEqual([]);

    beat(running.engine, DELAY * 2 + 1, DELAY * 2 + 1);
    expect(swordsOn(running.engine, 'dark-cave')).toHaveLength(1);
  });
});

describe('the rusty sword across a restart', () => {
  async function fileStores(): Promise<() => IStores> {
    // A file and not :memory:, which dies with the connection a stop() closes.
    const dir = await mkdtemp(join(tmpdir(), 'mudloom-demo-item-respawn-'));
    directories.push(dir);
    const dbPath = join(dir, 'world.db');
    return () => makeSqliteStores({ dbPath, logger: silentLogger });
  }

  it('keeps one sword on the floor after a run that put one back, and puts no second one beside it', async () => {
    const stores = await fileStores();
    const first = await start(stores());
    const player = await enterCave(first, 'Hal');
    take(player);
    beat(first.engine, 1, DELAY + 1);
    const [back] = swordsOn(first.engine, 'dark-cave');
    expect(back).toBeDefined();

    player.client.close();
    await settle();
    await first.engine.stop();

    const second = await start(stores());

    // Not seeded again: there is an instance on the floor and one in a pack.
    expect(swordsOn(second.engine, 'dark-cave').map((item) => item.id)).toEqual([back?.id]);

    beat(second.engine, 1, DELAY * 3);

    expect(swordsOn(second.engine, 'dark-cave').map((item) => item.id)).toEqual([back?.id]);
  });

  it('counts the wait again in a new run when the floor was bare at the stop, and still makes only one', async () => {
    const stores = await fileStores();
    const first = await start(stores());
    const player = await enterCave(first, 'Ida');
    take(player);
    beat(first.engine, 1, DELAY - 1);
    expect(swordsOn(first.engine, 'dark-cave')).toEqual([]);

    player.client.close();
    await settle();
    await first.engine.stop();

    const second = await start(stores());

    // The sword in the offline player's pack is an instance, so boot seeds none.
    expect(swordsOn(second.engine, 'dark-cave')).toEqual([]);

    beat(second.engine, 1, DELAY);
    expect(swordsOn(second.engine, 'dark-cave')).toEqual([]);

    beat(second.engine, DELAY + 1, DELAY * 3);
    expect(swordsOn(second.engine, 'dark-cave')).toHaveLength(1);

    const back = await second.join('Ida');
    expect(welcomeId(back)).toBe(player.id);
    expect(swordsCarried(second.engine, player.id)).toHaveLength(1);
  });
});
