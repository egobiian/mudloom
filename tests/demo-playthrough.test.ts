import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { IStat } from '@mudloom/shared';

import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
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

// The repository's own game/, because what is under test is the demo world
// played from the first login to the boss, the way two people would play it.
const gamePath = join(import.meta.dirname, '..', 'game');

// A pulse period the engine's own timer never reaches, so every round and every
// tick in this file is one the test hands to the world's hook itself.
const IDLE_PULSE_MS = 2_000_000_000;

// What Math.random must return for the low and the high end of a range, and for
// a roll that is always below a loot chance of 1 in 2 or better.
const LOW = 0;
const HIGH = 0.9999;
const FIRST_HALF = 0.25;
const SECOND_HALF = 0.75;

function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

const engines: GameEngine[] = [];
const clients: IMemoryClient[] = [];
const directories: string[] = [];

afterEach(async () => {
  // First, so a stubbed Math.random is never left behind by a failing test.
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

interface IPlayer {
  readonly client: IMemoryClient;
  readonly id: string;
  readonly name: string;
}

interface IRunning {
  readonly engine: GameEngine;
  readonly errors: string[];
  join(username: string): Promise<IPlayer>;
}

async function start(dbPath: string): Promise<IRunning> {
  const errors: string[] = [];
  const logger: ILogger = {
    ...silentLogger,
    error: (message, data) => {
      errors.push(`${message} ${JSON.stringify(data ?? {})}`);
    },
  };
  const transport = new MemoryTransport();
  const engine = new GameEngine({
    name: 'Demo Playthrough Test World',
    gamePath,
    logger,
    stores: makeSqliteStores({ dbPath, logger: silentLogger }),
    transports: [transport],
    pulseMs: IDLE_PULSE_MS,
  });
  engines.push(engine);
  await engine.loadWorld();
  await engine.start();

  return {
    engine,
    errors,
    async join(username) {
      const client = transport.connect();
      clients.push(client);
      client.send({ type: 'player:join', username });
      await settle();
      const welcome = client.received.find((message) => message.type === 'game:welcome');
      if (welcome === undefined || welcome.type !== 'game:welcome') {
        throw new Error('Expected a game:welcome.');
      }
      return { client, id: welcome.data.playerId, name: username };
    },
  };
}

// What the engine stops being, as a player leaves it: their client closed first,
// so nothing is mid-flight, and then the engine itself.
async function shutDown(running: IRunning, players: readonly IPlayer[]): Promise<void> {
  for (const player of players) {
    player.client.close();
  }
  await settle();
  await running.engine.stop();
  vi.restoreAllMocks();
}

// A typed command, and the lines it caused, in the order they were sent.
function say(player: IPlayer, input: string): string[] {
  const from = player.client.received.length;
  player.client.send({ type: 'player:command', input });
  return linesFrom(player, from);
}

function linesFrom(player: IPlayer, from: number): string[] {
  return player.client.received.slice(from).flatMap((message: ServerMessage) =>
    message.type === 'game:output' ? [message.data.content] : [],
  );
}

function mark(player: IPlayer): number {
  return player.client.received.length;
}

function walk(player: IPlayer, ...directions: readonly string[]): void {
  for (const direction of directions) {
    const told = say(player, direction);
    expect(told.filter((line) => line.startsWith('You cannot go'))).toEqual([]);
  }
}

function latestStats(player: IPlayer): IStat[] | undefined {
  return player.client.received
    .flatMap((message: ServerMessage) => (message.type === 'player:stats' ? [message.data] : []))
    .at(-1);
}

function scoreOf(player: IPlayer): string {
  const answer = say(player, 'score').at(-1);
  if (answer === undefined) {
    throw new Error('Expected score to answer.');
  }
  return answer;
}

function carried(running: IRunning, player: IPlayer): string[] {
  return (running.engine.getInventory(player.id) ?? []).map((item) => item.protoId).sort();
}

function where(running: IRunning, player: IPlayer): string | undefined {
  return running.engine.getPlayerRoomId(player.id);
}

function enemiesIn(running: IRunning, roomId: string): string[] {
  return (running.engine.getRoom(roomId)?.enemies ?? []).map((enemy) => enemy.name);
}

function itemsIn(running: IRunning, roomId: string): string[] {
  return (running.engine.getRoom(roomId)?.items ?? []).map((item) => item.name).sort();
}

// The world's clock, which the test turns by hand. Every pulse handed over is a
// multiple of the round, and a round never lands on a tick, so that nobody is
// mended mid-fight and the arithmetic of a fight stays the arithmetic of its
// blows. A tick is asked for by name when time is meant to pass.
interface IClock {
  pulse: number;
}

// One round of combat, with Math.random answering exactly what is listed, in the
// order the round asks. Every draw is accounted for: a round that asks for more
// or fewer than the comment beside it says fails here, instead of passing on a
// stray roll.
function round(running: IRunning, clock: IClock, ...draws: readonly number[]): void {
  do {
    clock.pulse += ROUND_PULSES;
  } while (clock.pulse % TICK_PULSES === 0);

  let drawn = 0;
  vi.spyOn(Math, 'random').mockImplementation(() => {
    const value = draws[drawn];
    drawn += 1;
    if (value === undefined) {
      throw new Error(`Unplanned random draw number ${drawn}.`);
    }
    return value;
  });
  try {
    world.onPulse?.(clock.pulse, running.engine);
  } finally {
    vi.mocked(Math.random).mockRestore();
  }
  expect(drawn).toBe(draws.length);
}

// Time passing without anybody fighting: whole ticks, each of which mends everybody
// by the world's measure.
function pass(running: IRunning, clock: IClock, ticks: number): void {
  for (let tick = 0; tick < ticks; tick += 1) {
    clock.pulse = (Math.floor(clock.pulse / TICK_PULSES) + 1) * TICK_PULSES;
    world.onPulse?.(clock.pulse, running.engine);
  }
}

function dbFile(directory: string): string {
  return join(directory, 'world.db');
}

describe('the demo played from the first login to the boss', () => {
  it('takes two players through the quest, a death, a purchase, a restart and the ogre, and pays them once', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mudloom-demo-playthrough-'));
    directories.push(directory);
    const dbPath = dbFile(directory);
    const clock: IClock = { pulse: 0 };

    // 1. Two players arrive fresh in the town square. ------------------------
    let running = await start(dbPath);
    let ari = await running.join('Ari');
    let bo = await running.join('Bo');

    for (const player of [ari, bo]) {
      expect(where(running, player)).toBe('town-square');
      expect(scoreOf(player)).toBe(
        `${player.name}\nHealth: 100/100\nLevel: 1 (0/50 experience)\nGold: 0\nWielding: nothing`,
      );
      expect(latestStats(player)).toEqual([
        { id: 'health', label: 'Health', value: 100, max: 100 },
        { id: 'level', label: 'Level', value: 1 },
        { id: 'experience', label: 'Experience', value: 0, max: 50 },
        { id: 'gold', label: 'Gold', value: 0 },
      ]);
      expect(carried(running, player)).toEqual([]);
      expect(say(player, 'quest')[0]).toContain('Not taken up.');
    }

    // 2. Both take the job up from the keeper in the tavern. -----------------
    for (const player of [ari, bo]) {
      walk(player, 'north');
      expect(where(running, player)).toBe('tavern');
      const told = say(player, 'interact keeper');
      expect(told).toEqual([expect.stringContaining('Put it down and I will pay you 150 gold')]);
      expect(running.engine.getPlayerValue(player.id, 'quest:hollow')).toBe('accepted');
      expect(say(player, 'quest')[0]).toContain('Taken up.');
      walk(player, 'south');
    }

    // 3. They form a party, and Bo follows Ari. ------------------------------
    expect(say(ari, 'invite Bo')).toEqual(['You invite Bo to join your party.']);
    expect(say(bo, 'accept')).toEqual(['Bo joins the party.']);
    expect(running.engine.getGroup(ari.id)?.members.map((member) => member.username)).toEqual([
      'Ari',
      'Bo',
    ]);
    expect(say(bo, 'follow')).toEqual(["You now follow the party's leader, Ari."]);

    // Bo comes with Ari up the forest path, and on every step after it.
    walk(ari, 'east');
    expect(where(running, ari)).toBe('forest-path');
    expect(where(running, bo)).toBe('forest-path');
    expect(enemiesIn(running, 'forest-path')).toEqual(['Cave Rat', 'Cave Rat']);

    // 4. The cave rats, then the goblin. -------------------------------------
    // Both attack the first rat. A blow of the highest roll is 8, which is the
    // rat's whole health, so Ari, who strikes first, brings it down. The one draw
    // that follows is the loot roll, 0 to fall under the rat's 1 in 6.
    say(ari, 'attack cave rat');
    say(bo, 'attack cave rat');
    let from = [mark(ari), mark(bo)] as const;
    round(running, clock, HIGH, LOW);
    expect(linesFrom(ari, from[0]).filter((line) => /^You gain/.test(line))).toEqual([
      'You gain 3 experience.',
      'You gain 1 gold.',
    ]);
    expect(linesFrom(bo, from[1]).filter((line) => /^You gain/.test(line))).toEqual([
      'You gain 2 experience.',
    ]);
    expect(itemsIn(running, 'forest-path')).toEqual(['Healing Draught']);
    expect(say(ari, 'take draught')).toEqual(['You pick up the Healing Draught.']);

    // Only Bo goes for the second. His blow is 8 again and the loot roll is a
    // high one, so nothing is left behind.
    say(bo, 'attack cave rat');
    from = [mark(ari), mark(bo)];
    round(running, clock, HIGH, HIGH);
    expect(linesFrom(bo, from[1]).filter((line) => /^You gain/.test(line))).toEqual([
      'You gain 3 experience.',
      'You gain 1 gold.',
    ]);
    expect(linesFrom(ari, from[0]).filter((line) => /^You gain/.test(line))).toEqual([
      'You gain 2 experience.',
    ]);
    expect(enemiesIn(running, 'forest-path')).toEqual([]);

    // Into the cave, with the goblin standing in it and the rusty sword on the floor.
    walk(ari, 'northeast');
    expect(where(running, bo)).toBe('dark-cave');
    expect(enemiesIn(running, 'dark-cave')).toEqual(['Goblin']);
    expect(itemsIn(running, 'dark-cave')).toEqual(['Rusty Sword']);

    // Round one draws: Ari's blow, Bo's blow, whom the goblin hits (0 picks the
    // first of the two strikers, Ari) and its own blow, 6 at the top of its
    // range. Round two: Ari's blow finishes it, then the loot roll, which falls
    // under the goblin's 1 in 2.
    say(ari, 'attack goblin');
    say(bo, 'attack goblin');
    round(running, clock, HIGH, HIGH, LOW, HIGH);
    expect(running.engine.getPlayerValue(ari.id, 'vitals')).toEqual({ health: 94, maxHealth: 100 });
    from = [mark(ari), mark(bo)];
    round(running, clock, HIGH, FIRST_HALF);
    expect(linesFrom(ari, from[0]).filter((line) => /^You gain/.test(line))).toEqual([
      'You gain 10 experience.',
      'You gain 3 gold.',
    ]);
    expect(linesFrom(bo, from[1]).filter((line) => /^You gain/.test(line))).toEqual([
      'You gain 10 experience.',
      'You gain 2 gold.',
    ]);
    expect(itemsIn(running, 'dark-cave')).toEqual(['Healing Draught', 'Rusty Sword']);

    // Bo takes the draught, and Ari the sword and puts it in his hand.
    expect(say(bo, 'take draught')).toEqual(['You pick up the Healing Draught.']);
    expect(say(ari, 'take sword')).toEqual(['You pick up the Rusty Sword.']);
    expect(say(ari, 'equip sword')).toEqual(['You take up the Rusty Sword.']);
    expect(itemsIn(running, 'dark-cave')).toEqual([]);
    expect(carried(running, ari)).toEqual(['healing-draught', 'rusty-sword']);
    expect(carried(running, bo)).toEqual(['healing-draught']);

    // 5. The pool, and the two crawlers. -------------------------------------
    // Ari now hits 6 to 10, Bo's bare hands 4 to 8. At the top of both a round of
    // theirs is 18 against a crawler's 30. Round one draws: Ari's blow, Bo's
    // blow, whom it hits (Ari) and its blow, 4 at the bottom of its range. Round
    // two: Ari's blow leaves it with 2, Bo's finishes it, and the loot roll is a
    // high one. Nobody is left for it to hit, so it draws nothing more.
    walk(ari, 'northeast');
    expect(where(running, bo)).toBe('still-pool');
    expect(enemiesIn(running, 'still-pool')).toEqual(['Blind Crawler', 'Blind Crawler']);
    for (let crawler = 0; crawler < 2; crawler += 1) {
      say(ari, 'attack blind crawler');
      say(bo, 'attack blind crawler');
      round(running, clock, HIGH, HIGH, LOW, LOW);
      round(running, clock, HIGH, HIGH, HIGH);
    }
    expect(enemiesIn(running, 'still-pool')).toEqual([]);
    expect(running.engine.getPlayerValue(ari.id, 'vitals')).toEqual({ health: 86, maxHealth: 100 });
    expect(running.engine.getPlayerValue(ari.id, 'experience')).toBe(45);
    expect(running.engine.getPlayerValue(bo.id, 'experience')).toBe(45);
    expect(running.engine.getPlayerValue(ari.id, 'gold')).toBe(8);
    expect(running.engine.getPlayerValue(bo.id, 'gold')).toBe(7);

    // 6. A death. ------------------------------------------------------------
    // Into the passage, where a ghoul stands. Bo takes it on alone with his bare
    // hands while Ari looks on. Each round draws Bo's blow (the lowest, 4), whom
    // the ghoul hits (there is only one to choose from) and its blow, 12 at the
    // top of its range. Nine of them are 108 against Bo's 100, so he goes down
    // on the ninth, with the ghoul still on its feet at 45 - 9 * 4 = 9.
    walk(ari, 'east');
    expect(where(running, bo)).toBe('bone-passage');
    expect(enemiesIn(running, 'bone-passage')).toEqual(['Ghoul']);
    say(bo, 'attack ghoul');
    const watched = mark(ari);
    const fallen = mark(bo);
    for (let blow = 1; blow <= 8; blow += 1) {
      round(running, clock, LOW, LOW, HIGH);
      expect(where(running, bo)).toBe('bone-passage');
      expect(running.engine.getPlayerValue(bo.id, 'vitals')).toEqual({
        health: 100 - 12 * blow,
        maxHealth: 100,
      });
    }
    round(running, clock, LOW, LOW, HIGH);

    expect(linesFrom(bo, fallen)).toContain('The Ghoul knocks you down. You come to, hurt but alive.');
    expect(linesFrom(ari, watched)).toContain('The Ghoul knocks Bo down.');
    expect(where(running, bo)).toBe('town-square');
    expect(running.engine.getPlayerValue(bo.id, 'vitals')).toEqual({ health: 50, maxHealth: 100 });
    expect(latestStats(bo)?.[0]).toEqual({ id: 'health', label: 'Health', value: 50, max: 100 });
    expect(running.engine.getCharacterValue('ghoul', 'health')).toBe(9);
    expect(where(running, ari)).toBe('bone-passage');

    // Ari is alone with the wounded ghoul and his sword. His blow, the highest,
    // is 10 against its 9, and the loot roll is a high one. Bo is in another room,
    // so the whole of the ghoul's 55 experience and 8 gold is Ari's.
    say(ari, 'attack ghoul');
    from = [mark(ari), mark(bo)];
    round(running, clock, HIGH, HIGH);
    expect(linesFrom(ari, from[0]).filter((line) => /^You (gain|reach)/.test(line))).toEqual([
      'You gain 55 experience.',
      'You reach level 2.',
      'You gain 8 gold.',
    ]);
    expect(linesFrom(bo, from[1]).filter((line) => /^You gain/.test(line))).toEqual([]);
    expect(running.engine.getPlayerValue(bo.id, 'recovering')).not.toBe(true);

    // 7. Back to the square, with 16 gold and a draught to buy. --------------
    walk(ari, 'west', 'southwest', 'southwest', 'west');
    expect(where(running, ari)).toBe('town-square');
    expect(running.engine.getPlayerValue(ari.id, 'gold')).toBe(16);
    expect(say(ari, 'list')[0]).toContain('Healing Draught: 12 gold');
    expect(say(ari, 'buy iron sword')).toEqual(['The Iron Sword costs 60 gold, and you have 16.']);
    expect(say(ari, 'buy draught')).toEqual(['You buy the Healing Draught for 12 gold.']);
    expect(carried(running, ari)).toEqual(['healing-draught', 'healing-draught', 'rusty-sword']);
    expect(running.engine.getPlayerValue(ari.id, 'gold')).toBe(4);

    expect(say(bo, 'use draught')).toEqual([
      'You use up the Healing Draught and recover 25 health. Health: 75/100.',
    ]);
    expect(carried(running, bo)).toEqual([]);

    const ariBefore = scoreOf(ari);
    const boBefore = scoreOf(bo);
    expect(ariBefore).toBe(
      'Ari\nHealth: 96/110\nLevel: 2 (100/150 experience)\nGold: 4\nWielding: Rusty Sword',
    );
    expect(boBefore).toBe(
      'Bo\nHealth: 75/100\nLevel: 1 (45/50 experience)\nGold: 7\nWielding: nothing',
    );
    const sword = running.engine.getPlayerValue(ari.id, 'wielding');
    expect(sword).toEqual(expect.any(String));
    expect(running.errors).toEqual([]);

    // 8. The engine is stopped and another started on the same file. ---------
    const ids = [ari.id, bo.id];
    await shutDown(running, [ari, bo]);

    running = await start(dbPath);
    ari = await running.join('Ari');
    bo = await running.join('Bo');

    expect([ari.id, bo.id]).toEqual(ids);
    expect(scoreOf(ari)).toBe(ariBefore);
    expect(scoreOf(bo)).toBe(boBefore);
    expect(latestStats(ari)).toEqual([
      { id: 'health', label: 'Health', value: 96, max: 110 },
      { id: 'level', label: 'Level', value: 2 },
      { id: 'experience', label: 'Experience', value: 100, max: 150 },
      { id: 'gold', label: 'Gold', value: 4 },
    ]);
    expect(where(running, ari)).toBe('town-square');
    expect(where(running, bo)).toBe('town-square');
    expect(carried(running, ari)).toEqual(['healing-draught', 'healing-draught', 'rusty-sword']);
    expect(carried(running, bo)).toEqual([]);
    expect(running.engine.getPlayerValue(ari.id, 'wielding')).toBe(sword);
    for (const player of [ari, bo]) {
      expect(running.engine.getPlayerValue(player.id, 'quest:hollow')).toBe('accepted');
      expect(say(player, 'quest')[0]).toContain('Taken up.');
    }
    // The sword was picked up before the stop, and seeding the world again did
    // not lay another where it had been.
    expect(itemsIn(running, 'dark-cave')).toEqual([]);
    // A party lives in memory and does not outlast the engine that held it.
    expect(running.engine.getGroup(ari.id)).toBeUndefined();
    expect(running.engine.getGroup(bo.id)).toBeUndefined();
    expect(say(bo, 'follow')).toEqual(['You are not in a party.']);

    // Formed again, and a few ticks go by, which mend both of them: Bo's 75 to
    // his full 100, and Ari's 96 up to the 110 his level allows.
    expect(say(ari, 'invite Bo')).toEqual(['You invite Bo to join your party.']);
    expect(say(bo, 'accept')).toEqual(['Bo joins the party.']);
    expect(say(bo, 'follow')).toEqual(["You now follow the party's leader, Ari."]);
    pass(running, clock, 5);
    expect(running.engine.getPlayerValue(ari.id, 'vitals')).toEqual({ health: 110, maxHealth: 110 });
    expect(running.engine.getPlayerValue(bo.id, 'vitals')).toEqual({ health: 100, maxHealth: 100 });

    // 9. Down to the hollow, together. ---------------------------------------
    walk(ari, 'east', 'northeast', 'northeast', 'east', 'north');
    expect(where(running, ari)).toBe('great-hollow');
    expect(where(running, bo)).toBe('great-hollow');
    expect(enemiesIn(running, 'great-hollow')).toEqual(['Ogre']);

    // A round draws Ari's blow (10, the top of the sword's range), Bo's blow (8,
    // the top of his hands'), whom the ogre hits and its own blow, 12 at the
    // bottom of its range. The third draw alternates between the lower half,
    // which picks Ari, and the upper, which picks Bo. 18 a round against 220 is
    // 13 rounds, and the ogre strikes in the first 12 of them, six times each.
    say(ari, 'attack ogre');
    say(bo, 'attack ogre');
    for (let blows = 1; blows <= 6; blows += 1) {
      round(running, clock, HIGH, HIGH, FIRST_HALF, LOW);
      round(running, clock, HIGH, HIGH, SECOND_HALF, LOW);
      expect(running.engine.getPlayerValue(ari.id, 'vitals')).toEqual({
        health: 110 - 12 * blows,
        maxHealth: 110,
      });
      expect(running.engine.getPlayerValue(bo.id, 'vitals')).toEqual({
        health: 100 - 12 * blows,
        maxHealth: 100,
      });
    }
    expect(running.engine.getCharacterValue('ogre', 'health')).toBe(220 - 12 * 18);

    // The thirteenth: Ari's blow finishes it, and the loot roll falls under the
    // club's chance of 1, as every roll does.
    from = [mark(ari), mark(bo)];
    round(running, clock, HIGH, HIGH);
    expect(running.engine.getCharacterRoomId('ogre')).toBeUndefined();
    for (const [player, start] of [
      [ari, from[0]],
      [bo, from[1]],
    ] as const) {
      const told = linesFrom(player, start);
      expect(told).toEqual(
        expect.arrayContaining([
          'You gain 150 experience.',
          'You reach level 3.',
          'You gain 50 gold.',
          'The Ogre will trouble the cave no longer. The tavern will want to hear it from you.',
          'Something rolls free where the Ogre fell: the Thighbone Club.',
        ]),
      );
      expect(running.engine.getPlayerValue(player.id, 'quest:hollow')).toBe('slain');
      expect(say(player, 'quest')[0]).toContain('The Ogre is dead.');
    }
    expect(itemsIn(running, 'great-hollow')).toEqual(['Thighbone Club']);
    expect(running.engine.getPlayerValue(ari.id, 'experience')).toBe(250);
    expect(running.engine.getPlayerValue(bo.id, 'experience')).toBe(195);
    expect(running.engine.getPlayerValue(ari.id, 'gold')).toBe(54);
    expect(running.engine.getPlayerValue(bo.id, 'gold')).toBe(57);

    // Bo takes the club and wields it.
    expect(say(bo, 'take club')).toEqual(['You pick up the Thighbone Club.']);
    expect(say(bo, 'equip club')).toEqual(['You take up the Thighbone Club.']);
    expect(itemsIn(running, 'great-hollow')).toEqual([]);

    // 10. Back to the tavern, and the reward, once each. ---------------------
    walk(ari, 'south', 'west', 'southwest', 'southwest', 'west', 'north');
    expect(where(running, ari)).toBe('tavern');
    expect(where(running, bo)).toBe('tavern');

    for (const player of [ari, bo]) {
      const paid = say(player, 'interact keeper');
      expect(paid).toEqual([
        expect.stringContaining('this is what I promised'),
        'You gain 200 experience.',
        'You reach level 4.',
        'You gain 150 gold.',
      ]);
      expect(running.engine.getPlayerValue(player.id, 'quest:hollow')).toBe('rewarded');
    }
    for (const player of [ari, bo]) {
      const again = say(player, 'interact keeper');
      expect(again).toEqual([expect.stringContaining('You have been paid')]);
      expect(say(player, 'quest')[0]).toContain('Done. The Ogre is dead and you have been paid for it.');
    }

    // 11. How they stand at the end. -----------------------------------------
    expect(scoreOf(ari)).toBe(
      'Ari\nHealth: 58/130\nLevel: 4 (450/500 experience)\nGold: 204\nWielding: Rusty Sword',
    );
    expect(scoreOf(bo)).toBe(
      'Bo\nHealth: 58/130\nLevel: 4 (395/500 experience)\nGold: 207\nWielding: Thighbone Club',
    );
    expect(latestStats(ari)).toEqual([
      { id: 'health', label: 'Health', value: 58, max: 130 },
      { id: 'level', label: 'Level', value: 4 },
      { id: 'experience', label: 'Experience', value: 450, max: 500 },
      { id: 'gold', label: 'Gold', value: 204 },
    ]);
    expect(latestStats(bo)).toEqual([
      { id: 'health', label: 'Health', value: 58, max: 130 },
      { id: 'level', label: 'Level', value: 4 },
      { id: 'experience', label: 'Experience', value: 395, max: 500 },
      { id: 'gold', label: 'Gold', value: 207 },
    ]);
    expect(carried(running, ari)).toEqual(['healing-draught', 'healing-draught', 'rusty-sword']);
    expect(carried(running, bo)).toEqual(['thighbone-club']);
    expect(running.errors).toEqual([]);
  }, 30_000);
});
