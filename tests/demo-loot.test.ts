import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { IItemPublic, IRoomState, ItemPlace } from '@mudloom/shared';

import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type { IStores } from '../packages/server/src/persistence/stores.ts';
import type { ServerMessage } from '../packages/server/src/net/transport.ts';
import { ROUND_PULSES, TICK_PULSES } from '../game/behaviour/rhythm.ts';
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
// loot: what a kill leaves, and when the floor is cleared of it again.
const gamePath = join(import.meta.dirname, '..', 'game');

// A pulse period the engine's own timer never reaches, so every pulse in this
// file is one the test hands to the world's hook itself.
const IDLE_PULSE_MS = 2_000_000_000;

// What Math.random must return for the low end of a player's range, and for a
// roll that loses every drop chance in the demo.
const LOW = 0;
const HIGH = 0.9999;

const LIFETIME_MS = 5 * 60 * 1000;
const DRAUGHT = 'healing-draught';
const CAVE: ItemPlace = { kind: 'room', id: 'dark-cave' };
const FOREST: ItemPlace = { kind: 'room', id: 'forest-path' };
const DROP_LINE = 'Something rolls free where the Goblin fell: the Healing Draught.';
const RAT_DROP_LINE = 'Something rolls free where the Cave Rat fell: the Healing Draught.';
const GONE_LINE = 'The Healing Draught that lay here is gone.';

// A pulse that completes the tick, and one that is a combat round but not a tick.
const TICK_PULSE = TICK_PULSES;
const OFF_TICK_PULSE = TICK_PULSES + ROUND_PULSES;

function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

const engines: GameEngine[] = [];
const clients: IMemoryClient[] = [];
const directories: string[] = [];

afterEach(async () => {
  // First, so a stubbed Math.random or Date.now is never left behind by a
  // failing test.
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

// A wall clock the test moves by hand. Date.now is the only thing that tells
// the loot how long it has lain there, so this is the whole of "time passing".
function installClock(): { readonly now: () => number; advance(ms: number): void } {
  let current = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => current);

  return {
    now: () => current,
    advance(ms) {
      current += ms;
    },
  };
}

interface IRunning {
  readonly engine: GameEngine;
  join(username: string): Promise<IMemoryClient>;
}

async function start(stores?: IStores): Promise<IRunning> {
  const transport = new MemoryTransport();
  const engine = new GameEngine({
    name: 'Demo Loot Test World',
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

async function enterForest(running: IRunning, username: string): Promise<IPlayer> {
  const client = await running.join(username);
  const id = welcomeId(client);
  say(client, 'east');
  expect(running.engine.getPlayerRoomId(id)).toBe('forest-path');
  return { client, id };
}

// Stubs Math.random with a queue, and returns 0 once it is spent.
function stubRandom(...values: number[]): { restore(): void } {
  let index = 0;
  const spy = vi.spyOn(Math, 'random').mockImplementation(() => {
    const value = values[index] ?? 0;
    index += 1;
    return value;
  });
  // Only this stub, so a clock installed by the test stays where it is.
  return { restore: () => spy.mockRestore() };
}

// A round at a pulse that is not a tick, so the sweep has no part in it.
function round(engine: GameEngine): void {
  world.onPulse?.(ROUND_PULSES, engine);
}

function tick(engine: GameEngine, pulse = TICK_PULSE): void {
  world.onPulse?.(pulse, engine);
}

// The goblin one blow from zero, felled by the player's roll, with the loot roll
// that follows it set by the caller.
function fellGoblin(running: IRunning, player: IPlayer, lootRoll: number): void {
  expect(running.engine.setCharacterValue('goblin', 'health', 4)).toEqual({ status: 'set' });
  say(player.client, 'attack goblin');
  const random = stubRandom(LOW, lootRoll);
  round(running.engine);
  random.restore();
}

function floor(engine: GameEngine, roomId: string): IItemPublic[] {
  return engine.getRoom(roomId)?.items ?? [];
}

function draughtsIn(engine: GameEngine, roomId: string): IItemPublic[] {
  return floor(engine, roomId).filter((item) => item.protoId === DRAUGHT);
}

function onlyDraught(engine: GameEngine, roomId: string): IItemPublic {
  const found = draughtsIn(engine, roomId);
  expect(found).toHaveLength(1);
  const [item] = found;
  if (item === undefined) {
    throw new Error('Expected a draught on the floor.');
  }
  return item;
}

function expiryOf(engine: GameEngine, place: ItemPlace, item: IItemPublic): unknown {
  return engine.getItemValue(place, item.id, 'expiresAt');
}

describe('loot dropped by a felled creature', () => {
  it('leaves a draught in the cave when the roll wins, listed in room:update and told to everyone there', async () => {
    const clock = installClock();
    const running = await start();
    const killer = await enterCave(running, 'Ana');
    const watcher = await enterCave(running, 'Bo');
    const marks = [killer.client.received.length, watcher.client.received.length];
    const felledAt = clock.now();

    fellGoblin(running, killer, 0.49);

    const draught = onlyDraught(running.engine, 'dark-cave');
    expect(draught.name).toBe('Healing Draught');
    for (const [index, client] of [killer.client, watcher.client].entries()) {
      const mark = marks[index] ?? 0;
      expect(lines(client, mark).filter((line) => line === DROP_LINE)).toHaveLength(1);
      const last = roomUpdates(client, mark).at(-1);
      expect(last?.items.map((item) => item.id)).toContain(draught.id);
      expect(last?.enemies).toEqual([]);
    }
    const expiresAt = expiryOf(running.engine, CAVE, draught);
    expect(typeof expiresAt).toBe('number');
    expect(expiresAt).toBeGreaterThanOrEqual(felledAt + LIFETIME_MS);
  });

  it('leaves nothing and tells nobody when the roll loses', async () => {
    installClock();
    const running = await start();
    const killer = await enterCave(running, 'Cai');
    const watcher = await enterCave(running, 'Dee');
    const marks = [killer.client.received.length, watcher.client.received.length];

    fellGoblin(running, killer, 0.5);

    expect(draughtsIn(running.engine, 'dark-cave')).toEqual([]);
    for (const [index, client] of [killer.client, watcher.client].entries()) {
      expect(lines(client, marks[index] ?? 0).filter((line) => line.startsWith('Something rolls free'))).toEqual([]);
      expect(roomUpdates(client, marks[index] ?? 0).at(-1)?.items.map((item) => item.protoId)).not.toContain(DRAUGHT);
    }
  });

  it.each([
    ['just below 1/6 drops', 1 / 6 - 1e-9, 1],
    ['just above 1/6 does not', 1 / 6 + 1e-9, 0],
  ] as const)('from a cave rat, a roll %s', async (_what, roll, expected) => {
    installClock();
    const running = await start();
    const player = await enterForest(running, 'Eli');
    expect(running.engine.setCharacterValue('cave-rat', 'health', 4)).toEqual({ status: 'set' });
    say(player.client, 'attack cave rat');
    const mark = player.client.received.length;

    const random = stubRandom(LOW, roll);
    round(running.engine);
    random.restore();

    expect(running.engine.getCharacterRoomId('cave-rat')).toBeUndefined();
    expect(draughtsIn(running.engine, 'forest-path')).toHaveLength(expected);
    expect(lines(player.client, mark).filter((line) => line === RAT_DROP_LINE)).toHaveLength(expected);
  });
});

describe('the sweep of expired loot', () => {
  it('runs only on the tick: an off-tick pulse keeps an expired drop, the next tick destroys it with a line and a room:update', async () => {
    const clock = installClock();
    const running = await start();
    const player = await enterCave(running, 'Fay');
    fellGoblin(running, player, 0);
    const draught = onlyDraught(running.engine, 'dark-cave');
    clock.advance(LIFETIME_MS + 1);
    const mark = player.client.received.length;

    tick(running.engine, OFF_TICK_PULSE);

    expect(draughtsIn(running.engine, 'dark-cave')).toHaveLength(1);
    expect(lines(player.client, mark)).not.toContain(GONE_LINE);

    tick(running.engine);

    expect(draughtsIn(running.engine, 'dark-cave')).toEqual([]);
    expect(running.engine.getItemValue(CAVE, draught.id, 'expiresAt')).toBeUndefined();
    expect(lines(player.client, mark).filter((line) => line === GONE_LINE)).toHaveLength(1);
    const last = roomUpdates(player.client, mark).at(-1);
    expect(last?.items.map((item) => item.id)).not.toContain(draught.id);
  });

  it('keeps a drop on every tick before its expiry, and sweeps it once the expiry is due', async () => {
    const clock = installClock();
    const running = await start();
    const player = await enterCave(running, 'Gus');
    fellGoblin(running, player, 0);
    const expiresAt = expiryOf(running.engine, CAVE, onlyDraught(running.engine, 'dark-cave'));
    expect(typeof expiresAt).toBe('number');
    const mark = player.client.received.length;

    clock.advance(LIFETIME_MS - 1);
    tick(running.engine);
    tick(running.engine, TICK_PULSE * 2);

    expect(draughtsIn(running.engine, 'dark-cave')).toHaveLength(1);
    expect(lines(player.client, mark)).not.toContain(GONE_LINE);

    clock.advance(1);
    tick(running.engine, TICK_PULSE * 3);

    expect(draughtsIn(running.engine, 'dark-cave')).toEqual([]);
    expect(lines(player.client, mark)).toContain(GONE_LINE);
  });

  it('never sweeps a carried draught, and sweeps it on the next tick once it is dropped again after expiry', async () => {
    const clock = installClock();
    const running = await start();
    const player = await enterCave(running, 'Hal');
    fellGoblin(running, player, 0);
    const draught = onlyDraught(running.engine, 'dark-cave');
    say(player.client, 'take healing draught');
    expect(running.engine.getInventory(player.id)?.map((item) => item.id)).toContain(draught.id);
    clock.advance(LIFETIME_MS * 3);

    tick(running.engine);
    tick(running.engine, TICK_PULSE * 2);

    expect(running.engine.getInventory(player.id)?.map((item) => item.id)).toContain(draught.id);
    expect(lines(player.client)).not.toContain(GONE_LINE);

    say(player.client, 'drop healing draught');
    expect(draughtsIn(running.engine, 'dark-cave')).toHaveLength(1);
    // The clock it was dropped with is the one it still carries.
    expect(expiryOf(running.engine, CAVE, draught)).toBeLessThan(clock.now());

    tick(running.engine, TICK_PULSE * 3);

    expect(draughtsIn(running.engine, 'dark-cave')).toEqual([]);
    expect(lines(player.client).filter((line) => line === GONE_LINE)).toHaveLength(1);
  });

  it('stamps a draught lying with no expiry on the tick, sweeps it a lifetime later, and never touches the sword or the fountain', async () => {
    const clock = installClock();
    const running = await start();
    const player = await enterCave(running, 'Ida');
    const created = running.engine.createItem(DRAUGHT, CAVE);
    expect(created.status).toBe('created');
    const draught = onlyDraught(running.engine, 'dark-cave');
    expect(expiryOf(running.engine, CAVE, draught)).toBeUndefined();
    const mark = player.client.received.length;

    tick(running.engine);

    const stamped = clock.now() + LIFETIME_MS;
    expect(expiryOf(running.engine, CAVE, draught)).toBe(stamped);
    expect(draughtsIn(running.engine, 'dark-cave')).toHaveLength(1);
    expect(lines(player.client, mark)).not.toContain(GONE_LINE);

    clock.advance(LIFETIME_MS - 1);
    tick(running.engine, TICK_PULSE * 2);
    expect(draughtsIn(running.engine, 'dark-cave')).toHaveLength(1);

    clock.advance(1);
    tick(running.engine, TICK_PULSE * 3);

    expect(draughtsIn(running.engine, 'dark-cave')).toEqual([]);
    expect(lines(player.client, mark).filter((line) => line === GONE_LINE)).toHaveLength(1);

    const sword = floor(running.engine, 'dark-cave').filter((item) => item.protoId === 'rusty-sword');
    const fountain = floor(running.engine, 'town-square').filter((item) => item.protoId === 'fountain');
    expect(sword).toHaveLength(1);
    expect(fountain).toHaveLength(1);
    for (const item of sword) {
      expect(expiryOf(running.engine, CAVE, item)).toBeUndefined();
    }
    for (const item of fountain) {
      expect(
        running.engine.getItemValue({ kind: 'room', id: 'town-square' }, item.id, 'expiresAt'),
      ).toBeUndefined();
    }
  });

  it('sweeps a draught in another declared room as well', async () => {
    const clock = installClock();
    const running = await start();
    const created = running.engine.createItem(DRAUGHT, FOREST);
    expect(created.status).toBe('created');
    tick(running.engine);
    expect(draughtsIn(running.engine, 'forest-path')).toHaveLength(1);

    clock.advance(LIFETIME_MS);
    tick(running.engine, TICK_PULSE * 2);

    expect(draughtsIn(running.engine, 'forest-path')).toEqual([]);
  });

  it('sweeps an expired drop on the first tick of a new run, after the run that dropped it was stopped', async () => {
    // A file and not :memory:, which dies with the connection a stop() closes.
    const dir = await mkdtemp(join(tmpdir(), 'mudloom-demo-loot-'));
    directories.push(dir);
    const dbPath = join(dir, 'world.db');
    const clock = installClock();
    const first = await start(makeSqliteStores({ dbPath, logger: silentLogger }));
    const player = await enterCave(first, 'Jin');
    fellGoblin(first, player, 0);
    const draught = onlyDraught(first.engine, 'dark-cave');
    const expiresAt = expiryOf(first.engine, CAVE, draught);
    expect(typeof expiresAt).toBe('number');

    player.client.close();
    await settle();
    await first.engine.stop();
    clock.advance(LIFETIME_MS + 1);

    const second = await start(makeSqliteStores({ dbPath, logger: silentLogger }));
    // Still on the floor, with the expiry the first run gave it.
    expect(onlyDraught(second.engine, 'dark-cave').id).toBe(draught.id);
    expect(expiryOf(second.engine, CAVE, draught)).toBe(expiresAt);
    const back = await second.join('Jin');
    expect(welcomeId(back)).toBe(player.id);
    expect(second.engine.getPlayerRoomId(player.id)).toBe('dark-cave');
    const mark = back.received.length;

    tick(second.engine);

    expect(draughtsIn(second.engine, 'dark-cave')).toEqual([]);
    expect(lines(back, mark).filter((line) => line === GONE_LINE)).toHaveLength(1);
  });
});
