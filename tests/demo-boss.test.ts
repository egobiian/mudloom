import { setImmediate } from 'node:timers';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { IEnemyDef, IItemPublic, IRoomState } from '@mudloom/shared';

import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type { ServerMessage } from '../packages/server/src/net/transport.ts';
import { startFight } from '../game/behaviour/combat.ts';
import { RETURN_PULSES, returnPulsesOf } from '../game/behaviour/respawn.ts';
import { ROUND_PULSES } from '../game/behaviour/rhythm.ts';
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
// boss: where it stands, what it hits for, what its fall pays and leaves, and
// how long it stays gone.
const gamePath = join(import.meta.dirname, '..', 'game');

// A pulse period the engine's own timer never reaches, so every round in this
// file is one the test hands to the world's hook itself.
const IDLE_PULSE_MS = 2_000_000_000;

// What Math.random must return for the low and the high end of a range. A
// player's bare hands hit 4 to 8.
const LOW = 0;
const HIGH = 0.9999;

const HOLLOW = 'great-hollow';
const OGRE_HEALTH = 220;
const FULL_HEALTH = 100;

// Written out by hand, as the world writes them, so a change to the creature's
// file cannot make this suite agree with itself.
const FALL_LINE =
  'The Ogre comes down full length across its own track, and the whole hollow shudders with it.';
const RETURN_LINE =
  "Footfalls come out of the dark, too slow and too heavy for any man's, and the Ogre is back in the hollow.";
const DROP_LINE = 'Something rolls free where the Ogre fell: the Thighbone Club.';

const TO_HOLLOW = ['east', 'northeast', 'northeast', 'east', 'north'] as const;

function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

const engines: GameEngine[] = [];
const clients: IMemoryClient[] = [];

afterEach(async () => {
  // First, so a stubbed Math.random is never left behind by a failing test.
  vi.restoreAllMocks();

  for (const client of clients.splice(0)) {
    client.close();
  }
  for (const engine of engines.splice(0)) {
    await engine.stop();
  }
});

interface IPlayer {
  readonly client: IMemoryClient;
  readonly id: string;
}

interface IRunning {
  readonly engine: GameEngine;
  join(username: string): Promise<IPlayer>;
}

async function start(): Promise<IRunning> {
  const transport = new MemoryTransport();
  const engine = new GameEngine({
    name: 'Demo Boss Test World',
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

function mark(player: IPlayer): number {
  return player.client.received.length;
}

function lines(player: IPlayer, from = 0): string[] {
  return player.client.received.slice(from).flatMap((message: ServerMessage) =>
    message.type === 'game:output' ? [message.data.content] : [],
  );
}

async function inHollow(running: IRunning, username: string): Promise<IPlayer> {
  const player = await running.join(username);
  for (const direction of TO_HOLLOW) {
    say(player, direction);
  }
  expect(running.engine.getPlayerRoomId(player.id)).toBe(HOLLOW);
  return player;
}

function roomOf(running: IRunning, roomId: string): IRoomState {
  const room = running.engine.getRoom(roomId);
  if (room === undefined) {
    throw new Error(`Expected ${roomId} to exist.`);
  }
  return room;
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

// Stubs Math.random with a sequence that starts over when it ends.
function stubCycle(...values: number[]): void {
  let index = 0;
  vi.spyOn(Math, 'random').mockImplementation(() => {
    const value = values[index % values.length] ?? 0;
    index += 1;
    return value;
  });
}

function round(engine: GameEngine, pulse = ROUND_PULSES): void {
  world.onPulse?.(pulse, engine);
}

function ogreHealth(engine: GameEngine): unknown {
  return engine.getCharacterValue('ogre', 'health');
}

function healthOf(engine: GameEngine, player: IPlayer): number {
  const vitals = engine.getPlayerValue(player.id, 'vitals');
  if (typeof vitals !== 'object' || vitals === null || !('health' in vitals)) {
    throw new Error('Expected stored vitals.');
  }
  return Number(vitals.health);
}

function setVitals(engine: GameEngine, player: IPlayer, health: number, maxHealth: number): void {
  expect(engine.setPlayerValue(player.id, 'vitals', { health, maxHealth })).toEqual({
    status: 'set',
  });
}

function created(engine: GameEngine, player: IPlayer, prototypeId: string): IItemPublic {
  const result = engine.createItem(prototypeId, { kind: 'player', id: player.id });
  if (result.status !== 'created') {
    throw new Error(`Expected ${prototypeId} to be created, got ${result.status}.`);
  }
  return result.item;
}

// The ogre one blow from zero. Every player given starts a fight, in order, and
// the first to be walked in the round lands the blow with the stubbed low roll;
// the draw after it is the loot roll, which the caller sets.
function fellOgre(
  running: IRunning,
  players: readonly IPlayer[],
  lootRoll: number,
  pulse = ROUND_PULSES,
): void {
  expect(running.engine.setCharacterValue('ogre', 'health', 4)).toEqual({ status: 'set' });
  for (const player of players) {
    expect(startFight(player.id, 'ogre', running.engine)).toEqual({ status: 'started' });
  }
  stubRandom(LOW, lootRoll);
  round(running.engine, pulse);
  vi.mocked(Math.random).mockRestore();
}

function form(running: IRunning, players: readonly IPlayer[]): void {
  const [leader, ...rest] = players;
  if (leader === undefined) {
    throw new Error('A party needs somebody to lead it.');
  }
  const group = running.engine.createGroup(leader.id);
  if (group.status !== 'created') {
    throw new Error(`Could not create the party: ${group.status}`);
  }
  for (const member of rest) {
    expect(running.engine.joinGroup(member.id, group.group.id).status).toBe('joined');
  }
}

const REWARD_LINE = /^You gain \d+ (experience|gold)\.$/;

// The lines of a kill in the order a player reads them, with the fight's own
// blow-by-blow and level-ups left out.
function killLines(player: IPlayer, from: number): string[] {
  return lines(player, from).filter(
    (line) =>
      line.endsWith('brings the Ogre down.') ||
      line === 'You bring the Ogre down.' ||
      line === FALL_LINE ||
      line === DROP_LINE ||
      REWARD_LINE.test(line),
  );
}

describe('the ogre in the great hollow', () => {
  it('stands in the great hollow as the only enemy, named and described for a player', async () => {
    const running = await start();

    const [ogre, ...others] = roomOf(running, HOLLOW).enemies;

    expect(others).toEqual([]);
    expect(ogre).toMatchObject({
      id: 'ogre',
      protoId: 'ogre',
      name: 'Ogre',
      description: expect.stringContaining('thighbone'),
    });
    expect(running.engine.getCharacterRoomId('ogre')).toBe(HOLLOW);
  });

  it('leaks nothing of its health, damage, loot, rewards, absence or lines in anything a client is sent', async () => {
    const running = await start();
    const player = await inHollow(running, 'Ari');

    const rooms = [
      roomOf(running, HOLLOW),
      ...player.client.received.flatMap((message: ServerMessage) =>
        message.type === 'room:update' ? [message.data] : [],
      ),
    ];
    const projected = JSON.stringify(rooms.map((room) => room.enemies));

    expect(projected).not.toMatch(
      /damage|loot|experience|gold|chance|returnPulses|fallLine|returnLine|thighbone-club|1200|220/i,
    );
    expect(projected).not.toMatch(/"(health|maxHealth)"/);
    expect(projected).not.toContain('shudders');
    expect(projected).not.toContain('Footfalls');
  });
});

describe('what the ogre takes from a player', () => {
  it.each([
    ['lowest blow', LOW, 12],
    ['highest blow', HIGH, 24],
  ] as const)('hits for 12 to 24: %s takes %i', async (_what, roll, taken) => {
    const running = await start();
    const player = await inHollow(running, 'Cal');
    expect(startFight(player.id, 'ogre', running.engine)).toEqual({ status: 'started' });
    // The player's blow, the draw of whom the creature hits, then its own blow.
    stubRandom(LOW, 0, roll);

    round(running.engine);

    expect(healthOf(running.engine, player)).toBe(FULL_HEALTH - taken);
    expect(ogreHealth(running.engine)).toBe(OGRE_HEALTH - 4);
  });
});

describe('the ogre falling', () => {
  it('tells a solo killer the kill, the room, the club and then 300 experience and 100 gold, in that order', async () => {
    const running = await start();
    const killer = await inHollow(running, 'Dov');
    const from = mark(killer);

    fellOgre(running, [killer], HIGH);

    expect(killLines(killer, from)).toEqual([
      'You bring the Ogre down.',
      FALL_LINE,
      DROP_LINE,
      'You gain 300 experience.',
      'You gain 100 gold.',
    ]);
    expect(running.engine.getPlayerValue(killer.id, 'experience')).toBe(300);
    expect(running.engine.getPlayerValue(killer.id, 'gold')).toBe(100);
    expect(running.engine.getCharacterRoomId('ogre')).toBeUndefined();
    expect(roomOf(running, HOLLOW).enemies).toEqual([]);
  });

  it('gives a bystander in the hollow the kill line, the fall line and the drop line, and no reward', async () => {
    const running = await start();
    const killer = await inHollow(running, 'Eli');
    const onlooker = await inHollow(running, 'Fay');
    const from = mark(onlooker);

    fellOgre(running, [killer], HIGH);

    expect(killLines(onlooker, from)).toEqual([
      'Eli brings the Ogre down.',
      FALL_LINE,
      DROP_LINE,
    ]);
    expect(lines(onlooker, from).filter((line) => REWARD_LINE.test(line))).toEqual([]);
  });

  it('says the fall line to nobody outside the hollow', async () => {
    const running = await start();
    const killer = await inHollow(running, 'Gil');
    const away = await running.join('Hana');
    const from = mark(away);

    fellOgre(running, [killer], HIGH);

    expect(lines(away, from)).not.toContain(FALL_LINE);
    expect(lines(away, from).join(' ')).not.toContain('Ogre');
  });

  it('splits the ogre\'s 300 experience and 100 gold as 150 and 50 each between a party of two', async () => {
    const running = await start();
    const killer = await inHollow(running, 'Ida');
    const mate = await inHollow(running, 'Jon');
    form(running, [killer, mate]);
    const marks = [mark(killer), mark(mate)];

    fellOgre(running, [killer], HIGH);

    expect(killLines(killer, marks[0] ?? 0)).toEqual([
      'You bring the Ogre down.',
      FALL_LINE,
      DROP_LINE,
      'You gain 150 experience.',
      'You gain 50 gold.',
    ]);
    expect(killLines(mate, marks[1] ?? 0)).toEqual([
      'Ida brings the Ogre down.',
      FALL_LINE,
      DROP_LINE,
      'You gain 150 experience.',
      'You gain 50 gold.',
    ]);
  });

  it('splits three ways as 100 experience each and 34, 33 and 33 gold, the remainder to the killer', async () => {
    const running = await start();
    const leader = await inHollow(running, 'Kai');
    const second = await inHollow(running, 'Lia');
    const killer = await inHollow(running, 'Max');
    form(running, [leader, second, killer]);
    const marks = [mark(leader), mark(second), mark(killer)];

    fellOgre(running, [killer], HIGH);

    expect(killLines(killer, marks[2] ?? 0).slice(-2)).toEqual([
      'You gain 100 experience.',
      'You gain 34 gold.',
    ]);
    expect(killLines(leader, marks[0] ?? 0).slice(-2)).toEqual([
      'You gain 100 experience.',
      'You gain 33 gold.',
    ]);
    expect(killLines(second, marks[1] ?? 0).slice(-2)).toEqual([
      'You gain 100 experience.',
      'You gain 33 gold.',
    ]);
  });

  it('pays an ungrouped player fighting beside a party nothing', async () => {
    const running = await start();
    const killer = await inHollow(running, 'Noa');
    const stranger = await inHollow(running, 'Oz');
    const from = mark(stranger);

    fellOgre(running, [killer], HIGH);

    expect(lines(stranger, from).filter((line) => REWARD_LINE.test(line))).toEqual([]);
  });
});

describe('the Thighbone Club', () => {
  function clubsIn(running: IRunning): IItemPublic[] {
    return roomOf(running, HOLLOW).items.filter((item) => item.protoId === 'thighbone-club');
  }

  it('is always dropped where the ogre fell, even on the worst loot roll', async () => {
    const running = await start();
    const killer = await inHollow(running, 'Pia');

    fellOgre(running, [killer], HIGH);

    expect(clubsIn(running).map((item) => item.name)).toEqual(['Thighbone Club']);
  });

  it('is not lying in any room before the ogre falls', async () => {
    const running = await start();

    expect(clubsIn(running)).toEqual([]);
    for (const room of ['town-square', 'tavern', 'forest-path', 'dark-cave', 'still-pool', 'bone-passage']) {
      expect(roomOf(running, room).items.filter((item) => item.protoId === 'thighbone-club')).toEqual([]);
    }
  });

  it('can be taken from where it fell and wielded', async () => {
    const running = await start();
    const killer = await inHollow(running, 'Quin');
    fellOgre(running, [killer], HIGH);

    say(killer, 'take club');
    const club = running.engine.getInventory(killer.id)?.[0];
    say(killer, 'equip club');

    expect(club?.protoId).toBe('thighbone-club');
    expect(running.engine.getInventory(killer.id)).toHaveLength(1);
    expect(clubsIn(running)).toEqual([]);
    expect(running.engine.getPlayerValue(killer.id, 'wielding')).toBe(club?.id);
  });

  it.each([
    ['lowest blow', LOW, 10],
    ['highest blow', HIGH, 16],
  ] as const)('hits the ogre for 10 to 16 once wielded: %s deals %i', async (_what, roll, dealt) => {
    const running = await start();
    const player = await inHollow(running, 'Ren');
    created(running.engine, player, 'thighbone-club');
    say(player, 'equip club');
    expect(startFight(player.id, 'ogre', running.engine)).toEqual({ status: 'started' });
    // The player's blow, the draw of whom the ogre hits, then its own blow.
    stubRandom(roll, 0, LOW);

    round(running.engine);

    expect(ogreHealth(running.engine)).toBe(OGRE_HEALTH - dealt);
  });

  it('is refused by the merchant, who neither buys nor sells it', async () => {
    const running = await start();
    const player = await running.join('Rey');
    const club = created(running.engine, player, 'thighbone-club');
    expect(running.engine.setPlayerValue(player.id, 'gold', 100)).toEqual({ status: 'set' });
    const from = mark(player);

    say(player, 'sell club');
    say(player, 'buy club');

    expect(lines(player, from)).toEqual([
      'The Old Merchant will not buy the Thighbone Club.',
      expect.stringContaining("The Old Merchant sells nothing called 'club'."),
    ]);
    expect(running.engine.getInventory(player.id)?.map((item) => item.id)).toEqual([club.id]);
    expect(running.engine.getPlayerValue(player.id, 'gold')).toBe(100);
  });
});

describe('the return of the ogre', () => {
  // Defeated on the round at pulse ROUND_PULSES, so it is due 1200 pulses later.
  const STILL_OUT_AT = ROUND_PULSES + 1199;
  const BACK_AT = ROUND_PULSES + 1200;

  it('is still gone 1199 pulses after its defeat and back on the 1200th, in the hollow at full health', async () => {
    const running = await start();
    const killer = await inHollow(running, 'Sol');
    fellOgre(running, [killer], HIGH);

    world.onPulse?.(ROUND_PULSES + 1, running.engine);
    world.onPulse?.(RETURN_PULSES + ROUND_PULSES, running.engine);
    world.onPulse?.(STILL_OUT_AT, running.engine);

    expect(running.engine.getCharacterRoomId('ogre')).toBeUndefined();
    expect(roomOf(running, HOLLOW).enemies).toEqual([]);

    world.onPulse?.(BACK_AT, running.engine);

    expect(running.engine.getCharacterRoomId('ogre')).toBe(HOLLOW);
    expect(roomOf(running, HOLLOW).enemies.map((enemy) => enemy.id)).toEqual(['ogre']);
    expect(ogreHealth(running.engine)).toBe(OGRE_HEALTH);
  });

  it('comes back with its own line to the hollow in place of the plain one', async () => {
    const running = await start();
    const killer = await inHollow(running, 'Tia');
    fellOgre(running, [killer], HIGH);
    const from = mark(killer);

    world.onPulse?.(STILL_OUT_AT, running.engine);
    expect(lines(killer, from)).not.toContain(RETURN_LINE);

    world.onPulse?.(BACK_AT, running.engine);

    expect(lines(killer, from).filter((line) => line.includes('back'))).toEqual([RETURN_LINE]);
    expect(lines(killer, from)).not.toContain('The Ogre is back.');
  });

  it('keeps the ordinary 240 pulses for a goblin in the cave', async () => {
    const running = await start();
    const player = await running.join('Uma');
    say(player, 'east');
    say(player, 'northeast');
    expect(running.engine.setCharacterValue('goblin', 'health', 4)).toEqual({ status: 'set' });
    expect(startFight(player.id, 'goblin', running.engine)).toEqual({ status: 'started' });
    stubRandom(LOW, 0);
    round(running.engine);
    vi.mocked(Math.random).mockRestore();
    const from = mark(player);

    world.onPulse?.(ROUND_PULSES + RETURN_PULSES - 1, running.engine);
    expect(running.engine.getCharacterRoomId('goblin')).toBeUndefined();

    world.onPulse?.(ROUND_PULSES + RETURN_PULSES, running.engine);

    expect(running.engine.getCharacterRoomId('goblin')).toBe('dark-cave');
    expect(lines(player, from)).toContain('The Goblin is back.');
  });

  it('keeps the ordinary 240 pulses for a cave rat on the forest path', async () => {
    const running = await start();
    const player = await running.join('Val');
    say(player, 'east');
    expect(running.engine.getPlayerRoomId(player.id)).toBe('forest-path');
    expect(startFight(player.id, 'cave-rat', running.engine)).toEqual({ status: 'started' });
    stubRandom(HIGH, 0);
    round(running.engine);
    vi.mocked(Math.random).mockRestore();
    expect(running.engine.getCharacterRoomId('cave-rat')).toBeUndefined();
    const from = mark(player);

    world.onPulse?.(ROUND_PULSES + RETURN_PULSES - 1, running.engine);
    expect(running.engine.getCharacterRoomId('cave-rat')).toBeUndefined();

    world.onPulse?.(ROUND_PULSES + RETURN_PULSES, running.engine);

    expect(running.engine.getCharacterRoomId('cave-rat')).toBe('forest-path');
    expect(lines(player, from)).toContain('The Cave Rat is back.');
  });
});

describe('returnPulsesOf', () => {
  const base: IEnemyDef = { id: 'x', name: 'X', room: 'town-square', health: 1, damage: 1 };

  function withPulses(value: unknown): IEnemyDef {
    return { ...base, returnPulses: value } as IEnemyDef;
  }

  it('reads a positive whole number of pulses as written', () => {
    expect(returnPulsesOf(withPulses(1200))).toBe(1200);
    expect(returnPulsesOf(withPulses(1))).toBe(1);
  });

  it.each([
    ['zero', 0],
    ['negative', -1],
    ['fractional', 1.5],
    ['NaN', Number.NaN],
    ['infinite', Number.POSITIVE_INFINITY],
    ['a string', '1200'],
    ['null', null],
  ] as const)('falls back to the default for %s', (_what, value) => {
    expect(returnPulsesOf(withPulses(value))).toBe(RETURN_PULSES);
  });

  it('falls back to the default when the field is missing', () => {
    expect(returnPulsesOf(base)).toBe(RETURN_PULSES);
    expect(RETURN_PULSES).toBe(240);
  });
});

describe('what a party changes about the ogre', () => {
  // Level 5 is 500 experience and 140 health, and the iron sword hits 8 to 13.
  // Math.random is stubbed with values that make every roll the middle of its
  // range, so the fight is arithmetic and not luck: a blow of the sword is 11
  // and a blow of the ogre is 18.
  async function fighter(running: IRunning, username: string): Promise<IPlayer> {
    const player = await inHollow(running, username);
    expect(running.engine.setPlayerValue(player.id, 'experience', 500)).toEqual({ status: 'set' });
    setVitals(running.engine, player, 140, 140);
    created(running.engine, player, 'iron-sword');
    say(player, 'equip sword');
    expect(running.engine.getPlayerValue(player.id, 'wielding')).toBeDefined();
    expect(startFight(player.id, 'ogre', running.engine)).toEqual({ status: 'started' });
    return player;
  }

  it('defeats a lone level-5 player with an iron sword before the ogre is half spent', async () => {
    const running = await start();
    const player = await fighter(running, 'Wes');
    // One striker, so the draw of whom the ogre hits is always that player.
    vi.spyOn(Math, 'random').mockImplementation(() => 0.5);

    // 18 a blow against 140 health is 8 blows, so the eighth round is the last.
    for (let pulse = 1; pulse <= 8; pulse += 1) {
      expect(running.engine.getPlayerRoomId(player.id)).toBe(HOLLOW);
      round(running.engine, ROUND_PULSES * pulse);
    }

    expect(running.engine.getPlayerRoomId(player.id)).not.toBe(HOLLOW);
    expect(running.engine.getCharacterRoomId('ogre')).toBe(HOLLOW);
    expect(ogreHealth(running.engine)).toBe(OGRE_HEALTH - 8 * 11);
    expect(Number(ogreHealth(running.engine))).toBeGreaterThan(OGRE_HEALTH / 2);
  });

  it('is brought down by two such players together, each surviving', async () => {
    const running = await start();
    const first = await fighter(running, 'Xan');
    const second = await fighter(running, 'Yve');
    // A round draws four times: the first player's blow, the second's, whom the
    // ogre hits, then its own blow. A constant 0.5 would pick the second player
    // every time, so the third draw alternates between the lower half, which
    // picks the first, and the upper, which picks the second. The other three
    // draws stay in the middle of their ranges.
    stubCycle(0.5, 0.5, 0.25, 0.5, 0.5, 0.5, 0.75, 0.5);

    // 22 a round against 220 is 10 rounds, and the ogre strikes on the first 9.
    for (let pulse = 1; pulse <= 9; pulse += 1) {
      round(running.engine, ROUND_PULSES * pulse);
    }

    // Nine blows of 18, five on the first and four on the second, against 140
    // apiece: the ogre has a round left and neither of them is near the floor.
    expect(healthOf(running.engine, first)).toBe(140 - 5 * 18);
    expect(healthOf(running.engine, second)).toBe(140 - 4 * 18);
    expect(ogreHealth(running.engine)).toBe(OGRE_HEALTH - 9 * 22);

    round(running.engine, ROUND_PULSES * 10);

    expect(running.engine.getCharacterRoomId('ogre')).toBeUndefined();
    expect(running.engine.getPlayerRoomId(first.id)).toBe(HOLLOW);
    expect(running.engine.getPlayerRoomId(second.id)).toBe(HOLLOW);
    expect(healthOf(running.engine, first)).toBeGreaterThan(0);
    expect(healthOf(running.engine, second)).toBeGreaterThan(0);
  });
});
