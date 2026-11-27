import { setImmediate } from 'node:timers';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { IItemPublic, IRoomState, ItemPlace } from '@mudloom/shared';

import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type { ServerMessage } from '../packages/server/src/net/transport.ts';
import { startFight } from '../game/behaviour/combat.ts';
import { ROUND_PULSES, TICK_PULSES } from '../game/behaviour/rhythm.ts';
import stillPool from '../game/rooms/still-pool.ts';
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
// zone past the dark cave: its rooms, its creatures and what they leave.
const gamePath = join(import.meta.dirname, '..', 'game');

// A pulse period the engine's own timer never reaches, so every pulse in this
// file is one the test hands to the world's hook itself.
const IDLE_PULSE_MS = 2_000_000_000;

// What Math.random must return for the low and the high end of a range, and for
// a roll that loses every drop chance. A player hits 4 to 8.
const LOW = 0;
const HIGH = 0.9999;

const FULL_HEALTH = 100;
const LIFETIME_MS = 5 * 60 * 1000;
const DRAUGHT = 'healing-draught';
const POOL_TICK_LINE =
  'A drop lets go of the roof and breaks the pool. The rings run out to ' +
  'the rim and are gone, and the water is black and flat again.';
const CAVE_ARRIVAL_LINE =
  'For a few steps the cave is only cold on your face and grit turning ' +
  'under your boots, with the daylight at its mouth a pale smear on the ' +
  'rock. Then the shape of it settles around you, closer than you had ' +
  'guessed.';

const TO_POOL = ['east', 'northeast', 'northeast'] as const;
const TO_PASSAGE = [...TO_POOL, 'east'] as const;
const TO_HOLLOW = [...TO_PASSAGE, 'north'] as const;

function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

const engines: GameEngine[] = [];
const clients: IMemoryClient[] = [];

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
});

interface IRunning {
  readonly engine: GameEngine;
  join(username: string): Promise<IPlayer>;
}

interface IPlayer {
  readonly client: IMemoryClient;
  readonly id: string;
}

async function start(): Promise<IRunning> {
  const transport = new MemoryTransport();
  const engine = new GameEngine({
    name: 'Demo Zone Test World',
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
      const welcome = client.received[0];
      if (welcome === undefined || welcome.type !== 'game:welcome') {
        throw new Error('Expected a game:welcome first.');
      }
      return { client, id: welcome.data.playerId };
    },
  };
}

function say(player: IPlayer, input: string): void {
  player.client.send({ type: 'player:command', input });
}

function walk(running: IRunning, player: IPlayer, path: readonly string[]): void {
  for (const direction of path) {
    say(player, direction);
  }
  expect(running.engine.getPlayerRoomId(player.id)).toBeDefined();
}

function lines(player: IPlayer, mark = 0): string[] {
  return player.client.received.slice(mark).flatMap((message: ServerMessage) =>
    message.type === 'game:output' ? [message.data.content] : [],
  );
}

function mark(player: IPlayer): number {
  return player.client.received.length;
}

function roomOf(running: IRunning, roomId: string): IRoomState {
  const room = running.engine.getRoom(roomId);
  if (room === undefined) {
    throw new Error(`Expected ${roomId} to exist.`);
  }
  return room;
}

function exitsOf(running: IRunning, roomId: string): string[] {
  return [...roomOf(running, roomId).exits].sort();
}

// Stubs Math.random with a queue, and returns 0 once it is spent.
function stubRandom(...values: number[]): void {
  let index = 0;
  vi.spyOn(Math, 'random').mockImplementation(() => {
    const value = values[index] ?? 0;
    index += 1;
    return value;
  });
}

function round(engine: GameEngine): void {
  world.onPulse?.(ROUND_PULSES, engine);
}

function tick(engine: GameEngine, pulse = TICK_PULSES): void {
  world.onPulse?.(pulse, engine);
}

function healthOf(running: IRunning, player: IPlayer): unknown {
  const vitals = running.engine.getPlayerValue(player.id, 'vitals');
  return typeof vitals === 'object' && vitals !== null && 'health' in vitals
    ? vitals.health
    : undefined;
}

function draughtsIn(running: IRunning, roomId: string): IItemPublic[] {
  return roomOf(running, roomId).items.filter((item) => item.protoId === DRAUGHT);
}

// One blow from zero, felled by the player's low roll, with the loot roll that
// follows it set by the caller.
function fell(running: IRunning, player: IPlayer, characterId: string, name: string, lootRoll: number): void {
  expect(running.engine.setCharacterValue(characterId, 'health', 4)).toEqual({ status: 'set' });
  expect(startFight(player.id, characterId, running.engine)).toEqual({ status: 'started' });
  say(player, `attack ${name}`);
  stubRandom(LOW, lootRoll);
  round(running.engine);
  vi.mocked(Math.random).mockRestore();
}

describe('the rooms the zone was built onto', () => {
  it('keeps the four original rooms and their exits, with the dark cave gaining exactly northeast', async () => {
    const running = await start();

    expect(exitsOf(running, 'town-square')).toEqual(['east', 'north']);
    expect(exitsOf(running, 'tavern')).toEqual(['south']);
    expect(exitsOf(running, 'forest-path')).toEqual(['northeast', 'west']);
    expect(exitsOf(running, 'dark-cave')).toEqual(['northeast', 'southwest']);
  });

  it('starts a new player in the town square, as before', async () => {
    const running = await start();
    const player = await running.join('Ana');

    expect(running.engine.getPlayerRoomId(player.id)).toBe('town-square');
  });
});

describe('walking the zone', () => {
  it('goes from the town square to the great hollow and back with the compass commands', async () => {
    const running = await start();
    const player = await running.join('Bea');
    const there: Array<[string, string]> = [
      ['east', 'forest-path'],
      ['northeast', 'dark-cave'],
      ['northeast', 'still-pool'],
      ['east', 'bone-passage'],
      ['north', 'great-hollow'],
    ];
    const back: Array<[string, string]> = [
      ['south', 'bone-passage'],
      ['west', 'still-pool'],
      ['southwest', 'dark-cave'],
      ['southwest', 'forest-path'],
      ['west', 'town-square'],
    ];

    for (const [direction, roomId] of [...there, ...back]) {
      say(player, direction);
      expect(running.engine.getPlayerRoomId(player.id)).toBe(roomId);
    }
  });

  it('accepts the short compass forms for the new exits', async () => {
    const running = await start();
    const player = await running.join('Cy');

    for (const direction of ['e', 'ne', 'ne', 'e', 'n']) {
      say(player, direction);
    }

    expect(running.engine.getPlayerRoomId(player.id)).toBe('great-hollow');
  });

  it.each([
    ['still-pool', ['east', 'southwest']],
    ['bone-passage', ['north', 'west']],
    ['great-hollow', ['south']],
  ] as const)('gives %s exactly the exits %j', async (roomId, exits) => {
    const running = await start();

    expect(exitsOf(running, roomId)).toEqual([...exits]);
  });

  it('refuses a direction the zone does not have, and leaves the player where they were', async () => {
    const running = await start();
    const player = await running.join('Dov');
    walk(running, player, TO_HOLLOW);
    const before = mark(player);

    say(player, 'north');
    say(player, 'east');

    expect(running.engine.getPlayerRoomId(player.id)).toBe('great-hollow');
    expect(lines(player, before).length).toBeGreaterThan(0);
  });

  it.each([
    ['dark-cave', 'northeast', 'still-pool', 'southwest'],
    ['still-pool', 'east', 'bone-passage', 'west'],
    ['bone-passage', 'north', 'great-hollow', 'south'],
  ] as const)('has %s %s lead to %s, with %s leading back', async (from, out, to, back) => {
    const running = await start();
    const player = await running.join('Eli');
    const path = { 'dark-cave': TO_POOL.slice(0, 2), 'still-pool': TO_POOL, 'bone-passage': TO_PASSAGE } as const;
    walk(running, player, path[from]);
    expect(running.engine.getPlayerRoomId(player.id)).toBe(from);

    say(player, out);
    expect(running.engine.getPlayerRoomId(player.id)).toBe(to);
    say(player, back);
    expect(running.engine.getPlayerRoomId(player.id)).toBe(from);
  });
});

describe('who stands in the zone', () => {
  it('places two blind crawlers in the still pool, with their own instance ids', async () => {
    const running = await start();

    const enemies = roomOf(running, 'still-pool').enemies;

    expect(enemies.map((enemy) => [enemy.id, enemy.protoId, enemy.name])).toEqual([
      ['blind-crawler', 'blind-crawler', 'Blind Crawler'],
      ['blind-crawler#2', 'blind-crawler', 'Blind Crawler'],
    ]);
  });

  it('places one ghoul in the bone passage', async () => {
    const running = await start();

    const enemies = roomOf(running, 'bone-passage').enemies;

    expect(enemies.map((enemy) => [enemy.id, enemy.protoId, enemy.name])).toEqual([
      ['ghoul', 'ghoul', 'Ghoul'],
    ]);
  });

  it('holds the ogre in the great hollow and nothing else: no other creature, npc or item', async () => {
    const running = await start();
    const room = roomOf(running, 'great-hollow');

    expect(room.enemies.map((enemy) => [enemy.id, enemy.protoId, enemy.name])).toEqual([
      ['ogre', 'ogre', 'Ogre'],
    ]);
    expect(room.npcs).toEqual([]);
    expect(room.items).toEqual([]);
    expect(running.engine.getCharacterRoomId('ogre')).toBe('great-hollow');
    expect(running.engine.getCharacterRoomId('great-hollow')).toBeUndefined();
  });

  it('does not leak health, damage, loot or reward in the projection of the new creatures', async () => {
    const running = await start();
    const projected = JSON.stringify([
      roomOf(running, 'still-pool').enemies,
      roomOf(running, 'bone-passage').enemies,
    ]);

    expect(projected).not.toMatch(/damage|loot|experience|gold|chance/i);
    expect(projected).not.toMatch(/"(health|maxHealth)"/);
  });
});

describe('fighting the new creatures', () => {
  it.each([
    ['blind-crawler', 'blind crawler', 'Blind Crawler', TO_POOL],
    ['ghoul', 'ghoul', 'Ghoul', TO_PASSAGE],
  ] as const)('lets a player attack %s by name', async (_id, typed, name, path) => {
    const running = await start();
    const player = await running.join('Fay');
    walk(running, player, path);
    const before = mark(player);

    say(player, `attack ${typed}`);

    expect(lines(player, before)).toContain(`You attack the ${name}.`);
  });

  it('lets a player attack the second crawler by its instance id', async () => {
    const running = await start();
    const player = await running.join('Gus');
    walk(running, player, TO_POOL);

    expect(startFight(player.id, 'blind-crawler#2', running.engine)).toEqual({ status: 'started' });
  });

  it('refuses an attack on a creature that is not in the great hollow', async () => {
    const running = await start();
    const player = await running.join('Hal');
    walk(running, player, TO_HOLLOW);
    const before = mark(player);

    say(player, 'attack ghoul');

    expect(lines(player, before).join(' ')).toContain('Nothing here answers to');
    expect(startFight(player.id, 'ghoul', running.engine)).toEqual({ status: 'not-here' });
  });

  it.each([
    ['blind crawler, lowest blow', 'blind-crawler', TO_POOL, LOW, 4],
    ['blind crawler, highest blow', 'blind-crawler', TO_POOL, HIGH, 8],
    ['ghoul, lowest blow', 'ghoul', TO_PASSAGE, LOW, 6],
    ['ghoul, highest blow', 'ghoul', TO_PASSAGE, HIGH, 12],
  ] as const)('takes from a player: %s, %i', async (_what, characterId, path, roll, taken) => {
    const running = await start();
    const player = await running.join('Ida');
    walk(running, player, path);
    expect(startFight(player.id, characterId, running.engine)).toEqual({ status: 'started' });
    // The player's blow, the draw of whom the creature hits, then its own blow.
    stubRandom(LOW, 0, roll);

    round(running.engine);

    expect(running.engine.getCharacterValue(characterId, 'health')).toBe(
      characterId === 'ghoul' ? 41 : 26,
    );
    expect(healthOf(running, player)).toBe(FULL_HEALTH - taken);
  });

  it('hits only the crawler being fought, leaving its pair untouched', async () => {
    const running = await start();
    const player = await running.join('Kai');
    walk(running, player, TO_POOL);
    expect(startFight(player.id, 'blind-crawler#2', running.engine)).toEqual({ status: 'started' });
    stubRandom(LOW, 0, LOW);

    round(running.engine);

    expect(running.engine.getCharacterValue('blind-crawler#2', 'health')).toBe(26);
    expect(running.engine.getCharacterValue('blind-crawler', 'health')).toBeUndefined();
    expect(healthOf(running, player)).toBe(FULL_HEALTH - 4);
  });
});

describe('a kill in the zone', () => {
  it.each([
    ['blind-crawler', 'blind crawler', TO_POOL, 30, 4],
    ['ghoul', 'ghoul', TO_PASSAGE, 55, 8],
  ] as const)('pays %s its experience and its gold, in that order', async (id, typed, path, experience, gold) => {
    const running = await start();
    const player = await running.join('Lia');
    walk(running, player, path);
    const before = mark(player);

    fell(running, player, id, typed, HIGH);

    expect(running.engine.getPlayerValue(player.id, 'experience')).toBe(experience);
    expect(running.engine.getPlayerValue(player.id, 'gold')).toBe(gold);
    const told = lines(player, before);
    expect(told.indexOf(`You gain ${experience} experience.`)).toBeGreaterThan(-1);
    expect(told.indexOf(`You gain ${gold} gold.`)).toBeGreaterThan(
      told.indexOf(`You gain ${experience} experience.`),
    );
  });

  it('says a level was reached when the ghoul carries the player past 50 experience', async () => {
    const running = await start();
    const player = await running.join('Max');
    walk(running, player, TO_PASSAGE);
    const before = mark(player);

    fell(running, player, 'ghoul', 'ghoul', HIGH);

    expect(lines(player, before)).toContain('You reach level 2.');
  });

  it('pays the second crawler as it paid the first', async () => {
    const running = await start();
    const player = await running.join('Nia');
    walk(running, player, TO_POOL);

    fell(running, player, 'blind-crawler', 'blind crawler', HIGH);
    fell(running, player, 'blind-crawler#2', 'blind crawler', HIGH);

    expect(running.engine.getPlayerValue(player.id, 'experience')).toBe(60);
    expect(running.engine.getPlayerValue(player.id, 'gold')).toBe(8);
    expect(roomOf(running, 'still-pool').enemies).toEqual([]);
  });

  it('pays nobody who was not in the room', async () => {
    const running = await start();
    const killer = await running.join('Oz');
    const away = await running.join('Pam');
    walk(running, killer, TO_POOL);

    fell(running, killer, 'blind-crawler', 'blind crawler', HIGH);

    expect(running.engine.getPlayerValue(away.id, 'experience')).toBeUndefined();
    expect(lines(away).filter((line) => /You gain/.test(line))).toEqual([]);
  });
});

describe('loot from the new creatures', () => {
  it.each([
    ['blind-crawler', 'blind crawler', TO_POOL, 'still-pool', 'Blind Crawler', 1 / 4],
    ['ghoul', 'ghoul', TO_PASSAGE, 'bone-passage', 'Ghoul', 1 / 3],
  ] as const)('drops a draught from %s just under its chance, and says so', async (id, typed, path, roomId, name, chance) => {
    const running = await start();
    const player = await running.join('Quin');
    walk(running, player, path);
    const before = mark(player);

    fell(running, player, id, typed, chance - 1e-9);

    expect(draughtsIn(running, roomId)).toHaveLength(1);
    expect(lines(player, before)).toContain(
      `Something rolls free where the ${name} fell: the Healing Draught.`,
    );
    const place: ItemPlace = { kind: 'room', id: roomId };
    const [draught] = draughtsIn(running, roomId);
    expect(typeof running.engine.getItemValue(place, draught?.id ?? '', 'expiresAt')).toBe('number');
  });

  it.each([
    ['blind-crawler', 'blind crawler', TO_POOL, 'still-pool', 1 / 4],
    ['ghoul', 'ghoul', TO_PASSAGE, 'bone-passage', 1 / 3],
  ] as const)('drops nothing from %s on a roll exactly at its chance', async (id, typed, path, roomId, chance) => {
    const running = await start();
    const player = await running.join('Rex');
    walk(running, player, path);
    const before = mark(player);

    fell(running, player, id, typed, chance);

    expect(draughtsIn(running, roomId)).toEqual([]);
    expect(lines(player, before).filter((line) => line.startsWith('Something rolls free'))).toEqual([]);
  });

  it.each([
    ['still-pool', TO_POOL],
    ['bone-passage', TO_PASSAGE],
    ['great-hollow', TO_HOLLOW],
  ] as const)('sweeps a draught in %s whose expiry is in the past on the tick, and not before', async (roomId, path) => {
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const running = await start();
    const player = await running.join('Sid');
    walk(running, player, path);
    const place: ItemPlace = { kind: 'room', id: roomId };
    expect(running.engine.createItem(DRAUGHT, place).status).toBe('created');
    const [draught] = draughtsIn(running, roomId);
    if (draught === undefined) {
      throw new Error('Expected a draught on the floor.');
    }
    expect(running.engine.setItemValue(place, draught.id, 'expiresAt', now - 1)).toEqual({
      status: 'set',
    });
    const before = mark(player);

    tick(running.engine, TICK_PULSES + ROUND_PULSES);
    expect(draughtsIn(running, roomId)).toHaveLength(1);

    tick(running.engine);

    expect(draughtsIn(running, roomId)).toEqual([]);
    expect(lines(player, before)).toContain('The Healing Draught that lay here is gone.');
  });

  it('stamps an expiry on a draught lying in the great hollow with none, and keeps it a lifetime', async () => {
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const running = await start();
    const place: ItemPlace = { kind: 'room', id: 'great-hollow' };
    expect(running.engine.createItem(DRAUGHT, place).status).toBe('created');
    const [draught] = draughtsIn(running, 'great-hollow');

    tick(running.engine);

    expect(running.engine.getItemValue(place, draught?.id ?? '', 'expiresAt')).toBe(now + LIFETIME_MS);
    expect(draughtsIn(running, 'great-hollow')).toHaveLength(1);
  });
});

describe('what the zone says on its own', () => {
  it('sends the still pool tick line to a player standing in it, and only on the tick', async () => {
    const running = await start();
    const player = await running.join('Tom');
    walk(running, player, TO_POOL);
    const before = mark(player);

    stillPool.onPulse?.(TICK_PULSES + 1, running.engine);
    expect(lines(player, before)).not.toContain(POOL_TICK_LINE);

    stillPool.onPulse?.(TICK_PULSES, running.engine);
    expect(lines(player, before).filter((line) => line === POOL_TICK_LINE)).toHaveLength(1);
  });

  it('keeps the still pool tick line from every player outside the pool', async () => {
    const running = await start();
    const inPool = await running.join('Uma');
    const square = await running.join('Val');
    const cave = await running.join('Wes');
    const passage = await running.join('Xan');
    walk(running, inPool, TO_POOL);
    walk(running, cave, TO_POOL.slice(0, 2));
    walk(running, passage, TO_PASSAGE);
    const marks = [mark(inPool), mark(square), mark(cave), mark(passage)];

    stillPool.onPulse?.(TICK_PULSES, running.engine);

    expect(lines(inPool, marks[0])).toContain(POOL_TICK_LINE);
    expect(lines(square, marks[1])).not.toContain(POOL_TICK_LINE);
    expect(lines(cave, marks[2])).not.toContain(POOL_TICK_LINE);
    expect(lines(passage, marks[3])).not.toContain(POOL_TICK_LINE);
  });

  it('sends the dark cave arrival line on entering from the forest path', async () => {
    const running = await start();
    const player = await running.join('Zed');
    walk(running, player, ['east']);
    const before = mark(player);

    say(player, 'northeast');

    expect(running.engine.getPlayerRoomId(player.id)).toBe('dark-cave');
    expect(lines(player, before).filter((line) => line === CAVE_ARRIVAL_LINE)).toHaveLength(1);
  });

  it('sends the same arrival line on climbing back into the cave from the still pool', async () => {
    const running = await start();
    const player = await running.join('Abe');
    walk(running, player, TO_POOL);
    const before = mark(player);

    say(player, 'southwest');

    expect(running.engine.getPlayerRoomId(player.id)).toBe('dark-cave');
    expect(lines(player, before).filter((line) => line === CAVE_ARRIVAL_LINE)).toHaveLength(1);
  });

  it('does not send the cave arrival line on entering the rooms past it', async () => {
    const running = await start();
    const player = await running.join('Bix');
    walk(running, player, TO_POOL.slice(0, 2));
    const before = mark(player);

    walk(running, player, ['northeast', 'east', 'north']);

    expect(lines(player, before)).not.toContain(CAVE_ARRIVAL_LINE);
  });
});
