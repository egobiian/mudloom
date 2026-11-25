import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { IStat, JsonValue } from '@mudloom/shared';

import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type { IStores } from '../packages/server/src/persistence/stores.ts';
import type { ServerMessage } from '../packages/server/src/net/transport.ts';
import {
  grantExperience,
  HEALTH_PER_LEVEL,
  levelFor,
  MAX_LEVEL,
  nextThreshold,
  rewardRecipients,
  splitReward,
  statsFor,
} from '../game/behaviour/progression.ts';
import { ROUND_PULSES } from '../game/behaviour/rhythm.ts';
import world from '../game/world.ts';
import { makeSqliteStores } from '../storage/src/index.ts';
import { MemoryTransport } from '../transports/memory/index.ts';
import type { IMemoryClient } from '../transports/memory/index.ts';

const silentLogger: ILogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

// The repository's own game/, because what is under test is the demo world's
// progression: the level curve, what a kill is worth and what a join does with a
// stored value it cannot read.
const gamePath = join(import.meta.dirname, '..', 'game');

// A pulse period the engine's own timer never reaches, so every round in this
// file is one the test hands to the world's hook itself.
const IDLE_PULSE_MS = 2_000_000_000;

// Math.random at the low end of every range, which is also what a spent stub
// returns: the player's blow lands for its minimum and every drop roll wins.
const LOW = 0;

// Written out by hand and not imported, so a change to the table in the world
// cannot make this suite agree with itself.
const THRESHOLDS = [0, 50, 150, 300, 500, 750, 1050, 1400, 1800, 2250];

const GOBLIN_REWARD = 20;
const GAIN_LINE = `You gain ${GOBLIN_REWARD} experience.`;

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

interface IRunning {
  readonly engine: GameEngine;
  join(username: string, resumeId?: string): Promise<IMemoryClient>;
}

async function start(
  stores?: IStores,
  logger: ILogger = silentLogger,
  reconnectGracePulses?: number,
): Promise<IRunning> {
  const transport = new MemoryTransport();
  const engine = new GameEngine({
    name: 'Demo Progression Test World',
    gamePath,
    logger,
    stores: stores ?? makeSqliteStores({ dbPath: ':memory:', logger: silentLogger }),
    transports: [transport],
    pulseMs: IDLE_PULSE_MS,
    ...(reconnectGracePulses === undefined ? {} : { reconnectGracePulses }),
  });
  engines.push(engine);
  await engine.loadWorld();
  await engine.start();

  return {
    engine,
    async join(username, resumeId) {
      const client = transport.connect();
      clients.push(client);
      client.send(
        resumeId === undefined
          ? { type: 'player:join', username }
          : { type: 'player:join', username, resumeId },
      );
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

function outputs(client: IMemoryClient, mark = 0): Array<{ type: string; content: string }> {
  return client.received.slice(mark).flatMap((message: ServerMessage) =>
    message.type === 'game:output' ? [message.data] : [],
  );
}

function lines(client: IMemoryClient, mark = 0): string[] {
  return outputs(client, mark).map((output) => output.content);
}

function statLists(client: IMemoryClient): IStat[][] {
  return client.received.flatMap((message: ServerMessage) =>
    message.type === 'player:stats' ? [message.data] : [],
  );
}

function latestStats(client: IMemoryClient): IStat[] | undefined {
  return statLists(client).at(-1);
}

function scoreOf(client: IMemoryClient): string | undefined {
  const mark = client.received.length;
  say(client, 'score');
  return outputs(client, mark).at(-1)?.content;
}

function round(engine: GameEngine): void {
  world.onPulse?.(ROUND_PULSES, engine);
}

function stubRandom(): void {
  vi.spyOn(Math, 'random').mockImplementation(() => LOW);
}

async function enterCave(running: IRunning, username: string): Promise<IPlayer> {
  const client = await running.join(username);
  const id = welcomeId(client);
  say(client, 'east');
  say(client, 'northeast');
  expect(running.engine.getPlayerRoomId(id)).toBe('dark-cave');
  return { client, id };
}

// The goblin one blow from zero and the player's blow set to land, so the round
// that follows is the kill and nothing else.
function fellGoblin(running: IRunning, player: IPlayer): void {
  expect(running.engine.setCharacterValue('goblin', 'health', 4)).toEqual({ status: 'set' });
  say(player.client, 'attack goblin');
  stubRandom();
  round(running.engine);
}

function setExperience(engine: GameEngine, playerId: string, value: number | string): void {
  expect(engine.setPlayerValue(playerId, 'experience', value)).toEqual({ status: 'set' });
}

function storedVitals(engine: GameEngine, playerId: string): unknown {
  return engine.getPlayerValue(playerId, 'vitals');
}

describe('the level curve', () => {
  it('has ten levels', () => {
    expect(MAX_LEVEL).toBe(10);
    expect(HEALTH_PER_LEVEL).toBe(10);
  });

  it.each(THRESHOLDS.map((threshold, index) => [threshold, index + 1] as const))(
    'puts %i experience at level %i, and one less at the level below',
    (threshold, level) => {
      expect(levelFor(threshold)).toBe(level);
      if (threshold > 0) {
        expect(levelFor(threshold - 1)).toBe(level - 1);
      }
    },
  );

  it('keeps a player at the top level however far past the last threshold they are', () => {
    expect(levelFor(2250)).toBe(10);
    expect(levelFor(2251)).toBe(10);
    expect(levelFor(1_000_000)).toBe(10);
  });

  it('starts every newcomer at level 1', () => {
    expect(levelFor(0)).toBe(1);
    expect(levelFor(49)).toBe(1);
  });

  it.each(THRESHOLDS.slice(1).map((threshold, index) => [index + 1, threshold] as const))(
    'says level %i is left at %i experience',
    (level, threshold) => {
      expect(nextThreshold(level)).toBe(threshold);
    },
  );

  it('has no next threshold at the last level', () => {
    expect(nextThreshold(10)).toBeUndefined();
  });
});

describe('the stats of a player', () => {
  const FULL = { health: 100, maxHealth: 100 };

  it('lists health, level, experience and gold, in that order, with experience counting towards the next level', () => {
    expect(statsFor(FULL, 75, 12)).toEqual([
      { id: 'health', label: 'Health', value: 100, max: 100 },
      { id: 'level', label: 'Level', value: 2 },
      { id: 'experience', label: 'Experience', value: 75, max: 150 },
      { id: 'gold', label: 'Gold', value: 12 },
    ]);
  });

  it('gives the experience of level 10 no maximum, and not even an undefined one', () => {
    const stats = statsFor({ health: 190, maxHealth: 190 }, 2300, 0);

    expect(stats).toEqual([
      { id: 'health', label: 'Health', value: 190, max: 190 },
      { id: 'level', label: 'Level', value: 10 },
      { id: 'experience', label: 'Experience', value: 2300 },
      { id: 'gold', label: 'Gold', value: 0 },
    ]);
    expect(stats[2]).not.toHaveProperty('max');
    expect(stats[3]).not.toHaveProperty('max');
  });

  it('lists only what can be read: no health for an unreadable body, no level for unreadable experience, no gold for an unreadable purse', () => {
    expect(statsFor(undefined, 0, 0).map((stat) => stat.id)).toEqual(['level', 'experience', 'gold']);
    expect(statsFor(FULL, undefined, 0).map((stat) => stat.id)).toEqual(['health', 'gold']);
    expect(statsFor(FULL, 0, undefined).map((stat) => stat.id)).toEqual(['health', 'level', 'experience']);
    expect(statsFor(undefined, undefined, undefined)).toEqual([]);
  });
});

describe('a kill', () => {
  it('pays the whole reward to the killer, with the exact line, after the line that says the creature is down', async () => {
    const running = await start();
    const killer = await enterCave(running, 'Ana');
    const mark = killer.client.received.length;

    fellGoblin(running, killer);

    expect(running.engine.getPlayerValue(killer.id, 'experience')).toBe(GOBLIN_REWARD);
    const told = lines(killer.client, mark);
    expect(told.at(-2)).toBe(GAIN_LINE);
    expect(told.at(-1)).toBe('You gain 5 gold.');
    expect(told).toContain('You bring the Goblin down.');
    expect(told.indexOf('You bring the Goblin down.')).toBeLessThan(told.indexOf(GAIN_LINE));
    expect(told.filter((line) => line.startsWith('You reach level'))).toEqual([]);
    expect(
      outputs(killer.client, mark).find((output) => output.content === GAIN_LINE)?.type,
    ).toBe('combat');
  });

  it('publishes the full list afterwards, with the experience counting towards level 2', async () => {
    const running = await start();
    const killer = await enterCave(running, 'Bea');

    fellGoblin(running, killer);

    expect(latestStats(killer.client)).toEqual([
      { id: 'health', label: 'Health', value: 100, max: 100 },
      { id: 'level', label: 'Level', value: 1 },
      { id: 'experience', label: 'Experience', value: GOBLIN_REWARD, max: 50 },
      { id: 'gold', label: 'Gold', value: 5 },
    ]);
  });

  it('pays a cave rat its own, smaller reward', async () => {
    const running = await start();
    const client = await running.join('Cy');
    const id = welcomeId(client);
    say(client, 'east');
    expect(running.engine.getPlayerRoomId(id)).toBe('forest-path');
    expect(running.engine.setCharacterValue('cave-rat', 'health', 1)).toEqual({ status: 'set' });
    say(client, 'attack cave rat');
    stubRandom();
    const mark = client.received.length;

    round(running.engine);

    expect(running.engine.getPlayerValue(id, 'experience')).toBe(5);
    expect(lines(client, mark).slice(-2)).toEqual(['You gain 5 experience.', 'You gain 1 gold.']);
  });

  it('pays nothing to a second player who was fighting the same creature, and tells them nothing', async () => {
    const running = await start();
    const killer = await enterCave(running, 'Dov');
    const bystander = await enterCave(running, 'Eli');
    say(bystander.client, 'attack goblin');
    expect(running.engine.setCharacterValue('goblin', 'health', 4)).toEqual({ status: 'set' });
    say(killer.client, 'attack goblin');
    const marks = [killer.client.received.length, bystander.client.received.length];
    const writes = vi.spyOn(running.engine, 'setPlayerValue');
    stubRandom();

    round(running.engine);

    // The order the two attacked in is not the contract; who landed the blow is.
    const paid = [killer, bystander].filter(
      (player) => running.engine.getPlayerValue(player.id, 'experience') === GOBLIN_REWARD,
    );
    const unpaid = [killer, bystander].filter((player) => player !== paid[0]);
    expect(paid).toHaveLength(1);
    expect(unpaid).toHaveLength(1);
    const loser = unpaid[0];
    const winner = paid[0];
    if (loser === undefined || winner === undefined) {
      throw new Error('Expected one player paid and one not.');
    }
    const loserMark = marks[[killer, bystander].indexOf(loser)] ?? 0;
    const winnerMark = marks[[killer, bystander].indexOf(winner)] ?? 0;
    expect(running.engine.getPlayerValue(loser.id, 'experience')).toBeUndefined();
    expect(lines(loser.client, loserMark).filter((line) => /experience|level/i.test(line))).toEqual(
      [],
    );
    expect(lines(winner.client, winnerMark)).toContain(GAIN_LINE);
    expect(writes.mock.calls.filter((call) => call[0] === loser.id && call[1] === 'experience')).toEqual(
      [],
    );
    expect(statLists(loser.client).at(-1)?.find((stat) => stat.id === 'experience')?.value).toBe(0);
  });

  it('keeps the reward to the killer even when a second player is only standing in the room', async () => {
    const running = await start();
    const killer = await enterCave(running, 'Fay');
    const watcher = await enterCave(running, 'Gil');
    const mark = watcher.client.received.length;

    fellGoblin(running, killer);

    expect(running.engine.getPlayerValue(killer.id, 'experience')).toBe(GOBLIN_REWARD);
    expect(running.engine.getPlayerValue(watcher.id, 'experience')).toBeUndefined();
    expect(lines(watcher.client, mark).filter((line) => /gain|reach level/.test(line))).toEqual([]);
  });

  it('does not write experience for a player when nothing is granted', async () => {
    const running = await start();
    const client = await running.join('Hal');
    const id = welcomeId(client);
    const writes = vi.spyOn(running.engine, 'setPlayerValue');
    const publishes = vi.spyOn(running.engine, 'setPlayerStats');

    for (const amount of [0, -5, 1.5, Number.NaN]) {
      expect(grantExperience(id, amount, running.engine).status).toBe('faulty');
    }

    expect(writes).not.toHaveBeenCalled();
    expect(publishes).not.toHaveBeenCalled();
    expect(running.engine.getPlayerValue(id, 'experience')).toBeUndefined();
  });

  it('leaves an unreadable stored experience exactly as it is, and pays nothing, when a kill would have paid', async () => {
    const running = await start();
    const killer = await enterCave(running, 'Ida');
    setExperience(running.engine, killer.id, 'garbled');
    const mark = killer.client.received.length;
    const writes = vi.spyOn(running.engine, 'setPlayerValue');

    // The round reports the unpaid player to the engine's hook containment by
    // throwing, after the kill itself has been settled.
    expect(() => fellGoblin(running, killer)).toThrow(/Could not reward .*no-experience/);

    expect(running.engine.getCharacterValue('goblin', 'health')).toBe(0);
    expect(running.engine.getPlayerValue(killer.id, 'experience')).toBe('garbled');
    expect(writes.mock.calls.filter((call) => call[1] === 'experience')).toEqual([]);
    expect(lines(killer.client, mark).filter((line) => /experience|reach level/.test(line))).toEqual([]);
    // Gold is paid on its own: an unreadable experience does not hold it back.
    expect(running.engine.getPlayerValue(killer.id, 'gold')).toBe(5);
    expect(lines(killer.client, mark)).toContain('You gain 5 gold.');
  });

  it('answers a player who is gone with no-player, and writes nothing', async () => {
    const running = await start();
    const writes = vi.spyOn(running.engine, 'setPlayerValue');

    expect(grantExperience('nobody', 10, running.engine)).toEqual({ status: 'no-player' });

    expect(writes).not.toHaveBeenCalled();
  });
});

describe('a level-up', () => {
  it('raises the ceiling and the health by 10, says so, and publishes both', async () => {
    const running = await start();
    const killer = await enterCave(running, 'Jo');
    setExperience(running.engine, killer.id, 40);
    const mark = killer.client.received.length;

    fellGoblin(running, killer);

    expect(running.engine.getPlayerValue(killer.id, 'experience')).toBe(60);
    expect(storedVitals(running.engine, killer.id)).toEqual({ health: 110, maxHealth: 110 });
    expect(lines(killer.client, mark).slice(-3)).toEqual([
      GAIN_LINE,
      'You reach level 2.',
      'You gain 5 gold.',
    ]);
    expect(
      outputs(killer.client, mark).find((output) => output.content === 'You reach level 2.')?.type,
    ).toBe('combat');
    expect(latestStats(killer.client)).toEqual([
      { id: 'health', label: 'Health', value: 110, max: 110 },
      { id: 'level', label: 'Level', value: 2 },
      { id: 'experience', label: 'Experience', value: 60, max: 150 },
      { id: 'gold', label: 'Gold', value: 5 },
    ]);
  });

  it('adds the raise to the health a wounded player has, and never heals them to full', async () => {
    const running = await start();
    const killer = await enterCave(running, 'Kit');
    setExperience(running.engine, killer.id, 40);
    expect(
      running.engine.setPlayerValue(killer.id, 'vitals', { health: 70, maxHealth: 100 }),
    ).toEqual({ status: 'set' });

    fellGoblin(running, killer);

    expect(storedVitals(running.engine, killer.id)).toEqual({ health: 80, maxHealth: 110 });
    expect(
      latestStats(killer.client)?.find((stat) => stat.id === 'health'),
    ).toEqual({ id: 'health', label: 'Health', value: 80, max: 110 });
  });

  it('is told to the killer alone', async () => {
    const running = await start();
    const killer = await enterCave(running, 'Lu');
    const watcher = await enterCave(running, 'Mo');
    setExperience(running.engine, killer.id, 40);
    const mark = watcher.client.received.length;

    fellGoblin(running, killer);

    expect(lines(watcher.client, mark).filter((line) => /reach level|experience/.test(line))).toEqual([]);
    expect(
      statLists(watcher.client).at(-1)?.find((stat) => stat.id === 'level')?.value,
    ).toBe(1);
  });

  it('applies several levels at once in one write, and publishes where they landed', async () => {
    const running = await start();
    const client = await running.join('Nia');
    const id = welcomeId(client);
    const writes = vi.spyOn(running.engine, 'setPlayerValue');

    const result = grantExperience(id, 200, running.engine);

    expect(result).toEqual({
      status: 'granted',
      gained: 200,
      experience: 200,
      previousLevel: 1,
      level: 3,
      fault: undefined,
    });
    expect(storedVitals(running.engine, id)).toEqual({ health: 120, maxHealth: 120 });
    expect(writes.mock.calls.filter((call) => call[1] === 'experience')).toHaveLength(1);
    expect(writes.mock.calls.filter((call) => call[1] === 'vitals')).toHaveLength(1);
    expect(latestStats(client)).toEqual([
      { id: 'health', label: 'Health', value: 120, max: 120 },
      { id: 'level', label: 'Level', value: 3 },
      { id: 'experience', label: 'Experience', value: 200, max: 300 },
      { id: 'gold', label: 'Gold', value: 0 },
    ]);
  });

  it('writes no body when the grant crosses no threshold', async () => {
    const running = await start();
    const client = await running.join('Oz');
    const id = welcomeId(client);
    const writes = vi.spyOn(running.engine, 'setPlayerValue');

    const result = grantExperience(id, 49, running.engine);

    expect(result.status).toBe('granted');
    expect(writes.mock.calls.map((call) => call[1])).toEqual(['experience']);
    expect(storedVitals(running.engine, id)).toEqual({ health: 100, maxHealth: 100 });
  });

  it('refuses the whole grant when a level-up has no readable body to raise', async () => {
    const running = await start();
    const client = await running.join('Pax');
    const id = welcomeId(client);
    expect(running.engine.setPlayerValue(id, 'vitals', 'garbled')).toEqual({ status: 'set' });

    expect(grantExperience(id, 60, running.engine)).toEqual({ status: 'no-vitals' });

    expect(running.engine.getPlayerValue(id, 'experience')).toBeUndefined();
    expect(storedVitals(running.engine, id)).toBe('garbled');
  });

  it('shows the last level with no ceiling on the experience, and score without a next threshold', async () => {
    const running = await start();
    const first = await running.join('Quill');
    const id = welcomeId(first);
    setExperience(running.engine, id, 2300);
    expect(
      running.engine.setPlayerValue(id, 'vitals', { health: 190, maxHealth: 190 }),
    ).toEqual({ status: 'set' });
    first.close();
    await settle();

    const second = await running.join('Quill');

    const experience = latestStats(second)?.find((stat) => stat.id === 'experience');
    expect(experience).toEqual({ id: 'experience', label: 'Experience', value: 2300 });
    expect(experience).not.toHaveProperty('max');
    expect(scoreOf(second)).toBe('Quill\nHealth: 190/190\nLevel: 10 (2300 experience)\nGold: 0\nWielding: nothing');
  });
});

describe('score', () => {
  it('prints the level line between health and the weapon, towards the next threshold', async () => {
    const running = await start();
    const client = await running.join('Rae');
    const id = welcomeId(client);
    setExperience(running.engine, id, 75);

    expect(scoreOf(client)).toBe('Rae\nHealth: 100/100\nLevel: 2 (75/150 experience)\nGold: 0\nWielding: nothing');
  });

  it('reads a player with no experience stored as level 1 with nothing earned', async () => {
    const running = await start();
    const client = await running.join('Sol');

    expect(scoreOf(client)).toBe('Sol\nHealth: 100/100\nLevel: 1 (0/50 experience)\nGold: 0\nWielding: nothing');
  });

  it('says there is no readable record, and invents no level, when the stored experience is unreadable', async () => {
    const running = await start();
    const client = await running.join('Tam');
    setExperience(running.engine, welcomeId(client), 'garbled');

    expect(scoreOf(client)).toBe('Tam\nHealth: 100/100\nLevel: no readable record\nGold: 0\nWielding: nothing');
  });

  it.each([[-1], [1.5], [null], [{ level: 3 }]] as const)(
    'refuses %j as experience',
    async (value) => {
      const running = await start();
      const client = await running.join('Una');
      const id = welcomeId(client);
      expect(running.engine.setPlayerValue(id, 'experience', value)).toEqual({ status: 'set' });

      expect(scoreOf(client)).toContain('Level: no readable record');
    },
  );
});

describe('a restart', () => {
  it('keeps experience, level and the raised body, against a file and a second engine', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mudloom-demo-progression-'));
    directories.push(dir);
    const dbPath = join(dir, 'world.db');

    // Stopped before the second engine starts: an engine still running would
    // prove only that memory holds what memory just wrote.
    const first = await start(makeSqliteStores({ dbPath, logger: silentLogger }));
    const player = await enterCave(first, 'Vik');
    setExperience(first.engine, player.id, 40);
    fellGoblin(first, player);
    expect(first.engine.getPlayerValue(player.id, 'experience')).toBe(60);
    player.client.close();
    await settle();
    await first.engine.stop();
    vi.restoreAllMocks();

    const second = await start(makeSqliteStores({ dbPath, logger: silentLogger }));
    const returned = await second.join('Vik');

    expect(welcomeId(returned)).toBe(player.id);
    expect(second.engine.getPlayerValue(player.id, 'experience')).toBe(60);
    expect(storedVitals(second.engine, player.id)).toEqual({ health: 110, maxHealth: 110 });
    expect(latestStats(returned)).toEqual([
      { id: 'health', label: 'Health', value: 110, max: 110 },
      { id: 'level', label: 'Level', value: 2 },
      { id: 'experience', label: 'Experience', value: 60, max: 150 },
      { id: 'gold', label: 'Gold', value: 5 },
    ]);
    expect(scoreOf(returned)).toBe('Vik\nHealth: 110/110\nLevel: 2 (60/150 experience)\nGold: 5\nWielding: nothing');
  });
});

describe('an unreadable stored experience at the join', () => {
  const unreadable: ReadonlyArray<readonly [string, JsonValue]> = [
    ['a string', 'lots'],
    ['a negative number', -3],
    ['a fraction', 2.5],
    ['null', null],
    ['an object', { points: 3 }],
    ['an array', [1, 2]],
  ];

  it.each(unreadable)('is replaced with 0, published as such, and reported by the hook throwing: %s', async (_name, value) => {
    const errors: string[] = [];
    const logger: ILogger = {
      ...silentLogger,
      error: (message, data) => {
        errors.push(`${message} ${JSON.stringify(data ?? {})}`);
      },
    };
    const running = await start(undefined, logger);
    const first = await running.join('Wyn');
    const id = welcomeId(first);
    expect(running.engine.setPlayerValue(id, 'experience', value)).toEqual({ status: 'set' });
    first.close();
    await settle();
    expect(errors).toEqual([]);

    const second = await running.join('Wyn');

    expect(welcomeId(second)).toBe(id);
    expect(running.engine.getPlayerValue(id, 'experience')).toBe(0);
    // The hook published before it threw, so the player is fully set up.
    expect(latestStats(second)).toEqual([
      { id: 'health', label: 'Health', value: 100, max: 100 },
      { id: 'level', label: 'Level', value: 1 },
      { id: 'experience', label: 'Experience', value: 0, max: 50 },
      { id: 'gold', label: 'Gold', value: 0 },
    ]);
    expect(errors.some((line) => line.includes('Replaced unreadable experience'))).toBe(true);
    expect(errors.some((line) => line.includes('unreadable gold'))).toBe(false);
    expect(scoreOf(second)).toBe('Wyn\nHealth: 100/100\nLevel: 1 (0/50 experience)\nGold: 0\nWielding: nothing');
  });

  it('does not report a join where the experience is simply absent or readable', async () => {
    const errors: string[] = [];
    const logger: ILogger = {
      ...silentLogger,
      error: (message) => {
        errors.push(message);
      },
    };
    const running = await start(undefined, logger);
    const first = await running.join('Xan');
    const id = welcomeId(first);
    setExperience(running.engine, id, 120);
    first.close();
    await settle();

    const second = await running.join('Xan');

    expect(errors).toEqual([]);
    expect(running.engine.getPlayerValue(id, 'experience')).toBe(120);
    expect(latestStats(second)?.find((stat) => stat.id === 'level')?.value).toBe(2);
  });
});

describe('what stays on the server', () => {
  it('keeps the creature reward off every projection a client is sent', async () => {
    const running = await start();
    const player = await enterCave(running, 'Yeo');

    const room = running.engine.getRoom('dark-cave');

    expect(JSON.stringify(room?.enemies)).not.toMatch(/experience/i);
    const others = player.client.received.filter(
      (message) => message.type === 'room:update' || message.type === 'character:stats',
    );
    expect(JSON.stringify(others)).not.toMatch(/experience|reward/i);
  });
});

describe('splitReward', () => {
  it('gives a lone killer the whole total', () => {
    expect(splitReward(20, 'a', ['a'])).toEqual([{ playerId: 'a', amount: 20 }]);
    expect(splitReward(20, 'a', [])).toEqual([{ playerId: 'a', amount: 20 }]);
  });

  it('splits evenly when the total divides, killer first', () => {
    expect(splitReward(20, 'a', ['a', 'b'])).toEqual([
      { playerId: 'a', amount: 10 },
      { playerId: 'b', amount: 10 },
    ]);
  });

  it('hands the remainder to the killer: 20 over three is 8, 6 and 6', () => {
    expect(splitReward(20, 'a', ['a', 'b', 'c'])).toEqual([
      { playerId: 'a', amount: 8 },
      { playerId: 'b', amount: 6 },
      { playerId: 'c', amount: 6 },
    ]);
  });

  it('puts the killer first and adds them when the list leaves them out, and counts a repeated name once', () => {
    expect(splitReward(20, 'k', ['b', 'c'])).toEqual([
      { playerId: 'k', amount: 8 },
      { playerId: 'b', amount: 6 },
      { playerId: 'c', amount: 6 },
    ]);
    expect(splitReward(20, 'k', ['b', 'k', 'b'])).toEqual([
      { playerId: 'k', amount: 10 },
      { playerId: 'b', amount: 10 },
    ]);
  });

  it('keeps the killer first and the others in the order given when the killer is not first in the list', () => {
    expect(splitReward(20, 'c', ['a', 'b', 'c']).map((share) => share.playerId)).toEqual([
      'c',
      'a',
      'b',
    ]);
  });

  it('pays out exactly the total, with the killer never short, for a range of totals and sizes', () => {
    for (let total = 1; total <= 60; total += 1) {
      for (let size = 1; size <= 6; size += 1) {
        const ids = Array.from({ length: size }, (_, index) => `p${index}`);
        const shares = splitReward(total, 'p0', ids);
        const paid = shares.reduce((sum, share) => sum + share.amount, 0);
        const part = Math.floor(total / size);

        expect(paid).toBe(total);
        expect(shares[0]?.playerId).toBe('p0');
        expect(shares[0]?.amount).toBe(total - part * (size - 1));
        for (const share of shares.slice(1)) {
          expect(share.amount).toBe(part);
        }
      }
    }
  });

  it('drops a zero share rather than listing it: 5 over four is 2, 1, 1, 1 and 2 over four is the killer alone', () => {
    expect(splitReward(5, 'a', ['a', 'b', 'c', 'd']).map((share) => share.amount)).toEqual([2, 1, 1, 1]);
    expect(splitReward(2, 'a', ['a', 'b', 'c', 'd'])).toEqual([{ playerId: 'a', amount: 2 }]);
    expect(splitReward(1, 'a', ['a', 'b', 'c'])).toEqual([{ playerId: 'a', amount: 1 }]);
    for (const share of splitReward(3, 'a', ['a', 'b', 'c', 'd'])) {
      expect(share.amount).toBeGreaterThan(0);
    }
  });

  it.each([[0], [-1], [-20], [1.5], [Number.NaN], [Infinity], [Number.MAX_VALUE]])(
    'shares out nothing for the invalid total %s',
    (total) => {
      expect(splitReward(total, 'a', ['a', 'b'])).toEqual([]);
    },
  );
});

describe('a kill shared by a party', () => {
  interface IParty {
    readonly groupId: string;
  }

  // The first is the leader and the rest join in the order given, so the
  // group's own member order is the order of the list.
  function form(running: IRunning, players: readonly IPlayer[]): IParty {
    const [leader, ...rest] = players;
    if (leader === undefined) {
      throw new Error('A party needs somebody to lead it.');
    }
    const created = running.engine.createGroup(leader.id);
    if (created.status !== 'created') {
      throw new Error(`Could not create the party: ${created.status}`);
    }
    for (const member of rest) {
      expect(running.engine.joinGroup(member.id, created.group.id).status).toBe('joined');
    }
    return { groupId: created.group.id };
  }

  function experienceWrites(
    writes: ReturnType<typeof vi.spyOn>,
  ): Array<[string, unknown]> {
    return (writes.mock.calls as unknown[][])
      .filter((call) => call[1] === 'experience')
      .map((call) => [String(call[0]), call[2]]);
  }

  function gainLines(player: IPlayer, mark: number): string[] {
    return lines(player.client, mark).filter((line) => /^You gain \d+ experience\.$/.test(line));
  }

  it('splits the goblin\'s 20 as 10 and 10 between a party of two in the room, each told their own line', async () => {
    const running = await start();
    const killer = await enterCave(running, 'Ada');
    const mate = await enterCave(running, 'Bram');
    form(running, [killer, mate]);
    const marks = [killer.client.received.length, mate.client.received.length];

    fellGoblin(running, killer);

    expect(running.engine.getPlayerValue(killer.id, 'experience')).toBe(10);
    expect(running.engine.getPlayerValue(mate.id, 'experience')).toBe(10);
    expect(gainLines(killer, marks[0] ?? 0)).toEqual(['You gain 10 experience.']);
    expect(gainLines(mate, marks[1] ?? 0)).toEqual(['You gain 10 experience.']);
    expect(latestStats(mate.client)?.find((stat) => stat.id === 'experience')).toEqual({
      id: 'experience',
      label: 'Experience',
      value: 10,
      max: 50,
    });
  });

  it('pays the killer 8 and two members 6 each when all three are in the room, killer first, then in join order', async () => {
    const running = await start();
    const leader = await enterCave(running, 'Cora');
    const second = await enterCave(running, 'Dax');
    const killer = await enterCave(running, 'Eve');
    form(running, [leader, second, killer]);
    const marks = [leader, second, killer].map((player) => player.client.received.length);
    const writes = vi.spyOn(running.engine, 'setPlayerValue');

    fellGoblin(running, killer);

    expect(running.engine.getPlayerValue(killer.id, 'experience')).toBe(8);
    expect(running.engine.getPlayerValue(leader.id, 'experience')).toBe(6);
    expect(running.engine.getPlayerValue(second.id, 'experience')).toBe(6);
    expect(experienceWrites(writes)).toEqual([
      [killer.id, 8],
      [leader.id, 6],
      [second.id, 6],
    ]);
    expect(gainLines(leader, marks[0] ?? 0)).toEqual(['You gain 6 experience.']);
    expect(gainLines(second, marks[1] ?? 0)).toEqual(['You gain 6 experience.']);
    expect(gainLines(killer, marks[2] ?? 0)).toEqual(['You gain 8 experience.']);
  });

  it('pays a member in another room nothing: no write, no line, no change to what they were told', async () => {
    const running = await start();
    const killer = await enterCave(running, 'Fynn');
    const mate = await enterCave(running, 'Gwen');
    const away = await running.join('Hugo');
    const awayId = welcomeId(away);
    form(running, [killer, { client: away, id: awayId }, mate]);
    expect(running.engine.getPlayerRoomId(awayId)).not.toBe('dark-cave');
    const awayMark = away.received.length;
    const mateMark = mate.client.received.length;
    const writes = vi.spyOn(running.engine, 'setPlayerValue');

    fellGoblin(running, killer);

    // Two recipients, so 10 each, and the one elsewhere is not counted.
    expect(running.engine.getPlayerValue(killer.id, 'experience')).toBe(10);
    expect(running.engine.getPlayerValue(mate.id, 'experience')).toBe(10);
    expect(running.engine.getPlayerValue(awayId, 'experience')).toBeUndefined();
    expect(experienceWrites(writes).map(([id]) => id)).toEqual([killer.id, mate.id]);
    expect(lines(away, awayMark).filter((line) => /gain|reach level/.test(line))).toEqual([]);
    expect(gainLines(mate, mateMark)).toEqual(['You gain 10 experience.']);
  });

  it('gives a killer whose only party member is elsewhere the whole reward', async () => {
    const running = await start();
    const killer = await enterCave(running, 'Ines');
    const away = await running.join('Jun');
    const awayId = welcomeId(away);
    form(running, [killer, { client: away, id: awayId }]);

    fellGoblin(running, killer);

    expect(running.engine.getPlayerValue(killer.id, 'experience')).toBe(GOBLIN_REWARD);
    expect(running.engine.getPlayerValue(awayId, 'experience')).toBeUndefined();
  });

  it('counts a held member who is still in the room, and pays them their share', async () => {
    const running = await start(undefined, silentLogger, 1000);
    const killer = await enterCave(running, 'Kai');
    const held = await enterCave(running, 'Lena');
    form(running, [killer, held]);
    held.client.close();
    await settle();
    expect(running.engine.getPlayerRoomId(held.id)).toBe('dark-cave');
    expect(running.engine.getGroup(killer.id)?.members.map((member) => member.id)).toContain(held.id);

    fellGoblin(running, killer);

    expect(running.engine.getPlayerValue(killer.id, 'experience')).toBe(10);
    expect(running.engine.getPlayerValue(held.id, 'experience')).toBe(10);
  });

  it('pays nothing to an ungrouped player fighting the same goblin beside a party', async () => {
    const running = await start();
    const killer = await enterCave(running, 'Mira');
    const mate = await enterCave(running, 'Nox');
    const outsider = await enterCave(running, 'Oren');
    form(running, [killer, mate]);
    expect(running.engine.setCharacterValue('goblin', 'health', 4)).toEqual({ status: 'set' });
    say(killer.client, 'attack goblin');
    say(outsider.client, 'attack goblin');
    const outsiderMark = outsider.client.received.length;
    const writes = vi.spyOn(running.engine, 'setPlayerValue');
    stubRandom();
    round(running.engine);

    expect(running.engine.getPlayerValue(killer.id, 'experience')).toBe(10);
    expect(running.engine.getPlayerValue(mate.id, 'experience')).toBe(10);
    expect(running.engine.getPlayerValue(outsider.id, 'experience')).toBeUndefined();
    expect(experienceWrites(writes).map(([id]) => id)).not.toContain(outsider.id);
    expect(lines(outsider.client, outsiderMark).filter((line) => /gain|reach level/.test(line))).toEqual(
      [],
    );
  });

  it('pays the party of the player who landed the blow, and not another party fighting beside it', async () => {
    const running = await start();
    const killer = await enterCave(running, 'Pia');
    const mate = await enterCave(running, 'Quin');
    const rival = await enterCave(running, 'Rudo');
    const rivalMate = await enterCave(running, 'Sef');
    form(running, [killer, mate]);
    form(running, [rival, rivalMate]);

    fellGoblin(running, killer);

    expect(running.engine.getPlayerValue(killer.id, 'experience')).toBe(10);
    expect(running.engine.getPlayerValue(mate.id, 'experience')).toBe(10);
    expect(running.engine.getPlayerValue(rival.id, 'experience')).toBeUndefined();
    expect(running.engine.getPlayerValue(rivalMate.id, 'experience')).toBeUndefined();
  });

  it('splits the cave rat\'s 5 over a party of four as 2, 1, 1 and 1', async () => {
    const running = await start();
    const killer = await running.join('Tess');
    const killerPlayer: IPlayer = { client: killer, id: welcomeId(killer) };
    const others: IPlayer[] = [];
    for (const name of ['Ugo', 'Vera', 'Wim']) {
      const client = await running.join(name);
      others.push({ client, id: welcomeId(client) });
    }
    const everyone = [killerPlayer, ...others];
    for (const player of everyone) {
      say(player.client, 'east');
      expect(running.engine.getPlayerRoomId(player.id)).toBe('forest-path');
    }
    form(running, everyone);
    const writes = vi.spyOn(running.engine, 'setPlayerValue');
    expect(running.engine.setCharacterValue('cave-rat', 'health', 1)).toEqual({ status: 'set' });
    say(killer, 'attack cave rat');
    stubRandom();

    round(running.engine);

    expect(everyone.map((player) => running.engine.getPlayerValue(player.id, 'experience'))).toEqual([
      2, 1, 1, 1,
    ]);
    expect(experienceWrites(writes).map(([id]) => id)).toEqual(everyone.map((player) => player.id));
    for (const [index, player] of everyone.entries()) {
      expect(gainLines(player, 0)).toEqual([`You gain ${index === 0 ? 2 : 1} experience.`]);
    }
  });

  it('sends a member their own level line when their share carries them over a threshold, and the others none', async () => {
    const running = await start();
    const killer = await enterCave(running, 'Xio');
    const mate = await enterCave(running, 'Yara');
    form(running, [killer, mate]);
    setExperience(running.engine, mate.id, 45);
    const killerMark = killer.client.received.length;
    const mateMark = mate.client.received.length;

    fellGoblin(running, killer);

    expect(running.engine.getPlayerValue(mate.id, 'experience')).toBe(55);
    expect(storedVitals(running.engine, mate.id)).toEqual({ health: 110, maxHealth: 110 });
    expect(
      lines(mate.client, mateMark).filter((line) => /experience|reach level/.test(line)),
    ).toEqual(['You gain 10 experience.', 'You reach level 2.']);
    expect(latestStats(mate.client)?.find((stat) => stat.id === 'level')?.value).toBe(2);
    expect(lines(killer.client, killerMark).filter((line) => /reach level/.test(line))).toEqual([]);
    expect(storedVitals(running.engine, killer.id)).toEqual({ health: 100, maxHealth: 100 });
  });

  it('leaves the party intact after paying it', async () => {
    const running = await start();
    const killer = await enterCave(running, 'Zed');
    const mate = await enterCave(running, 'Abe');
    const party = form(running, [killer, mate]);

    fellGoblin(running, killer);

    expect(running.engine.getGroup(killer.id)?.id).toBe(party.groupId);
    expect(running.engine.getGroup(killer.id)?.members).toHaveLength(2);
  });
});

describe('rewardRecipients', () => {
  it('names an ungrouped killer alone, and a killer with no room alone', async () => {
    const running = await start();
    const killer = await enterCave(running, 'Bo');

    expect(rewardRecipients(killer.id, 'dark-cave', running.engine)).toEqual([killer.id]);
    expect(rewardRecipients(killer.id, undefined, running.engine)).toEqual([killer.id]);
  });
});
