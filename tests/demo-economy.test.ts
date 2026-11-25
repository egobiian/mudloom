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
import { changeGold } from '../game/behaviour/economy.ts';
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
// economy: how gold is changed, what a kill pays and what a join does with a
// stored purse it cannot read.
const gamePath = join(import.meta.dirname, '..', 'game');

// A pulse period the engine's own timer never reaches, so every round in this
// file is one the test hands to the world's hook itself.
const IDLE_PULSE_MS = 2_000_000_000;

// Math.random at the low end of every range, which is also what a spent stub
// returns: the player's blow lands for its minimum and every drop roll wins.
const LOW = 0;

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

function setGold(engine: GameEngine, playerId: string, value: JsonValue): void {
  expect(engine.setPlayerValue(playerId, 'gold', value)).toEqual({ status: 'set' });
}

function goldOf(engine: GameEngine, playerId: string): JsonValue | undefined {
  return engine.getPlayerValue(playerId, 'gold');
}

function goldStat(client: IMemoryClient): IStat | undefined {
  return latestStats(client)?.find((stat) => stat.id === 'gold');
}

function goldLines(player: IPlayer, mark: number): string[] {
  return lines(player.client, mark).filter((line) => /^You gain \d+ gold\.$/.test(line));
}

function goldWrites(writes: ReturnType<typeof vi.spyOn>): Array<[string, unknown]> {
  return (writes.mock.calls as unknown[][])
    .filter((call) => call[1] === 'gold')
    .map((call) => [String(call[0]), call[2]]);
}

function form(running: IRunning, players: readonly IPlayer[]): void {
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
}

describe('changeGold', () => {
  it('adds a positive delta to a purse that has never held any, stores it and says what it came to', async () => {
    const running = await start();
    const client = await running.join('Ana');
    const id = welcomeId(client);

    expect(changeGold(id, 7, running.engine)).toEqual({
      status: 'changed',
      gold: 7,
      fault: undefined,
    });

    expect(goldOf(running.engine, id)).toBe(7);
  });

  it('adds to what is already stored', async () => {
    const running = await start();
    const client = await running.join('Bea');
    const id = welcomeId(client);
    setGold(running.engine, id, 10);

    expect(changeGold(id, 5, running.engine)).toMatchObject({ status: 'changed', gold: 15 });

    expect(goldOf(running.engine, id)).toBe(15);
  });

  it('takes a negative delta away, down to exactly 0 and no lower', async () => {
    const running = await start();
    const client = await running.join('Cy');
    const id = welcomeId(client);
    setGold(running.engine, id, 12);

    expect(changeGold(id, -5, running.engine)).toMatchObject({ status: 'changed', gold: 7 });
    expect(changeGold(id, -7, running.engine)).toMatchObject({ status: 'changed', gold: 0 });

    expect(goldOf(running.engine, id)).toBe(0);
    expect(goldStat(client)).toEqual({ id: 'gold', label: 'Gold', value: 0 });
  });

  it('answers insufficient with the gold the player has, and writes and publishes nothing', async () => {
    const running = await start();
    const client = await running.join('Dov');
    const id = welcomeId(client);
    setGold(running.engine, id, 3);
    const writes = vi.spyOn(running.engine, 'setPlayerValue');
    const publishes = vi.spyOn(running.engine, 'setPlayerStats');

    expect(changeGold(id, -5, running.engine)).toEqual({ status: 'insufficient', gold: 3 });

    expect(writes).not.toHaveBeenCalled();
    expect(publishes).not.toHaveBeenCalled();
    expect(goldOf(running.engine, id)).toBe(3);
  });

  it('reads a player who holds nothing as 0, so taking any coin from them is insufficient', async () => {
    const running = await start();
    const client = await running.join('Eli');
    const id = welcomeId(client);

    expect(changeGold(id, -1, running.engine)).toEqual({ status: 'insufficient', gold: 0 });

    expect(goldOf(running.engine, id)).toBeUndefined();
  });

  it.each([[0], [1.5], [-0.5], [Number.NaN], [Infinity], [-Infinity], [Number.MAX_VALUE]])(
    'answers faulty for the delta %s, and writes and publishes nothing',
    async (delta) => {
      const running = await start();
      const client = await running.join('Fay');
      const id = welcomeId(client);
      setGold(running.engine, id, 4);
      const writes = vi.spyOn(running.engine, 'setPlayerValue');
      const publishes = vi.spyOn(running.engine, 'setPlayerStats');

      expect(changeGold(id, delta, running.engine).status).toBe('faulty');

      expect(writes).not.toHaveBeenCalled();
      expect(publishes).not.toHaveBeenCalled();
      expect(goldOf(running.engine, id)).toBe(4);
    },
  );

  it('answers no-player for a player who is not there, and writes nothing', async () => {
    const running = await start();
    const writes = vi.spyOn(running.engine, 'setPlayerValue');
    const publishes = vi.spyOn(running.engine, 'setPlayerStats');

    expect(changeGold('nobody', 5, running.engine)).toEqual({ status: 'no-player' });
    expect(changeGold('nobody', -5, running.engine)).toEqual({ status: 'no-player' });

    expect(writes).not.toHaveBeenCalled();
    expect(publishes).not.toHaveBeenCalled();
  });

  it.each([
    ['a string', 'lots'],
    ['a negative number', -3],
    ['a fraction', 2.5],
    ['null', null],
    ['an object', { coins: 3 }],
  ] as const)(
    'answers no-gold and leaves an unreadable purse exactly as it is: %s',
    async (_name, value) => {
      const running = await start();
      const client = await running.join('Gil');
      const id = welcomeId(client);
      setGold(running.engine, id, value);
      const writes = vi.spyOn(running.engine, 'setPlayerValue');
      const publishes = vi.spyOn(running.engine, 'setPlayerStats');

      expect(changeGold(id, 5, running.engine)).toEqual({ status: 'no-gold' });
      expect(changeGold(id, -5, running.engine)).toEqual({ status: 'no-gold' });

      expect(writes).not.toHaveBeenCalled();
      expect(publishes).not.toHaveBeenCalled();
      expect(goldOf(running.engine, id)).toEqual(value);
    },
  );

  it('answers faulty for a total past the safe range, and leaves the purse as it was', async () => {
    const running = await start();
    const client = await running.join('Hal');
    const id = welcomeId(client);
    setGold(running.engine, id, Number.MAX_SAFE_INTEGER);
    const writes = vi.spyOn(running.engine, 'setPlayerValue');

    const result = changeGold(id, 1, running.engine);

    expect(result.status).toBe('faulty');
    expect(writes).not.toHaveBeenCalled();
    expect(goldOf(running.engine, id)).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('publishes the whole list again after a change, with gold last and no maximum', async () => {
    const running = await start();
    const client = await running.join('Ida');
    const id = welcomeId(client);
    const before = statLists(client).length;

    changeGold(id, 9, running.engine);

    expect(statLists(client)).toHaveLength(before + 1);
    expect(latestStats(client)).toEqual([
      { id: 'health', label: 'Health', value: 100, max: 100 },
      { id: 'level', label: 'Level', value: 1 },
      { id: 'experience', label: 'Experience', value: 0, max: 50 },
      { id: 'gold', label: 'Gold', value: 9 },
    ]);
    expect(goldStat(client)).not.toHaveProperty('max');
  });

  it('publishes to the player who changed and to nobody else', async () => {
    const running = await start();
    const one = await running.join('Jo');
    const other = await running.join('Kit');
    const marks = [statLists(one).length, statLists(other).length];

    changeGold(welcomeId(one), 2, running.engine);

    expect(statLists(one)).toHaveLength((marks[0] ?? 0) + 1);
    expect(statLists(other)).toHaveLength(marks[1] ?? 0);
    expect(goldStat(other)).toEqual({ id: 'gold', label: 'Gold', value: 0 });
  });

  it('writes exactly one value, the gold, and nothing else', async () => {
    const running = await start();
    const client = await running.join('Lu');
    const id = welcomeId(client);
    const writes = vi.spyOn(running.engine, 'setPlayerValue');

    changeGold(id, 3, running.engine);

    expect(writes.mock.calls.map((call) => [call[0], call[1], call[2]])).toEqual([[id, 'gold', 3]]);
  });
});

describe('a kill', () => {
  it("pays a solo killer the goblin's 5 gold after the experience line, to them alone and as combat", async () => {
    const running = await start();
    const killer = await enterCave(running, 'Mo');
    const mark = killer.client.received.length;

    fellGoblin(running, killer);

    expect(goldOf(running.engine, killer.id)).toBe(5);
    const told = lines(killer.client, mark);
    expect(told.at(-1)).toBe('You gain 5 gold.');
    expect(told.at(-2)).toBe('You gain 20 experience.');
    expect(
      outputs(killer.client, mark).find((output) => output.content === 'You gain 5 gold.')?.type,
    ).toBe('combat');
    expect(goldStat(killer.client)).toEqual({ id: 'gold', label: 'Gold', value: 5 });
  });

  it('puts the gold line after a level line the experience carried the player to', async () => {
    const running = await start();
    const killer = await enterCave(running, 'Nia');
    expect(running.engine.setPlayerValue(killer.id, 'experience', 40)).toEqual({ status: 'set' });
    const mark = killer.client.received.length;

    fellGoblin(running, killer);

    expect(lines(killer.client, mark).slice(-3)).toEqual([
      'You gain 20 experience.',
      'You reach level 2.',
      'You gain 5 gold.',
    ]);
  });

  it("pays a cave rat's single coin", async () => {
    const running = await start();
    const client = await running.join('Oz');
    const id = welcomeId(client);
    say(client, 'east');
    expect(running.engine.setCharacterValue('cave-rat', 'health', 1)).toEqual({ status: 'set' });
    say(client, 'attack cave rat');
    stubRandom();
    const mark = client.received.length;

    round(running.engine);

    expect(goldOf(running.engine, id)).toBe(1);
    expect(lines(client, mark).slice(-2)).toEqual(['You gain 5 experience.', 'You gain 1 gold.']);
  });

  it('adds to the gold the killer already carries', async () => {
    const running = await start();
    const killer = await enterCave(running, 'Pax');
    setGold(running.engine, killer.id, 10);

    fellGoblin(running, killer);

    expect(goldOf(running.engine, killer.id)).toBe(15);
  });

  it('pays nothing to a player who is only standing in the room, and tells them nothing', async () => {
    const running = await start();
    const killer = await enterCave(running, 'Quin');
    const watcher = await enterCave(running, 'Rudo');
    const mark = watcher.client.received.length;
    const writes = vi.spyOn(running.engine, 'setPlayerValue');

    fellGoblin(running, killer);

    expect(goldOf(running.engine, watcher.id)).toBeUndefined();
    expect(goldWrites(writes).map(([id]) => id)).toEqual([killer.id]);
    expect(goldLines(watcher, mark)).toEqual([]);
  });

  it('pays gold although the experience is unreadable, and reports only the experience', async () => {
    const running = await start();
    const killer = await enterCave(running, 'Sef');
    expect(running.engine.setPlayerValue(killer.id, 'experience', 'garbled')).toEqual({
      status: 'set',
    });
    const mark = killer.client.received.length;

    expect(() => fellGoblin(running, killer)).toThrow(/Could not reward .*no-experience/);

    expect(goldOf(running.engine, killer.id)).toBe(5);
    expect(running.engine.getPlayerValue(killer.id, 'experience')).toBe('garbled');
    expect(lines(killer.client, mark)).toContain('You gain 5 gold.');
  });

  it('leaves an unreadable purse as it is, pays experience, and reports it by throwing', async () => {
    const running = await start();
    const killer = await enterCave(running, 'Tia');
    setGold(running.engine, killer.id, 'garbled');
    const mark = killer.client.received.length;
    const writes = vi.spyOn(running.engine, 'setPlayerValue');

    expect(() => fellGoblin(running, killer)).toThrow(/Could not reward .*no-gold/);

    expect(goldOf(running.engine, killer.id)).toBe('garbled');
    expect(goldWrites(writes)).toEqual([]);
    expect(running.engine.getPlayerValue(killer.id, 'experience')).toBe(20);
    expect(goldLines(killer, mark)).toEqual([]);
    expect(lines(killer.client, mark)).toContain('You gain 20 experience.');
  });
});

describe('a kill shared by a party', () => {
  it("splits the goblin's 5 as 3 to the killer and 2 to the other of two, each told their own line", async () => {
    const running = await start();
    const killer = await enterCave(running, 'Ugo');
    const mate = await enterCave(running, 'Vera');
    form(running, [killer, mate]);
    const marks = [killer.client.received.length, mate.client.received.length];

    fellGoblin(running, killer);

    expect(goldOf(running.engine, killer.id)).toBe(3);
    expect(goldOf(running.engine, mate.id)).toBe(2);
    expect(goldLines(killer, marks[0] ?? 0)).toEqual(['You gain 3 gold.']);
    expect(goldLines(mate, marks[1] ?? 0)).toEqual(['You gain 2 gold.']);
    expect(goldStat(mate.client)).toEqual({ id: 'gold', label: 'Gold', value: 2 });
  });

  it('splits it over three as 3, 1 and 1, killer first and then in join order', async () => {
    const running = await start();
    const leader = await enterCave(running, 'Wim');
    const second = await enterCave(running, 'Xio');
    const killer = await enterCave(running, 'Yara');
    form(running, [leader, second, killer]);
    const writes = vi.spyOn(running.engine, 'setPlayerValue');

    fellGoblin(running, killer);

    expect(goldOf(running.engine, killer.id)).toBe(3);
    expect(goldOf(running.engine, leader.id)).toBe(1);
    expect(goldOf(running.engine, second.id)).toBe(1);
    expect(goldWrites(writes)).toEqual([
      [killer.id, 3],
      [leader.id, 1],
      [second.id, 1],
    ]);
  });

  it('sends each player the experience line before their own gold line', async () => {
    const running = await start();
    const killer = await enterCave(running, 'Zed');
    const mate = await enterCave(running, 'Abe');
    form(running, [killer, mate]);
    const marks = [killer.client.received.length, mate.client.received.length];

    fellGoblin(running, killer);

    expect(lines(killer.client, marks[0] ?? 0).slice(-2)).toEqual([
      'You gain 10 experience.',
      'You gain 3 gold.',
    ]);
    expect(lines(mate.client, marks[1] ?? 0).slice(-2)).toEqual([
      'You gain 10 experience.',
      'You gain 2 gold.',
    ]);
  });

  it('pays a member in another room nothing: no write, no line, no message at all', async () => {
    const running = await start();
    const killer = await enterCave(running, 'Bo');
    const mate = await enterCave(running, 'Cora');
    const away = await running.join('Dax');
    const awayPlayer: IPlayer = { client: away, id: welcomeId(away) };
    form(running, [killer, awayPlayer, mate]);
    expect(running.engine.getPlayerRoomId(awayPlayer.id)).not.toBe('dark-cave');
    const awayMark = away.received.length;
    const writes = vi.spyOn(running.engine, 'setPlayerValue');

    fellGoblin(running, killer);

    // Two in the room, so 3 and 2, and the one elsewhere is not counted.
    expect(goldOf(running.engine, killer.id)).toBe(3);
    expect(goldOf(running.engine, mate.id)).toBe(2);
    expect(goldOf(running.engine, awayPlayer.id)).toBeUndefined();
    expect(goldWrites(writes).map(([id]) => id)).toEqual([killer.id, mate.id]);
    expect(goldLines(awayPlayer, awayMark)).toEqual([]);
  });

  it('gives a killer whose only party member is elsewhere the whole 5', async () => {
    const running = await start();
    const killer = await enterCave(running, 'Eve');
    const away = await running.join('Fynn');
    const awayId = welcomeId(away);
    form(running, [killer, { client: away, id: awayId }]);

    fellGoblin(running, killer);

    expect(goldOf(running.engine, killer.id)).toBe(5);
    expect(goldOf(running.engine, awayId)).toBeUndefined();
  });

  it("keeps the rat's one coin with the killer while its experience still reaches the whole party", async () => {
    const running = await start();
    const killerClient = await running.join('Gwen');
    const killer: IPlayer = { client: killerClient, id: welcomeId(killerClient) };
    const others: IPlayer[] = [];
    for (const name of ['Hugo', 'Ines']) {
      const client = await running.join(name);
      others.push({ client, id: welcomeId(client) });
    }
    const everyone = [killer, ...others];
    for (const player of everyone) {
      say(player.client, 'east');
      expect(running.engine.getPlayerRoomId(player.id)).toBe('forest-path');
    }
    form(running, everyone);
    const writes = vi.spyOn(running.engine, 'setPlayerValue');
    expect(running.engine.setCharacterValue('cave-rat', 'health', 1)).toEqual({ status: 'set' });
    say(killer.client, 'attack cave rat');
    stubRandom();

    round(running.engine);

    expect(everyone.map((player) => goldOf(running.engine, player.id))).toEqual([
      1,
      undefined,
      undefined,
    ]);
    expect(goldWrites(writes)).toEqual([[killer.id, 1]]);
    expect(everyone.map((player) => running.engine.getPlayerValue(player.id, 'experience'))).toEqual([
      3, 1, 1,
    ]);
  });

  it("does not let one member's unreadable purse cost another their coins", async () => {
    const running = await start();
    const killer = await enterCave(running, 'Jun');
    const mate = await enterCave(running, 'Kai');
    form(running, [killer, mate]);
    setGold(running.engine, killer.id, 'garbled');

    expect(() => fellGoblin(running, killer)).toThrow(/no-gold/);

    expect(goldOf(running.engine, killer.id)).toBe('garbled');
    expect(goldOf(running.engine, mate.id)).toBe(2);
  });
});

describe('a restart', () => {
  it('keeps the gold against a file and a second engine, and publishes and scores it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mudloom-demo-economy-'));
    directories.push(dir);
    const dbPath = join(dir, 'world.db');

    // Stopped before the second engine starts: an engine still running would
    // prove only that memory holds what memory just wrote.
    const first = await start(makeSqliteStores({ dbPath, logger: silentLogger }));
    const player = await enterCave(first, 'Lena');
    fellGoblin(first, player);
    expect(goldOf(first.engine, player.id)).toBe(5);
    player.client.close();
    await settle();
    await first.engine.stop();
    vi.restoreAllMocks();

    const second = await start(makeSqliteStores({ dbPath, logger: silentLogger }));
    const returned = await second.join('Lena');

    expect(welcomeId(returned)).toBe(player.id);
    expect(goldOf(second.engine, player.id)).toBe(5);
    expect(goldStat(returned)).toEqual({ id: 'gold', label: 'Gold', value: 5 });
    expect(scoreOf(returned)).toBe(
      'Lena\nHealth: 100/100\nLevel: 1 (20/50 experience)\nGold: 5\nWielding: nothing',
    );
    expect(changeGold(player.id, -5, second.engine)).toMatchObject({ status: 'changed', gold: 0 });
  });
});

describe('an unreadable stored purse at the join', () => {
  const unreadable: ReadonlyArray<readonly [string, JsonValue]> = [
    ['a string', 'lots'],
    ['a negative number', -3],
    ['a fraction', 2.5],
    ['null', null],
    ['an object', { coins: 3 }],
    ['an array', [1, 2]],
  ];

  function recordingLogger(errors: string[]): ILogger {
    return {
      ...silentLogger,
      error: (message, data) => {
        errors.push(`${message} ${JSON.stringify(data ?? {})}`);
      },
    };
  }

  it.each(unreadable)(
    'is replaced with 0, published as such, and reported by the hook throwing: %s',
    async (_name, value) => {
      const errors: string[] = [];
      const running = await start(undefined, recordingLogger(errors));
      const first = await running.join('Mira');
      const id = welcomeId(first);
      setGold(running.engine, id, value);
      first.close();
      await settle();
      expect(errors).toEqual([]);

      const second = await running.join('Mira');

      expect(welcomeId(second)).toBe(id);
      expect(goldOf(running.engine, id)).toBe(0);
      expect(goldStat(second)).toEqual({ id: 'gold', label: 'Gold', value: 0 });
      expect(errors.some((line) => line.includes(`Replaced unreadable gold for ${id} with 0`))).toBe(
        true,
      );
      expect(errors.some((line) => line.includes('Replaced unreadable experience'))).toBe(false);
      expect(scoreOf(second)).toContain('\nGold: 0\n');
      // And it is a purse again: a coin can be added to it.
      expect(changeGold(id, 2, running.engine)).toMatchObject({ status: 'changed', gold: 2 });
    },
  );

  it('reports an unreadable experience and an unreadable purse in the one throw, joined with a semicolon', async () => {
    const errors: string[] = [];
    const running = await start(undefined, recordingLogger(errors));
    const first = await running.join('Nox');
    const id = welcomeId(first);
    expect(running.engine.setPlayerValue(id, 'experience', 'lots')).toEqual({ status: 'set' });
    setGold(running.engine, id, 'lots');
    first.close();
    await settle();

    await running.join('Nox');

    expect(
      errors.some((line) =>
        line.includes(
          `Replaced unreadable experience for ${id} with 0; Replaced unreadable gold for ${id} with 0`,
        ),
      ),
    ).toBe(true);
    expect(goldOf(running.engine, id)).toBe(0);
    expect(running.engine.getPlayerValue(id, 'experience')).toBe(0);
  });

  it('does not report a join where the gold is simply absent or readable', async () => {
    const errors: string[] = [];
    const running = await start(undefined, recordingLogger(errors));
    const first = await running.join('Oren');
    const id = welcomeId(first);
    setGold(running.engine, id, 40);
    first.close();
    await settle();

    const second = await running.join('Oren');
    const third = await running.join('Pia');

    expect(errors).toEqual([]);
    expect(goldOf(running.engine, id)).toBe(40);
    expect(goldStat(second)).toEqual({ id: 'gold', label: 'Gold', value: 40 });
    expect(goldStat(third)).toEqual({ id: 'gold', label: 'Gold', value: 0 });
    expect(goldOf(running.engine, welcomeId(third))).toBeUndefined();
  });
});

describe('score', () => {
  it('prints the gold line between the level and the weapon', async () => {
    const running = await start();
    const client = await running.join('Quill');
    setGold(running.engine, welcomeId(client), 123);

    expect(scoreOf(client)).toBe(
      'Quill\nHealth: 100/100\nLevel: 1 (0/50 experience)\nGold: 123\nWielding: nothing',
    );
  });

  it('reads a player with no gold stored as 0', async () => {
    const running = await start();
    const client = await running.join('Rae');

    expect(scoreOf(client)).toContain('\nGold: 0\n');
  });

  it.each([[-1], [1.5], [null], ['lots'], [{ coins: 3 }]] as const)(
    'says there is no readable record, and invents no number, for the stored value %j',
    async (value) => {
      const running = await start();
      const client = await running.join('Sol');
      setGold(running.engine, welcomeId(client), value);

      expect(scoreOf(client)).toBe(
        'Sol\nHealth: 100/100\nLevel: 1 (0/50 experience)\nGold: no readable record\nWielding: nothing',
      );
    },
  );

  it('is listed by help with the gold in its description', async () => {
    const running = await start();
    const client = await running.join('Una');
    const mark = client.received.length;

    say(client, 'help');

    const listing = outputs(client, mark).at(-1)?.content;
    expect(listing).toMatch(/^\s+score\s+Show your name, health, level, gold and weapon\.$/m);
  });
});

describe('what stays on the server', () => {
  it('keeps gold off the public player, the room and every message another client is sent', async () => {
    const running = await start();
    const rich = await enterCave(running, 'Vik');
    const watcher = await enterCave(running, 'Wyn');
    setGold(running.engine, rich.id, 77);
    const mark = watcher.client.received.length;
    fellGoblin(running, rich);
    changeGold(rich.id, 3, running.engine);

    expect(Object.keys(running.engine.getPlayer(rich.id) ?? {}).sort()).toEqual(['id', 'username']);
    expect(JSON.stringify(running.engine.getRoom('dark-cave'))).not.toMatch(/gold/i);
    expect(JSON.stringify(running.engine.getRoom('forest-path'))).not.toMatch(/gold/i);
    expect(JSON.stringify(watcher.client.received.slice(mark))).not.toMatch(/gold/i);
  });

  it('keeps what a creature carries off every projection a client is sent', async () => {
    const running = await start();
    const player = await enterCave(running, 'Xan');
    const path = await running.join('Yeo');
    say(path, 'east');

    expect(JSON.stringify(running.engine.getRoom('dark-cave')?.enemies)).not.toMatch(/gold/i);
    expect(JSON.stringify(running.engine.getRoom('forest-path')?.enemies)).not.toMatch(/gold/i);
    const others = [...player.client.received, ...path.received].filter(
      (message) => message.type === 'room:update' || message.type === 'character:stats',
    );
    expect(others.length).toBeGreaterThan(0);
    expect(JSON.stringify(others)).not.toMatch(/gold/i);
  });
});
