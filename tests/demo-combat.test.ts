import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate, setTimeout } from 'node:timers';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { IRoomState, IStat } from '@mudloom/shared';

// Straight from source by relative .ts path, the same reasoning every other
// suite gives for its own imports: nothing here depends on a build.
import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type { IStores } from '../packages/server/src/persistence/stores.ts';
import type { ServerMessage } from '../packages/server/src/net/transport.ts';
import { isFighting, startFight as beginFight } from '../game/behaviour/combat.ts';
import { RETURN_PULSES } from '../game/behaviour/respawn.ts';
import { ROUND_PULSES } from '../game/behaviour/rhythm.ts';
import world from '../game/world.ts';
import { makeSqliteStores } from '../storage/src/index.ts';
import { MemoryTransport } from '../transports/memory/index.ts';
import type { IMemoryClient } from '../transports/memory/index.ts';

// The engine's own pulse timer, made steppable on request. The engine calls
// setInterval from node:timers, so this is where a test takes the beat in hand
// without touching how the engine runs it: a stepped pulse is the very callback the
// engine registered, through the very hook containment. Left off, every call goes
// to the real timer and nothing else in this file notices.
const stepping = vi.hoisted(() => ({
  on: false,
  intervals: new Map<object, { callback: () => void; ms: number }>(),
}));

vi.mock('node:timers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:timers')>();

  return {
    ...actual,
    setInterval: (callback: () => void, ms: number) => {
      if (!stepping.on) {
        return actual.setInterval(callback, ms);
      }
      // A real handle that never fires, so the engine gets what it expects back.
      const handle = actual.setInterval(() => {}, 2_000_000_000);
      stepping.intervals.set(handle, { callback, ms });
      return handle;
    },
    clearInterval: (handle: Parameters<typeof actual.clearInterval>[0]) => {
      if (typeof handle === 'object' && handle !== null) {
        stepping.intervals.delete(handle);
      }
      actual.clearInterval(handle);
    },
  };
});

const silentLogger: ILogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

// The repository's own game/, because what is under test is the demo world's
// fights: the commands, the rounds and the hooks that keep them honest.
const gamePath = join(import.meta.dirname, '..', 'game');

// A pulse period the engine's own timer will never reach during a test. Most of
// this file drives the world's pulse hook by hand with an exact number, so that
// which pulse a blow lands on is a fact of the test and not of the scheduler.
// The suites that need the engine's own beat say so and pass a short one.
const IDLE_PULSE_MS = 2_000_000_000;

// What Math.random must return for the low and the high end of a range. A
// player hits 4 to 8, a goblin 3 to 6, so 0 gives 4 and 3, and just under 1
// gives 8 and 6.
const LOW = 0;
const HIGH = 0.9999;

const FULL_HEALTH = 100;
const GOBLIN_HEALTH = 20;

function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

// Waits on a condition and gives up at a deadline, so a world that never does
// the thing fails the test rather than hanging it.
async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;

  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${what}.`);
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 2);
    });
  }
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

interface IStartOptions {
  readonly pulseMs?: number;
  readonly reconnectGracePulses?: number;
  readonly stores?: IStores;
  readonly valueFlushMs?: number;
  readonly logger?: ILogger;
}

async function start(options: IStartOptions = {}): Promise<IRunning> {
  const transport = new MemoryTransport();
  const engine = new GameEngine({
    name: 'Demo Combat Test World',
    gamePath,
    logger: options.logger ?? silentLogger,
    stores: options.stores ?? makeSqliteStores({ dbPath: ':memory:', logger: silentLogger }),
    transports: [transport],
    pulseMs: options.pulseMs ?? IDLE_PULSE_MS,
    ...(options.reconnectGracePulses === undefined
      ? {}
      : { reconnectGracePulses: options.reconnectGracePulses }),
    ...(options.valueFlushMs === undefined ? {} : { valueFlushMs: options.valueFlushMs }),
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

function welcomeId(client: IMemoryClient): string {
  const welcome = client.received[0];
  if (welcome === undefined || welcome.type !== 'game:welcome') {
    throw new Error('Expected a game:welcome first.');
  }
  return welcome.data.playerId;
}

function outputs(client: IMemoryClient): Array<{ type: string; content: string }> {
  return client.received.flatMap((message: ServerMessage) =>
    message.type === 'game:output' ? [message.data] : [],
  );
}

function lastOutput(client: IMemoryClient): { type: string; content: string } {
  const last = outputs(client).at(-1);
  if (last === undefined) {
    throw new Error('Expected the client to have been sent some output.');
  }
  return last;
}

function say(client: IMemoryClient, input: string): void {
  client.send({ type: 'player:command', input });
}

function goblinStatLists(client: IMemoryClient): IStat[][] {
  return client.received.flatMap((message: ServerMessage) =>
    message.type === 'character:stats' && message.data.characterId === 'goblin'
      ? [message.data.stats]
      : [],
  );
}

function playerStatLists(client: IMemoryClient): IStat[][] {
  return client.received.flatMap((message: ServerMessage) =>
    message.type === 'player:stats' ? [message.data] : [],
  );
}

// The health stat of a client's latest list. Picked by id, because the list also
// carries the level and the experience and a test about health says nothing of them.
function latestHealth(client: IMemoryClient): IStat | undefined {
  return playerStatLists(client)
    .at(-1)
    ?.find((stat) => stat.id === 'health');
}

// Every value the health stat has ever been published at, in order.
function healthValues(client: IMemoryClient): number[] {
  return playerStatLists(client).flatMap((list) =>
    list.filter((stat) => stat.id === 'health').map((stat) => stat.value),
  );
}

// One combat round, the world's own pulse hook called with a pulse it completes.
function round(engine: GameEngine): void {
  world.onPulse?.(ROUND_PULSES, engine);
}

// Replaces Math.random with a queue: each call takes the next value, and once the
// queue is spent every call returns 0. The count is how a test says that a round
// consumed exactly what it should have, and nothing more.
function stubRandom(...values: number[]): { readonly calls: () => number } {
  let index = 0;
  const spy = vi.spyOn(Math, 'random').mockImplementation(() => {
    const value = values[index] ?? 0;
    index += 1;
    return value;
  });
  return { calls: () => spy.mock.calls.length };
}

function playerHealth(engine: GameEngine, playerId: string): unknown {
  const vitals = engine.getPlayerValue(playerId, 'vitals');
  if (typeof vitals !== 'object' || vitals === null) {
    return undefined;
  }
  return Object.entries(vitals).find(([key]) => key === 'health')?.[1];
}

function goblinHealth(engine: GameEngine): unknown {
  return engine.getCharacterValue('goblin', 'health');
}

// A player standing in front of the goblin, which is where the world puts it:
// east of the town square, then northeast.
async function enterCave(
  running: IRunning,
  username: string,
): Promise<{ client: IMemoryClient; id: string }> {
  const client = await running.join(username);
  const id = welcomeId(client);
  say(client, 'east');
  say(client, 'northeast');
  expect(running.engine.getPlayerRoomId(id)).toBe('dark-cave');
  return { client, id };
}

async function startFight(
  running: IRunning,
  username: string,
): Promise<{ client: IMemoryClient; id: string }> {
  const entered = await enterCave(running, username);
  say(entered.client, 'attack goblin');
  expect(lastOutput(entered.client).content).toBe('You attack the Goblin.');
  return entered;
}

describe('attack', () => {
  it.each(['goblin', 'GOBLIN', 'gob', 'Gob'])(
    'starts a fight with the goblin when given %s',
    async (typed) => {
      const running = await start();
      const { client, id } = await enterCave(running, 'Amara');

      say(client, `attack ${typed}`);

      expect(lastOutput(client)).toEqual({ type: 'combat', content: 'You attack the Goblin.' });
      // Started, not yet struck: nothing lands before a round.
      expect(running.engine.getPlayerValue(id, 'vitals')).toEqual({
        health: FULL_HEALTH,
        maxHealth: FULL_HEALTH,
      });
      const spy = stubRandom(LOW, 0, LOW);
      round(running.engine);
      expect(spy.calls()).toBe(3);
      expect(goblinHealth(running.engine)).toBe(16);
    },
  );

  it('is answered with an error naming who is there when no target is given', async () => {
    const running = await start();
    const { client } = await enterCave(running, 'Boris');

    say(client, 'attack');

    const answer = lastOutput(client);
    expect(answer.type).toBe('error');
    expect(answer.content).toContain('Goblin');
  });

  it('is answered with an error naming who is there when nothing matches', async () => {
    const running = await start();
    const { client } = await enterCave(running, 'Cleo');

    say(client, 'attack dragon');

    const answer = lastOutput(client);
    expect(answer.type).toBe('error');
    expect(answer.content).toContain('dragon');
    expect(answer.content).toContain('Goblin');
  });

  it('is an error in a room with nothing to fight', async () => {
    const running = await start();
    const client = await running.join('Dara');

    say(client, 'attack goblin');

    expect(lastOutput(client).type).toBe('error');
    expect(lastOutput(client).content).toMatch(/nothing here to fight/i);
  });

  it('says already fighting when the same target is attacked again, and starts nothing new', async () => {
    const running = await start();
    const { client } = await startFight(running, 'Elan');

    say(client, 'attack goblin');

    expect(lastOutput(client).content).toMatch(/already fighting/i);
    expect(lastOutput(client).type).not.toBe('error');
    const spy = stubRandom(LOW, 0, LOW);
    round(running.engine);
    // One blow each, not two for the player.
    expect(spy.calls()).toBe(3);
    expect(goblinHealth(running.engine)).toBe(16);
  });
});

describe('rounds', () => {
  it('lands no blow on any pulse that is not a multiple of the round', async () => {
    const running = await start();
    const { id } = await startFight(running, 'Fara');
    const spy = stubRandom(LOW, LOW, LOW);

    for (let pulse = 1; pulse < ROUND_PULSES; pulse += 1) {
      world.onPulse?.(pulse, running.engine);
    }
    world.onPulse?.(ROUND_PULSES + 1, running.engine);
    world.onPulse?.(ROUND_PULSES * 2 - 1, running.engine);

    expect(spy.calls()).toBe(0);
    expect(goblinHealth(running.engine)).toBe(GOBLIN_HEALTH);
    expect(playerHealth(running.engine, id)).toBe(FULL_HEALTH);
  });

  it('lands one blow each on a pulse that is a multiple of the round', async () => {
    const running = await start();
    const { id } = await startFight(running, 'Gus');
    const spy = stubRandom(LOW, 0, LOW);

    world.onPulse?.(ROUND_PULSES * 2, running.engine);

    expect(spy.calls()).toBe(3);
    expect(goblinHealth(running.engine)).toBe(GOBLIN_HEALTH - 4);
    expect(playerHealth(running.engine, id)).toBe(FULL_HEALTH - 3);
  });

  it('hits for the top of both ranges at the high end of the stub', async () => {
    const running = await start();
    const { id } = await startFight(running, 'Hana');
    stubRandom(HIGH, 0, HIGH);

    round(running.engine);

    expect(goblinHealth(running.engine)).toBe(GOBLIN_HEALTH - 8);
    expect(playerHealth(running.engine, id)).toBe(FULL_HEALTH - 6);
  });

  it('consumes the player roll, then the target pick, then the goblin roll', async () => {
    const running = await start();
    const { id } = await startFight(running, 'Ines');
    // If the order were any other, these would land as 8 and 3.
    stubRandom(LOW, 0, HIGH);

    round(running.engine);

    expect(goblinHealth(running.engine)).toBe(GOBLIN_HEALTH - 4);
    expect(playerHealth(running.engine, id)).toBe(FULL_HEALTH - 6);
  });

  it('keeps fighting round after round until somebody is down', async () => {
    const running = await start();
    const { id } = await startFight(running, 'Jo');
    stubRandom(LOW, 0, LOW, LOW, 0, LOW);

    round(running.engine);
    round(running.engine);

    expect(goblinHealth(running.engine)).toBe(GOBLIN_HEALTH - 8);
    expect(playerHealth(running.engine, id)).toBe(FULL_HEALTH - 6);
  });
});

describe('hit points', () => {
  it('publishes the goblin as one Health stat out of 20, and moves it with each round', async () => {
    const running = await start();
    const { client } = await startFight(running, 'Kai');
    stubRandom(LOW, 0, LOW);

    round(running.engine);

    expect(goblinStatLists(client)).toEqual([
      [{ id: 'health', label: 'Health', value: 20, max: 20 }],
      [{ id: 'health', label: 'Health', value: 16, max: 20 }],
    ]);
    expect(goblinHealth(running.engine)).toBe(16);
  });

  it('never sends the goblin health, or its damage, in a room:update', async () => {
    const running = await start();
    const { client } = await startFight(running, 'Lena');
    stubRandom(LOW, 0, LOW);
    round(running.engine);

    const updates = client.received.filter((message) => message.type === 'room:update');
    expect(updates.length).toBeGreaterThan(0);
    expect(JSON.stringify(updates)).not.toMatch(/health|damage/i);

    // Everything but the two stat messages built to carry a number.
    const rest = client.received.filter(
      (message) => message.type !== 'player:stats' && message.type !== 'character:stats',
    );
    expect(JSON.stringify(rest)).not.toMatch(/damage|health/i);
  });

  it('moves the player health through player:stats and the stored vitals', async () => {
    const running = await start();
    const { client, id } = await startFight(running, 'Mira');
    stubRandom(LOW, 0, HIGH);

    round(running.engine);

    expect(latestHealth(client)).toEqual({ id: 'health', label: 'Health', value: 94, max: 100 });
    expect(running.engine.getPlayerValue(id, 'vitals')).toEqual({ health: 94, maxHealth: 100 });
  });

  it('says what happened in combat lines, one for the player and another for a watcher', async () => {
    const running = await start();
    const { client } = await startFight(running, 'Nox');
    const watcher = await enterCave(running, 'Orla');
    stubRandom(LOW, 0, LOW);

    round(running.engine);

    const own = outputs(client).filter((line) => line.type === 'combat');
    expect(own.map((line) => line.content)).toEqual([
      'You attack the Goblin.',
      'You land a blow on the Goblin.',
      'The Goblin lands a blow on you.',
    ]);
    const seen = outputs(watcher.client).filter((line) => line.type === 'combat');
    expect(seen.map((line) => line.content)).toEqual([
      'Nox hits the Goblin.',
      'The Goblin hits Nox.',
    ]);
  });
});

describe('the order of a round', () => {
  it('lets a goblin brought to zero this round not strike back', async () => {
    const running = await start();
    const { client, id } = await enterCave(running, 'Pia');
    expect(running.engine.setCharacterValue('goblin', 'health', 4)).toEqual({ status: 'set' });
    say(client, 'attack goblin');
    const spy = stubRandom(LOW, HIGH);

    round(running.engine);

    // Only the player's roll: no pick and no goblin roll were taken.
    expect(spy.calls()).toBe(2);
    expect(goblinHealth(running.engine)).toBe(0);
    expect(playerHealth(running.engine, id)).toBe(FULL_HEALTH);
    // The rewards are the last words of the kill, after the line that says it:
    // experience first, then gold.
    expect(outputs(client).slice(-3).map((output) => output.content)).toEqual([
      'You bring the Goblin down.',
      'You gain 20 experience.',
      'You gain 5 gold.',
    ]);
    expect(goblinStatLists(client).at(-1)).toEqual([
      { id: 'health', label: 'Health', value: 0, max: 20 },
    ]);
  });
});

describe('two attackers', () => {
  it.each([
    ['the first to strike', 0, 0],
    ['the second to strike', HIGH, 1],
  ] as const)(
    'take exactly one blow between them, on %s when the pick selects them',
    async (_who, pick, victim) => {
      const running = await start();
      const first = await startFight(running, 'Quin');
      const second = await startFight(running, 'Rhea');
      const ids = [first.id, second.id];
      // Two player rolls, then the one pick, then the one goblin roll.
      const spy = stubRandom(LOW, LOW, pick, HIGH);

      round(running.engine);

      expect(spy.calls()).toBe(4);
      expect(goblinHealth(running.engine)).toBe(GOBLIN_HEALTH - 8);
      ids.forEach((id, index) => {
        expect(playerHealth(running.engine, id)).toBe(index === victim ? FULL_HEALTH - 6 : FULL_HEALTH);
      });
    },
  );
});

// A creature defeated on the round at pulse ROUND_PULSES is due 240 pulses later,
// so these are the last pulse it is still out and the first it is back.
const GOBLIN_STILL_OUT_AT = 247;
const GOBLIN_BACK_AT = 248;

// Where a defeated player comes to, and what they come to with out of 100.
const RECOVERY_ROOM = 'town-square';
const RESTORED_HEALTH = 50;

const GOBLIN_FULL_STATS = [{ id: 'health', label: 'Health', value: 20, max: 20 }];

function setVitals(engine: GameEngine, playerId: string, health: number, maxHealth: number): void {
  expect(engine.setPlayerValue(playerId, 'vitals', { health, maxHealth })).toEqual({
    status: 'set',
  });
}

// Everything a client was sent after the point it had reached.
function since(client: IMemoryClient, mark: number): ServerMessage[] {
  return client.received.slice(mark);
}

function roomUpdates(messages: readonly ServerMessage[]): IRoomState[] {
  return messages.flatMap((message) => (message.type === 'room:update' ? [message.data] : []));
}

function goblinsIn(engine: GameEngine, roomId: string): string[] {
  return (engine.getRoom(roomId)?.enemies ?? []).map((enemy) => enemy.id);
}

// The goblin one blow from zero, fought and felled on the round at pulse
// ROUND_PULSES by a player already standing in the cave.
function fellGoblin(running: IRunning, entered: { client: IMemoryClient; id: string }): void {
  expect(running.engine.setCharacterValue('goblin', 'health', 4)).toEqual({ status: 'set' });
  say(entered.client, 'attack goblin');
  expect(lastOutput(entered.client).content).toBe('You attack the Goblin.');
  const spy = stubRandom(LOW, HIGH);
  round(running.engine);
  expect(spy.calls()).toBe(2);
  vi.restoreAllMocks();
}

describe('a goblin brought to zero', () => {
  it('leaves the room and ends every fight against it, so nobody strikes or is struck again', async () => {
    const running = await start();
    const first = await enterCave(running, 'Sol');
    const second = await enterCave(running, 'Tess');
    expect(running.engine.setCharacterValue('goblin', 'health', 4)).toEqual({ status: 'set' });
    say(first.client, 'attack goblin');
    say(second.client, 'attack goblin');
    const spy = stubRandom(LOW, HIGH);

    round(running.engine);

    // The first blow felled it, so the second attacker never struck.
    expect(spy.calls()).toBe(2);
    expect(running.engine.getCharacterRoomId('goblin')).toBeUndefined();
    expect(goblinsIn(running.engine, 'dark-cave')).toEqual([]);

    round(running.engine);

    expect(spy.calls()).toBe(2);
    expect(playerHealth(running.engine, first.id)).toBe(FULL_HEALTH);
    expect(playerHealth(running.engine, second.id)).toBe(FULL_HEALTH);
    say(first.client, 'flee');
    expect(lastOutput(first.client).content).toMatch(/not fighting/i);
    say(second.client, 'flee');
    expect(lastOutput(second.client).content).toMatch(/not fighting/i);
  });

  it('sends the room a room:update without it', async () => {
    const running = await start();
    const felling = await enterCave(running, 'Una');
    const watching = await enterCave(running, 'Vik');
    const marks = [felling.client.received.length, watching.client.received.length];

    fellGoblin(running, felling);

    for (const [index, client] of [felling.client, watching.client].entries()) {
      const updates = roomUpdates(since(client, marks[index] ?? 0));
      expect(updates.length).toBeGreaterThan(0);
      expect(updates.at(-1)?.enemies).toEqual([]);
    }
  });

  it('is found by nothing to attack, and no longer answers a look', async () => {
    const running = await start();
    const entered = await enterCave(running, 'Wil');
    fellGoblin(running, entered);
    const mark = entered.client.received.length;

    say(entered.client, 'attack goblin');
    expect(lastOutput(entered.client).type).toBe('error');
    expect(lastOutput(entered.client).content).toMatch(/nothing here to fight/i);

    // The roll that would have had it answer, were it standing there.
    const spy = stubRandom(LOW);
    say(entered.client, 'look');

    expect(spy.calls()).toBe(0);
    const lines = since(entered.client, mark).flatMap((message) =>
      message.type === 'game:output' && message.data.type === 'combat' ? [message.data] : [],
    );
    expect(lines).toEqual([]);
  });

  it('stays out through pulse 247 and is back on pulse 248, in the cave at full health', async () => {
    const running = await start();
    const entered = await enterCave(running, 'Xia');
    fellGoblin(running, entered);

    world.onPulse?.(ROUND_PULSES + 1, running.engine);
    world.onPulse?.(GOBLIN_STILL_OUT_AT, running.engine);

    expect(running.engine.getCharacterRoomId('goblin')).toBeUndefined();
    expect(goblinsIn(running.engine, 'dark-cave')).toEqual([]);

    world.onPulse?.(GOBLIN_BACK_AT, running.engine);

    expect(running.engine.getCharacterRoomId('goblin')).toBe('dark-cave');
    expect(goblinsIn(running.engine, 'dark-cave')).toEqual(['goblin']);
    expect(goblinHealth(running.engine)).toBe(GOBLIN_HEALTH);
  });

  it('returns in one room:update carrying its full stats, with no character:stats and a line to the room', async () => {
    const running = await start();
    const entered = await enterCave(running, 'Yui');
    fellGoblin(running, entered);
    const mark = entered.client.received.length;

    world.onPulse?.(GOBLIN_BACK_AT, running.engine);

    const arrived = since(entered.client, mark);
    const updates = roomUpdates(arrived);
    expect(updates).toHaveLength(1);
    expect(updates[0]?.enemies.find((enemy) => enemy.id === 'goblin')?.stats).toEqual(
      GOBLIN_FULL_STATS,
    );
    expect(arrived.some((message) => message.type === 'character:stats')).toBe(false);
    expect(
      arrived.flatMap((message) => (message.type === 'game:output' ? [message.data] : [])),
    ).toContainEqual({ type: 'narrative', content: 'The Goblin is back.' });
    expect(running.engine.getRoom('dark-cave')?.enemies[0]?.stats).toEqual(GOBLIN_FULL_STATS);
  });

  it('can be fought and defeated again, and that second defeat schedules a new return', async () => {
    const running = await start();
    const entered = await enterCave(running, 'Zane');
    fellGoblin(running, entered);
    world.onPulse?.(GOBLIN_BACK_AT, running.engine);
    expect(goblinsIn(running.engine, 'dark-cave')).toEqual(['goblin']);

    expect(running.engine.setCharacterValue('goblin', 'health', 4)).toEqual({ status: 'set' });
    say(entered.client, 'attack goblin');
    expect(lastOutput(entered.client).content).toBe('You attack the Goblin.');
    const spy = stubRandom(LOW, HIGH);
    // The next round after the first return, a pulse of its own.
    world.onPulse?.(ROUND_PULSES * 32, running.engine);
    expect(spy.calls()).toBe(2);
    vi.restoreAllMocks();

    expect(goblinsIn(running.engine, 'dark-cave')).toEqual([]);
    const secondDue = ROUND_PULSES * 32 + 240;
    world.onPulse?.(secondDue - 1, running.engine);
    expect(running.engine.getCharacterRoomId('goblin')).toBeUndefined();

    world.onPulse?.(secondDue, running.engine);
    expect(running.engine.getCharacterRoomId('goblin')).toBe('dark-cave');
    expect(goblinHealth(running.engine)).toBe(GOBLIN_HEALTH);
  });

  it('is not reset by a return left over from the run before, when a player is already fighting it', async () => {
    // A file and not :memory:, which dies with the connection a stop() closes.
    const dir = await mkdtemp(join(tmpdir(), 'mudloom-demo-combat-'));
    directories.push(dir);
    const running = await start({
      stores: makeSqliteStores({ dbPath: join(dir, 'world.db'), logger: silentLogger }),
    });
    const first = await enterCave(running, 'Mo');
    fellGoblin(running, first);

    first.client.close();
    await settle();
    await running.engine.stop();
    await running.engine.start();

    const back = await running.join('Mo');
    expect(welcomeId(back)).toBe(first.id);
    expect(running.engine.getCharacterRoomId('goblin')).toBe('dark-cave');
    say(back, 'attack goblin');
    expect(lastOutput(back).content).toBe('You attack the Goblin.');
    const spy = stubRandom(LOW, 0, LOW);
    round(running.engine);
    expect(spy.calls()).toBe(3);
    expect(goblinHealth(running.engine)).toBe(GOBLIN_HEALTH - 4);
    const mark = back.received.length;
    const statsBefore = goblinStatLists(back).length;

    // Past the stale entry's due pulse, and not on a round, so only the return
    // has anything to do.
    world.onPulse?.(GOBLIN_BACK_AT + 1, running.engine);

    expect(goblinHealth(running.engine)).toBe(GOBLIN_HEALTH - 4);
    expect(goblinStatLists(back)).toHaveLength(statsBefore);
    expect(roomUpdates(since(back, mark))).toEqual([]);
    expect(
      outputs(back).filter((line) => line.content === 'The Goblin is back.'),
    ).toEqual([]);

    // Still in the fight it was in.
    world.onPulse?.(ROUND_PULSES * 2, running.engine);
    expect(spy.calls()).toBe(6);
    expect(goblinHealth(running.engine)).toBe(GOBLIN_HEALTH - 8);
  });
});

describe('a player brought to zero', () => {
  it('is out of the fight, restored to half their health and in the town square, with zero never published or stored', async () => {
    const running = await start();
    const { client, id } = await enterCave(running, 'Ulla');
    setVitals(running.engine, id, 3, 100);
    say(client, 'attack goblin');
    const stored = vi.spyOn(running.engine, 'setPlayerValue');
    const spy = stubRandom(LOW, 0, LOW);

    round(running.engine);

    expect(spy.calls()).toBe(3);
    expect(running.engine.getPlayerValue(id, 'vitals')).toEqual({
      health: RESTORED_HEALTH,
      maxHealth: FULL_HEALTH,
    });
    expect(running.engine.getPlayerRoomId(id)).toBe(RECOVERY_ROOM);
    expect(latestHealth(client)).toEqual({ id: 'health', label: 'Health', value: RESTORED_HEALTH, max: FULL_HEALTH });
    expect(healthValues(client)).not.toContain(0);
    expect(stored.mock.calls.map((call) => call[2])).not.toContainEqual({
      health: 0,
      maxHealth: FULL_HEALTH,
    });

    // Out of the fight: nothing is rolled, and the goblin has not been touched
    // since it was struck.
    round(running.engine);
    expect(spy.calls()).toBe(3);
    expect(goblinHealth(running.engine)).toBe(GOBLIN_HEALTH - 4);
    expect(running.engine.getCharacterRoomId('goblin')).toBe('dark-cave');
    say(client, 'attack goblin');
    expect(lastOutput(client).type).toBe('error');
  });

  it('takes no further damage between the defeat and the move landing, with the goblin still standing', async () => {
    const running = await start();
    const { client, id } = await enterCave(running, 'Vale');
    setVitals(running.engine, id, 3, 100);
    say(client, 'attack goblin');
    // The answer a hook gets: the player stays where they are until the next pulse.
    const moving = vi
      .spyOn(running.engine, 'movePlayerTo')
      .mockReturnValue({ status: 'scheduled' });
    const spy = stubRandom(LOW, 0, LOW);

    round(running.engine);

    expect(moving).toHaveBeenCalledWith(id, RECOVERY_ROOM, { announce: true });
    expect(running.engine.getPlayerRoomId(id)).toBe('dark-cave');
    expect(spy.calls()).toBe(3);

    // Pulses and whole rounds go by with both of them in the room.
    world.onPulse?.(ROUND_PULSES + 1, running.engine);
    round(running.engine);
    world.onPulse?.(ROUND_PULSES * 3, running.engine);

    expect(spy.calls()).toBe(3);
    expect(running.engine.getPlayerRoomId(id)).toBe('dark-cave');
    expect(goblinsIn(running.engine, 'dark-cave')).toEqual(['goblin']);
    expect(goblinHealth(running.engine)).toBe(GOBLIN_HEALTH - 4);
    expect(running.engine.getPlayerValue(id, 'vitals')).toEqual({
      health: RESTORED_HEALTH,
      maxHealth: FULL_HEALTH,
    });
  });

  it('is moved through the deferred path on the engine own pulse, and lands in the town square on a later pulse', async () => {
    const running = await start({ pulseMs: 1 });
    const { client, id } = await enterCave(running, 'Wyn');
    setVitals(running.engine, id, 3, 100);
    say(client, 'attack goblin');
    const moving = vi.spyOn(running.engine, 'movePlayerTo');
    vi.spyOn(Math, 'random').mockImplementation(() => LOW);

    await until(
      () => running.engine.getPlayerRoomId(id) === RECOVERY_ROOM,
      'the defeated player to land in the town square',
    );

    expect(moving.mock.calls.map((call) => call.slice(0, 2))).toContainEqual([id, RECOVERY_ROOM]);
    expect(moving.mock.results.map((result) => result.value)).toContainEqual({
      status: 'scheduled',
    });
    expect(running.engine.getPulseCount()).toBeGreaterThan(ROUND_PULSES);
    // Straight from 100 to the restored 50, with nothing taken in between.
    expect(
      healthValues(client).slice(0, 2),
    ).toEqual([FULL_HEALTH, RESTORED_HEALTH]);
    expect(healthValues(client)).not.toContain(0);
  });

  it('is heard by the room as the shorter line, and read by the player as their own', async () => {
    const running = await start();
    const { client, id } = await enterCave(running, 'Ulla');
    const watcher = await enterCave(running, 'Orla');
    setVitals(running.engine, id, 3, 100);
    say(client, 'attack goblin');
    stubRandom(LOW, 0, LOW);

    round(running.engine);

    const own = outputs(client).filter((line) => line.type === 'combat');
    expect(own.map((line) => line.content)).toEqual([
      'You attack the Goblin.',
      'You land a blow on the Goblin.',
      'The Goblin knocks you down. You come to, hurt but alive.',
    ]);
    const seen = outputs(watcher.client).filter((line) => line.type === 'combat');
    expect(seen.map((line) => line.content)).toEqual([
      'Ulla attacks the Goblin.',
      'Ulla hits the Goblin.',
      'The Goblin knocks Ulla down.',
    ]);
  });

  it('leaves another player fighting the same goblin in the fight', async () => {
    const running = await start();
    const down = await enterCave(running, 'Xeno');
    const other = await enterCave(running, 'Yara');
    setVitals(running.engine, down.id, 3, 100);
    say(down.client, 'attack goblin');
    say(other.client, 'attack goblin');
    // Two player rolls, the pick of the first, the goblin roll.
    const spy = stubRandom(LOW, LOW, 0, LOW);

    round(running.engine);

    expect(spy.calls()).toBe(4);
    expect(running.engine.getPlayerRoomId(down.id)).toBe(RECOVERY_ROOM);
    expect(running.engine.getPlayerRoomId(other.id)).toBe('dark-cave');
    expect(playerHealth(running.engine, other.id)).toBe(FULL_HEALTH);

    // One player roll, the pick and the goblin roll: only the one still here.
    round(running.engine);

    expect(spy.calls()).toBe(7);
    expect(goblinHealth(running.engine)).toBe(GOBLIN_HEALTH - 12);
    expect(playerHealth(running.engine, other.id)).toBe(FULL_HEALTH - 3);
    expect(playerHealth(running.engine, down.id)).toBe(RESTORED_HEALTH);
  });

  it('is defeated and moved the same way while held, and reconnects in the town square at half health', async () => {
    const running = await start({ reconnectGracePulses: 1000 });
    const { client, id } = await enterCave(running, 'Zora');
    setVitals(running.engine, id, 3, 100);
    say(client, 'attack goblin');
    client.close();
    await settle();
    const spy = stubRandom(LOW, 0, LOW);

    round(running.engine);

    expect(spy.calls()).toBe(3);
    expect(running.engine.getPlayerRoomId(id)).toBe(RECOVERY_ROOM);
    expect(playerHealth(running.engine, id)).toBe(RESTORED_HEALTH);

    const returned = await running.join('Zora', id);

    expect(welcomeId(returned)).toBe(id);
    expect(running.engine.getPlayerRoomId(id)).toBe(RECOVERY_ROOM);
    expect(latestHealth(returned)).toEqual({ id: 'health', label: 'Health', value: RESTORED_HEALTH, max: FULL_HEALTH });
    expect(playerHealth(running.engine, id)).toBe(RESTORED_HEALTH);
  });

  it('is restored to 1 when their maximum is 1', async () => {
    const running = await start();
    const { client, id } = await enterCave(running, 'Abe');
    setVitals(running.engine, id, 1, 1);
    say(client, 'attack goblin');
    stubRandom(LOW, 0, LOW);

    round(running.engine);

    expect(running.engine.getPlayerValue(id, 'vitals')).toEqual({ health: 1, maxHealth: 1 });
    expect(running.engine.getPlayerRoomId(id)).toBe(RECOVERY_ROOM);
    expect(latestHealth(client)).toEqual({ id: 'health', label: 'Health', value: 1, max: 1 });
    expect(healthValues(client)).not.toContain(0);
  });

  it('keeps the restored health and the town square across the autosave and a rejoin', async () => {
    // A file in a temporary directory, never the project's own data/.
    const dir = await mkdtemp(join(tmpdir(), 'mudloom-demo-combat-'));
    directories.push(dir);
    const dbPath = join(dir, 'world.db');
    const running = await start({
      stores: makeSqliteStores({ dbPath, logger: silentLogger }),
      valueFlushMs: 1,
    });
    const { client, id } = await enterCave(running, 'Bram');
    setVitals(running.engine, id, 3, 100);
    say(client, 'attack goblin');
    stubRandom(LOW, 0, LOW);
    round(running.engine);
    vi.restoreAllMocks();

    // Read through a second handle on the file, so that what is waited on is the
    // autosave having written and not the write stop() makes on the way out.
    const reader = makeSqliteStores({ dbPath, logger: silentLogger });
    try {
      const wanted = JSON.stringify({ health: RESTORED_HEALTH, maxHealth: FULL_HEALTH });
      const deadline = Date.now() + 10_000;
      for (;;) {
        const values = await reader.players.listValues();
        if (
          values.some(
            (stored) =>
              stored.playerId === id &&
              stored.key === 'vitals' &&
              JSON.stringify(stored.value) === wanted,
          )
        ) {
          break;
        }
        if (Date.now() > deadline) {
          throw new Error('Timed out waiting for the autosave to store the restored vitals.');
        }
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 2);
        });
      }
    } finally {
      await reader.close();
    }

    client.close();
    await settle();
    await running.engine.stop();

    const again = await start({ stores: makeSqliteStores({ dbPath, logger: silentLogger }) });
    const back = await again.join('Bram');

    expect(welcomeId(back)).toBe(id);
    expect(again.engine.getPlayerRoomId(id)).toBe(RECOVERY_ROOM);
    expect(again.engine.getPlayerValue(id, 'vitals')).toEqual({
      health: RESTORED_HEALTH,
      maxHealth: FULL_HEALTH,
    });
    expect(latestHealth(back)).toEqual({ id: 'health', label: 'Health', value: RESTORED_HEALTH, max: FULL_HEALTH });
  });
});

describe('walking away', () => {
  it.each(['southwest', 'go southwest'])(
    'ends the fight when %s succeeds',
    async (input) => {
      const running = await start();
      const { client, id } = await startFight(running, 'Vera');

      say(client, input);
      expect(running.engine.getPlayerRoomId(id)).toBe('forest-path');
      say(client, 'northeast');
      expect(running.engine.getPlayerRoomId(id)).toBe('dark-cave');
      const spy = stubRandom(LOW, 0, LOW);
      round(running.engine);

      expect(spy.calls()).toBe(0);
      expect(playerHealth(running.engine, id)).toBe(FULL_HEALTH);
      expect(goblinHealth(running.engine)).toBe(GOBLIN_HEALTH);
    },
  );

  it.each(['north', 'go north'])('does not end the fight when %s is refused', async (input) => {
    const running = await start();
    const { client, id } = await startFight(running, 'Wren');

    say(client, input);
    expect(lastOutput(client).type).toBe('error');
    expect(running.engine.getPlayerRoomId(id)).toBe('dark-cave');
    const spy = stubRandom(LOW, 0, LOW);
    round(running.engine);

    expect(spy.calls()).toBe(3);
    expect(goblinHealth(running.engine)).toBe(16);
    expect(playerHealth(running.engine, id)).toBe(FULL_HEALTH - 3);
  });
});

describe('flee', () => {
  it('is an error outside a fight', async () => {
    const running = await start();
    const { client } = await enterCave(running, 'Xan');

    say(client, 'flee');

    expect(lastOutput(client).type).toBe('error');
    expect(lastOutput(client).content).toMatch(/not fighting/i);
  });

  it('is still an error after the fight was walked away from', async () => {
    const running = await start();
    const { client } = await startFight(running, 'Yara');
    say(client, 'southwest');

    say(client, 'flee');

    expect(lastOutput(client).type).toBe('error');
  });

  it.each([
    ['the first exit', 0],
    ['the last exit', HIGH],
  ] as const)(
    'moves the player through %s the stub picks, and ends the fight',
    async (_which, pick) => {
      const running = await start();
      // A room with two ways out, so the pick has something to choose between.
      expect(running.engine.placeCharacter('goblin', 'forest-path')).toEqual({ status: 'placed' });
      const client = await running.join('Zed');
      const id = welcomeId(client);
      say(client, 'east');
      expect(running.engine.getPlayerRoomId(id)).toBe('forest-path');
      say(client, 'attack goblin');
      expect(lastOutput(client).content).toBe('You attack the Goblin.');
      const exits = running.engine.getRoom('forest-path')?.exits ?? [];
      expect(exits.length).toBe(2);
      const direction = exits[Math.floor(pick * exits.length)];
      const spy = stubRandom(pick);

      say(client, 'flee');

      expect(spy.calls()).toBe(1);
      expect(direction).toBeDefined();
      expect(lastOutput(client).content).toBe(`You flee ${direction}.`);
      expect(running.engine.getPlayerRoomId(id)).toBe(
        direction === 'west' ? 'town-square' : 'dark-cave',
      );

      // The goblin is not here to be fought, and nothing is rolled for a fight
      // that ended.
      round(running.engine);
      expect(spy.calls()).toBe(1);
      expect(playerHealth(running.engine, id)).toBe(FULL_HEALTH);
    },
  );

  it('sends the two picks to different rooms', async () => {
    const destinations: unknown[] = [];

    for (const pick of [0, HIGH]) {
      const running = await start();
      expect(running.engine.placeCharacter('goblin', 'forest-path')).toEqual({ status: 'placed' });
      const client = await running.join('Zoe');
      say(client, 'east');
      say(client, 'attack goblin');
      stubRandom(pick);
      say(client, 'flee');
      destinations.push(running.engine.getPlayerRoomId(welcomeId(client)));
      vi.restoreAllMocks();
    }

    expect(destinations).toHaveLength(2);
    expect(destinations[0]).not.toBe(destinations[1]);
  });
});

describe('being moved by something else', () => {
  it('leaves a teleported player out of the fight by the next round, with no further blow', async () => {
    const running = await start();
    const { id } = await startFight(running, 'Abel');

    expect(running.engine.movePlayerTo(id, 'town-square')).toMatchObject({ status: 'moved' });
    const spy = stubRandom(LOW, 0, LOW);
    round(running.engine);

    expect(spy.calls()).toBe(0);
    expect(playerHealth(running.engine, id)).toBe(FULL_HEALTH);
    expect(goblinHealth(running.engine)).toBe(GOBLIN_HEALTH);

    // Back in front of it, and still not fighting.
    expect(running.engine.movePlayerTo(id, 'dark-cave')).toMatchObject({ status: 'moved' });
    round(running.engine);
    expect(spy.calls()).toBe(0);
  });
});

describe('the target being removed', () => {
  it('ends the fight on the next round with no blow, even if it is put back', async () => {
    const running = await start();
    const { id } = await startFight(running, 'Bea');

    expect(running.engine.removeCharacter('goblin')).toEqual({ status: 'removed' });
    const spy = stubRandom(LOW, 0, LOW);
    round(running.engine);

    expect(spy.calls()).toBe(0);
    expect(playerHealth(running.engine, id)).toBe(FULL_HEALTH);

    expect(running.engine.placeCharacter('goblin', 'dark-cave')).toEqual({ status: 'placed' });
    round(running.engine);
    expect(spy.calls()).toBe(0);
    expect(playerHealth(running.engine, id)).toBe(FULL_HEALTH);
  });
});

describe('leaving', () => {
  it('takes the quitter out of the fight on quit, and the quitter strikes no more while the other fighter goes on', async () => {
    const running = await start();
    const leaver = await startFight(running, 'Cade');
    const stayer = await startFight(running, 'Dina');

    say(leaver.client, 'quit');
    await settle();

    expect(running.engine.getPlayer(leaver.id)).toBeUndefined();

    // One player roll, one pick, one goblin roll: the leaver is not in it.
    const spy = stubRandom(LOW, 0, LOW);
    round(running.engine);

    expect(spy.calls()).toBe(3);
    expect(goblinHealth(running.engine)).toBe(GOBLIN_HEALTH - 4);
    expect(playerHealth(running.engine, stayer.id)).toBe(FULL_HEALTH - 3);
  });

  it('brings a player who quit back out of any fight', async () => {
    const running = await start();
    const first = await startFight(running, 'Edda');
    say(first.client, 'quit');
    await settle();

    const back = await running.join('Edda');
    expect(welcomeId(back)).toBe(first.id);
    const spy = stubRandom(LOW, 0, LOW);
    round(running.engine);

    expect(spy.calls()).toBe(0);
    say(back, 'flee');
    expect(lastOutput(back).content).toMatch(/not fighting/i);
  });
});

describe('a link-dead player', () => {
  it('keeps being hit while held, and is still in the fight with the lowered health on reconnecting', async () => {
    const running = await start({ reconnectGracePulses: 1000 });
    const { client, id } = await startFight(running, 'Finn');

    client.close();
    await settle();
    const spy = stubRandom(LOW, 0, LOW, LOW, 0, LOW);
    round(running.engine);

    expect(spy.calls()).toBe(3);
    expect(playerHealth(running.engine, id)).toBe(FULL_HEALTH - 3);
    expect(goblinHealth(running.engine)).toBe(GOBLIN_HEALTH - 4);

    const returned = await running.join('Finn', id);

    expect(welcomeId(returned)).toBe(id);
    expect(latestHealth(returned)).toEqual({ id: 'health', label: 'Health', value: 97, max: 100 });

    round(running.engine);

    expect(spy.calls()).toBe(6);
    expect(playerHealth(running.engine, id)).toBe(FULL_HEALTH - 6);
    expect(goblinHealth(running.engine)).toBe(GOBLIN_HEALTH - 8);
  });
});

describe('two engines in one process', () => {
  it('do not share fights', async () => {
    const one = await start();
    const other = await start();
    const first = await startFight(one, 'Gale');
    const second = await startFight(other, 'Gale');
    const spy = stubRandom(LOW, 0, LOW);

    round(one.engine);

    expect(spy.calls()).toBe(3);
    expect(goblinHealth(one.engine)).toBe(16);
    expect(goblinHealth(other.engine)).toBe(GOBLIN_HEALTH);
    expect(playerHealth(one.engine, first.id)).toBe(FULL_HEALTH - 3);
    expect(playerHealth(other.engine, second.id)).toBe(FULL_HEALTH);
  });

  it('keep a fight in one from being seen as a fight in the other', async () => {
    const one = await start();
    const other = await start();
    await startFight(one, 'Hugo');
    const bystander = await enterCave(other, 'Hugo');
    const spy = stubRandom(LOW, 0, LOW);

    round(other.engine);

    expect(spy.calls()).toBe(0);
    say(bystander.client, 'flee');
    expect(lastOutput(bystander.client).content).toMatch(/not fighting/i);
  });
});

describe('restarting the engine', () => {
  it('brings a rejoining player back out of any fight, with the goblin at full health', async () => {
    // A file and not :memory:, which dies with the connection a stop() closes:
    // the player has to be the same one afterwards for the question to mean
    // anything.
    const dir = await mkdtemp(join(tmpdir(), 'mudloom-demo-combat-'));
    directories.push(dir);
    const running = await start({
      stores: makeSqliteStores({ dbPath: join(dir, 'world.db'), logger: silentLogger }),
    });
    const { client, id } = await startFight(running, 'Iris');
    stubRandom(HIGH, 0, LOW);
    round(running.engine);
    expect(goblinHealth(running.engine)).toBe(GOBLIN_HEALTH - 8);
    vi.restoreAllMocks();

    client.close();
    await settle();
    await running.engine.stop();
    await running.engine.start();

    const back = await running.join('Iris');
    expect(welcomeId(back)).toBe(id);
    expect(running.engine.getPulseCount()).toBe(0);
    expect(running.engine.getPlayerRoomId(id)).toBe('dark-cave');
    const spy = stubRandom(LOW, 0, LOW);

    // Not in a fight, though the cave and the goblin are right there.
    say(back, 'flee');
    expect(lastOutput(back).type).toBe('error');
    round(running.engine);
    expect(spy.calls()).toBe(0);

    // Attacked before the new run's first pulse, and it lands on the first round.
    say(back, 'attack goblin');
    expect(lastOutput(back).content).toBe('You attack the Goblin.');
    expect(running.engine.getPulseCount()).toBe(0);
    round(running.engine);

    expect(spy.calls()).toBe(3);
    expect(goblinHealth(running.engine)).toBe(GOBLIN_HEALTH - 4);
  });
});

describe('on the engine own pulse', () => {
  it('lands the first blow only once a whole round of pulses has gone by', async () => {
    const running = await start({ pulseMs: 1 });
    const { client } = await startFight(running, 'Jude');
    // The same low roll for every call, so any number of rounds reads the same.
    vi.spyOn(Math, 'random').mockImplementation(() => LOW);

    await until(
      () => goblinStatLists(client).some((stats) => (stats[0]?.value ?? 20) < 20),
      'the first blow to be published',
    );

    expect(running.engine.getPulseCount()).toBeGreaterThanOrEqual(ROUND_PULSES);
    const firstBlow = goblinStatLists(client).find((stats) => (stats[0]?.value ?? 20) < 20);
    expect(firstBlow).toEqual([{ id: 'health', label: 'Health', value: 16, max: 20 }]);
  });
});

describe('provoking the goblin', () => {
  it('still has the goblin answer a look when the stub says it does', async () => {
    const running = await start();
    const { client } = await enterCave(running, 'Kit');
    stubRandom(LOW);

    say(client, 'look');

    const lines = outputs(client).filter((line) => line.type === 'combat');
    expect(lines.at(-1)?.content).toMatch(/comes off the wall/);
  });

  it('stays silent on a look when the stub says it does not', async () => {
    const running = await start();
    const { client } = await enterCave(running, 'Lux');
    stubRandom(HIGH);

    say(client, 'look');

    expect(outputs(client).filter((line) => line.type === 'combat')).toEqual([]);
  });
});

// ── The two Cave Rats ────────────────────────────────

const RAT_HEALTH = 8;
const RAT_STATS = [{ id: 'health', label: 'Health', value: RAT_HEALTH, max: RAT_HEALTH }];
const RAT_RETURN_PULSES = 240;

// A player on the forest path, one step east of the square, with both rats.
async function enterForest(
  running: IRunning,
  username: string,
): Promise<{ client: IMemoryClient; id: string }> {
  const client = await running.join(username);
  const id = welcomeId(client);
  say(client, 'east');
  expect(running.engine.getPlayerRoomId(id)).toBe('forest-path');
  return { client, id };
}

function enemyIdsIn(engine: GameEngine, roomId: string): string[] {
  return (engine.getRoom(roomId)?.enemies ?? []).map((enemy) => enemy.id);
}

function statListsFor(client: IMemoryClient, characterId: string): IStat[][] {
  return client.received.flatMap((message: ServerMessage) =>
    message.type === 'character:stats' && message.data.characterId === characterId
      ? [message.data.stats]
      : [],
  );
}

function startedFight(
  running: IRunning,
  playerId: string,
  targetId: string,
): void {
  expect(beginFight(playerId, targetId, running.engine)).toEqual({ status: 'started' });
}

describe('the Cave Rats', () => {
  it('stand two in the forest path, as one definition, and leave the cave as it was', async () => {
    const running = await start();

    const rats = running.engine.getRoom('forest-path')?.enemies ?? [];
    expect(rats.map((rat) => [rat.id, rat.protoId, rat.name, rat.kind])).toEqual([
      ['cave-rat', 'cave-rat', 'Cave Rat', 'enemy'],
      ['cave-rat#2', 'cave-rat', 'Cave Rat', 'enemy'],
    ]);
    for (const rat of rats) {
      expect(rat).not.toHaveProperty('health');
      expect(rat).not.toHaveProperty('damage');
    }
    const cave = running.engine.getRoom('dark-cave');
    expect(cave?.enemies.map((enemy) => [enemy.id, enemy.protoId])).toEqual([['goblin', 'goblin']]);
    expect(cave?.npcs ?? []).toEqual([]);
  });

  it('keep their own health: hitting one leaves the other untouched, and each publishes its own stats', async () => {
    const running = await start();
    const first = await enterForest(running, 'Ansel');
    const second = await enterForest(running, 'Bram');

    say(first.client, 'attack cave rat');
    expect(lastOutput(first.client).content).toBe('You attack the Cave Rat.');
    expect(statListsFor(first.client, 'cave-rat')).toEqual([RAT_STATS]);
    expect(statListsFor(first.client, 'cave-rat#2')).toEqual([]);

    const spy = stubRandom(LOW, 0, LOW);
    round(running.engine);
    expect(spy.calls()).toBe(3);
    vi.restoreAllMocks();

    expect(running.engine.getCharacterValue('cave-rat', 'health')).toBe(RAT_HEALTH - 4);
    expect(running.engine.getCharacterValue('cave-rat#2', 'health')).toBeUndefined();
    expect(statListsFor(first.client, 'cave-rat').at(-1)).toEqual([
      { id: 'health', label: 'Health', value: RAT_HEALTH - 4, max: RAT_HEALTH },
    ]);
    expect(statListsFor(first.client, 'cave-rat#2')).toEqual([]);

    startedFight(running, second.id, 'cave-rat#2');

    expect(statListsFor(second.client, 'cave-rat#2')).toEqual([RAT_STATS]);
    expect(running.engine.getCharacterValue('cave-rat', 'health')).toBe(RAT_HEALTH - 4);
    expect(running.engine.getCharacterValue('cave-rat#2', 'health')).toBe(RAT_HEALTH);
  });

  it('leave the other standing, at its own health, when one is defeated, and attack cave rat then reaches it', async () => {
    const running = await start();
    const entered = await enterForest(running, 'Cora');
    expect(running.engine.setCharacterValue('cave-rat#2', 'health', 5)).toEqual({ status: 'set' });
    say(entered.client, 'attack cave rat');
    expect(lastOutput(entered.client).content).toBe('You attack the Cave Rat.');

    const spy = stubRandom(HIGH, HIGH);
    round(running.engine);
    expect(spy.calls()).toBe(2);
    vi.restoreAllMocks();

    expect(running.engine.getCharacterRoomId('cave-rat')).toBeUndefined();
    expect(enemyIdsIn(running.engine, 'forest-path')).toEqual(['cave-rat#2']);
    expect(running.engine.getCharacterValue('cave-rat#2', 'health')).toBe(5);
    expect(running.engine.getCharacterRoomId('cave-rat#2')).toBe('forest-path');

    say(entered.client, 'attack cave rat');
    expect(lastOutput(entered.client)).toEqual({ type: 'combat', content: 'You attack the Cave Rat.' });
    const next = stubRandom(LOW, 0, LOW);
    world.onPulse?.(ROUND_PULSES * 2, running.engine);
    expect(next.calls()).toBe(3);
    expect(running.engine.getCharacterValue('cave-rat#2', 'health')).toBe(1);
  });

  it('each return on their own timer, 240 pulses after their own defeat, to the forest path at full health', async () => {
    const running = await start();
    const entered = await enterForest(running, 'Dov');

    // The first falls on the round at pulse 8, the second on the one at 16.
    say(entered.client, 'attack cave rat');
    stubRandom(HIGH, HIGH);
    world.onPulse?.(ROUND_PULSES, running.engine);
    vi.restoreAllMocks();
    say(entered.client, 'attack cave rat');
    stubRandom(HIGH, HIGH);
    world.onPulse?.(ROUND_PULSES * 2, running.engine);
    vi.restoreAllMocks();
    expect(enemyIdsIn(running.engine, 'forest-path')).toEqual([]);

    const firstDue = ROUND_PULSES + RAT_RETURN_PULSES;
    const secondDue = ROUND_PULSES * 2 + RAT_RETURN_PULSES;
    world.onPulse?.(firstDue - 1, running.engine);
    expect(enemyIdsIn(running.engine, 'forest-path')).toEqual([]);

    world.onPulse?.(firstDue, running.engine);
    expect(enemyIdsIn(running.engine, 'forest-path')).toEqual(['cave-rat']);
    expect(running.engine.getCharacterValue('cave-rat', 'health')).toBe(RAT_HEALTH);
    expect(running.engine.getCharacterRoomId('cave-rat#2')).toBeUndefined();

    world.onPulse?.(secondDue - 1, running.engine);
    expect(enemyIdsIn(running.engine, 'forest-path')).toEqual(['cave-rat']);

    world.onPulse?.(secondDue, running.engine);
    expect(running.engine.getCharacterRoomId('cave-rat#2')).toBe('forest-path');
    expect(running.engine.getCharacterValue('cave-rat#2', 'health')).toBe(RAT_HEALTH);
    expect(enemyIdsIn(running.engine, 'forest-path').sort()).toEqual(['cave-rat', 'cave-rat#2']);
    for (const rat of running.engine.getRoom('forest-path')?.enemies ?? []) {
      expect(rat.stats).toEqual(RAT_STATS);
    }
  });

  it.each([
    ['the low end', LOW, 1],
    ['the high end', HIGH, 2],
  ] as const)('bite for %s of 1 to 2', async (_end, roll, bite) => {
    const running = await start();
    const entered = await enterForest(running, 'Eda');
    say(entered.client, 'attack cave rat');
    const spy = stubRandom(LOW, 0, roll);

    round(running.engine);

    expect(spy.calls()).toBe(3);
    expect(playerHealth(running.engine, entered.id)).toBe(FULL_HEALTH - bite);
  });

  it('swing each at their own attacker in the same round', async () => {
    const running = await start();
    const first = await enterForest(running, 'Finn');
    const second = await enterForest(running, 'Gil');
    startedFight(running, first.id, 'cave-rat');
    startedFight(running, second.id, 'cave-rat#2');
    // Two blows from the players, then a pick and a bite for each rat in turn:
    // the first bites for 1 and the second for 2.
    const spy = stubRandom(LOW, LOW, 0, LOW, 0, HIGH);

    round(running.engine);

    expect(spy.calls()).toBe(6);
    expect(running.engine.getCharacterValue('cave-rat', 'health')).toBe(RAT_HEALTH - 4);
    expect(running.engine.getCharacterValue('cave-rat#2', 'health')).toBe(RAT_HEALTH - 4);
    expect(playerHealth(running.engine, first.id)).toBe(FULL_HEALTH - 1);
    expect(playerHealth(running.engine, second.id)).toBe(FULL_HEALTH - 2);
  });

  it('are fought by name only from the first: typing reaches cave-rat, not cave-rat#2', async () => {
    const running = await start();
    const first = await enterForest(running, 'Hal');
    const second = await enterForest(running, 'Ida');

    say(first.client, 'attack cave rat');
    say(second.client, 'attack cave rat');

    expect(lastOutput(second.client).content).toBe('You attack the Cave Rat.');
    expect(statListsFor(second.client, 'cave-rat').length).toBeGreaterThan(0);
    expect(statListsFor(second.client, 'cave-rat#2')).toEqual([]);
  });
});

describe('provoking through the definition id', () => {
  it('still reaches the goblin, whose id is its protoId', async () => {
    const running = await start();
    const { client } = await enterCave(running, 'Jory');
    stubRandom(LOW);

    say(client, 'look');

    expect(outputs(client).filter((line) => line.type === 'combat').at(-1)?.content).toMatch(
      /comes off the wall/,
    );
  });

  it('leaves the rats silent on look and dance, rolling nothing', async () => {
    const running = await start();
    const { client } = await enterForest(running, 'Kes');
    const spy = stubRandom(LOW);

    say(client, 'look');
    say(client, 'dance');

    expect(spy.calls()).toBe(0);
    expect(outputs(client).filter((line) => line.type === 'combat')).toEqual([]);
  });
});

// ── The one pulse between a defeat and the move landing ────────────────────

// The pulse hook asks for the move to the recovery room, and the engine answers
// `scheduled`: the player stays where they fell until the start of the next pulse.
// These tests step the engine's own timer by hand, so the pulse is the real one,
// run through the real hook containment, and the window between two pulses is a
// fact of the test and not of a guessed sleep.
const STEP_MS = 10;
const REFUSAL = 'You are in no state to fight.';

function useSteppedPulses(): void {
  stepping.on = true;
}

// Only the pulse's period is stepped: the autosave keeps its own and stays idle.
function pulses(count: number): void {
  for (let step = 0; step < count; step += 1) {
    for (const interval of [...stepping.intervals.values()]) {
      if (interval.ms === STEP_MS) {
        interval.callback();
      }
    }
  }
}

// A player in front of the goblin with 3 health, fighting it, taken through the
// pulses up to and including the round that brings them down. Returns with the
// move to the recovery room asked for and not yet carried out.
async function fallInTheCave(
  running: IRunning,
  username: string,
): Promise<{ client: IMemoryClient; id: string }> {
  const entered = await enterCave(running, username);
  setVitals(running.engine, entered.id, 3, FULL_HEALTH);
  say(entered.client, 'attack goblin');
  expect(lastOutput(entered.client).content).toBe('You attack the Goblin.');
  stubRandom();

  pulses(ROUND_PULSES - 1);
  expect(running.engine.getPlayerRoomId(entered.id)).toBe('dark-cave');
  expect(playerHealth(running.engine, entered.id)).toBe(3);
  pulses(1);
  vi.restoreAllMocks();

  // The window: restored, told so, and still standing where they fell.
  expect(playerHealth(running.engine, entered.id)).toBe(RESTORED_HEALTH);
  expect(running.engine.getPlayerRoomId(entered.id)).toBe('dark-cave');
  return entered;
}

describe('the pulse between a defeat and the move landing', () => {
  afterEach(async () => {
    // Stopped here and not left to the file-level hook, which runs after this
    // one: stepping goes off only once nothing is left to clear.
    for (const client of clients.splice(0)) {
      client.close();
    }
    for (const engine of engines.splice(0)) {
      await engine.stop();
    }
    stepping.on = false;
    stepping.intervals.clear();
  });

  it('refuses an attack with an error, tells nobody else, and starts no fight', async () => {
    useSteppedPulses();
    const running = await start({ pulseMs: STEP_MS });
    const watcher = await enterCave(running, 'Watcher');
    const fallen = await fallInTheCave(running, 'Fallen');
    const mark = watcher.client.received.length;
    const ownMark = outputs(fallen.client).length;

    say(fallen.client, 'attack goblin');

    expect(outputs(fallen.client).slice(ownMark)).toEqual([
      { type: 'error', content: REFUSAL },
    ]);
    expect(
      since(watcher.client, mark).flatMap((message) =>
        message.type === 'game:output' ? [message.data] : [],
      ),
    ).toEqual([]);
    expect(isFighting(fallen.id, running.engine)).toBe(false);
  });

  it('lets the player walk back and attack normally once the move has landed', async () => {
    useSteppedPulses();
    const running = await start({ pulseMs: STEP_MS });
    const { client, id } = await fallInTheCave(running, 'Returner');

    pulses(1);
    expect(running.engine.getPlayerRoomId(id)).toBe(RECOVERY_ROOM);
    pulses(2);
    say(client, 'east');
    say(client, 'northeast');
    expect(running.engine.getPlayerRoomId(id)).toBe('dark-cave');
    say(client, 'attack goblin');

    expect(lastOutput(client)).toEqual({ type: 'combat', content: 'You attack the Goblin.' });
    expect(isFighting(id, running.engine)).toBe(true);
  });

  it('puts a player who quit in the window in the town square when they return in the same run', async () => {
    useSteppedPulses();
    const running = await start({ pulseMs: STEP_MS });
    const fallen = await fallInTheCave(running, 'Quitter');

    say(fallen.client, 'quit');
    await settle();
    expect(running.engine.getPlayer(fallen.id)).toBeUndefined();
    pulses(1);

    const back = await running.join('Quitter');
    expect(welcomeId(back)).toBe(fallen.id);
    // Enough pulses for a move asked for on joining to land and the mark to clear.
    pulses(3);

    expect(running.engine.getPlayerRoomId(fallen.id)).toBe(RECOVERY_ROOM);
    expect(playerHealth(running.engine, fallen.id)).toBe(RESTORED_HEALTH);
    say(back, 'east');
    say(back, 'northeast');
    say(back, 'attack goblin');
    expect(lastOutput(back)).toEqual({ type: 'combat', content: 'You attack the Goblin.' });
  });

  it('puts a player in the town square when the engine stopped in the window and a second run opens the same file', async () => {
    useSteppedPulses();
    // A file and not :memory:, which dies with the connection a stop() closes.
    const dir = await mkdtemp(join(tmpdir(), 'mudloom-demo-combat-'));
    directories.push(dir);
    const dbPath = join(dir, 'world.db');
    const first = await start({
      pulseMs: STEP_MS,
      stores: makeSqliteStores({ dbPath, logger: silentLogger }),
    });
    const fallen = await fallInTheCave(first, 'Stopped');

    await first.engine.stop();

    const second = await start({
      pulseMs: STEP_MS,
      stores: makeSqliteStores({ dbPath, logger: silentLogger }),
    });
    const back = await second.join('Stopped');
    expect(welcomeId(back)).toBe(fallen.id);
    // Enough pulses for a move asked for on joining to land and the mark to clear.
    pulses(3);

    expect(second.engine.getPlayerRoomId(fallen.id)).toBe(RECOVERY_ROOM);
    expect(playerHealth(second.engine, fallen.id)).toBe(RESTORED_HEALTH);
  });

  it('moves nobody who joins with no mark, however many pulses go by', async () => {
    useSteppedPulses();
    const running = await start({ pulseMs: STEP_MS });
    const entered = await enterCave(running, 'Unmarked');
    say(entered.client, 'quit');
    await settle();

    const back = await running.join('Unmarked');
    expect(welcomeId(back)).toBe(entered.id);
    const roomOnReturn = running.engine.getPlayerRoomId(entered.id);
    pulses(5);

    expect(roomOnReturn).toBe('dark-cave');
    expect(running.engine.getPlayerRoomId(entered.id)).toBe('dark-cave');
    expect(playerHealth(running.engine, entered.id)).toBe(FULL_HEALTH);
  });

  it('does not leave the stored mark true after an ordinary defeat and recovery', async () => {
    useSteppedPulses();
    const running = await start({ pulseMs: STEP_MS });
    const { id } = await fallInTheCave(running, 'Healed');

    pulses(3);

    expect(running.engine.getPlayerRoomId(id)).toBe(RECOVERY_ROOM);
    expect(running.engine.getPlayerValue(id, 'recovering')).not.toBe(true);
  });

  it('still lands a held player in the town square when they were defeated while link-dead', async () => {
    useSteppedPulses();
    const running = await start({ pulseMs: STEP_MS, reconnectGracePulses: 1000 });
    const { client, id } = await enterCave(running, 'Held');
    setVitals(running.engine, id, 3, FULL_HEALTH);
    say(client, 'attack goblin');
    client.close();
    await settle();
    stubRandom();

    pulses(ROUND_PULSES);
    vi.restoreAllMocks();
    expect(playerHealth(running.engine, id)).toBe(RESTORED_HEALTH);
    expect(running.engine.getPlayerRoomId(id)).toBe('dark-cave');
    pulses(1);

    expect(running.engine.getPlayerRoomId(id)).toBe(RECOVERY_ROOM);
    const returned = await running.join('Held', id);
    expect(welcomeId(returned)).toBe(id);
    pulses(3);
    expect(running.engine.getPlayerRoomId(id)).toBe(RECOVERY_ROOM);
    expect(playerHealth(running.engine, id)).toBe(RESTORED_HEALTH);
  });
});

// ── Creatures coming back ────────────────────────────────

// A logger that keeps what the engine's hook containment says, so a test can count
// the lines a failing return costs.
function recordingLogger(): { readonly logger: ILogger; readonly errors: string[] } {
  const errors: string[] = [];
  return {
    errors,
    logger: { ...silentLogger, error: (message: string) => void errors.push(message) },
  };
}

function hookFailures(errors: readonly string[]): number {
  return errors.filter((message) => message === 'Hook failed').length;
}

// The goblin one blow from zero, felled by a player in the cave on the round at
// pulse 8 of a stepped run, so that it is due back at pulse 248.
async function fellGoblinOnRound(
  running: IRunning,
  username: string,
): Promise<{ client: IMemoryClient; id: string }> {
  const entered = await enterCave(running, username);
  expect(running.engine.setCharacterValue('goblin', 'health', 4)).toEqual({ status: 'set' });
  say(entered.client, 'attack goblin');
  expect(lastOutput(entered.client).content).toBe('You attack the Goblin.');
  stubRandom();
  pulses(ROUND_PULSES);
  vi.restoreAllMocks();
  expect(running.engine.getPulseCount()).toBe(ROUND_PULSES);
  expect(running.engine.getCharacterRoomId('goblin')).toBeUndefined();
  return entered;
}

// What the engine has to pass through for every character but the one a test
// wants to break.
function placingExcept(
  engine: GameEngine,
  broken: string,
  answer: (characterId: string) => ReturnType<GameEngine['placeCharacter']>,
): { readonly attempts: string[] } {
  const real = engine.placeCharacter.bind(engine);
  const attempts: string[] = [];
  vi.spyOn(engine, 'placeCharacter').mockImplementation((characterId, roomId) => {
    attempts.push(characterId);
    return characterId === broken ? answer(characterId) : real(characterId, roomId);
  });
  return { attempts };
}

describe('a creature coming back', () => {
  afterEach(async () => {
    for (const client of clients.splice(0)) {
      client.close();
    }
    for (const engine of engines.splice(0)) {
      await engine.stop();
    }
    stepping.on = false;
    stepping.intervals.clear();
  });

  it('returns one interval later when its first placement failed', async () => {
    useSteppedPulses();
    const running = await start({ pulseMs: STEP_MS });
    await fellGoblinOnRound(running, 'Ayla');
    const real = running.engine.placeCharacter.bind(running.engine);
    vi.spyOn(running.engine, 'placeCharacter')
      .mockReturnValueOnce({ status: 'no-room' })
      .mockImplementation((characterId, roomId) => real(characterId, roomId));

    pulses(RETURN_PULSES);
    expect(running.engine.getPulseCount()).toBe(ROUND_PULSES + RETURN_PULSES);
    expect(running.engine.getCharacterRoomId('goblin')).toBeUndefined();

    pulses(RETURN_PULSES);

    expect(running.engine.getCharacterRoomId('goblin')).toBe('dark-cave');
    expect(goblinHealth(running.engine)).toBe(GOBLIN_HEALTH);
  });

  it('is attempted once per interval while its placement keeps failing, and logs once each time', async () => {
    useSteppedPulses();
    const { logger, errors } = recordingLogger();
    const running = await start({ pulseMs: STEP_MS, logger });
    await fellGoblinOnRound(running, 'Bort');
    const { attempts } = placingExcept(running.engine, 'goblin', () => ({ status: 'no-room' }));
    const seen: Array<[number, number]> = [];
    const sample = (): void => {
      seen.push([attempts.length, hookFailures(errors)]);
    };

    // Due at 248, then 488, then 728: sampled on the pulse before each one, on it,
    // and nowhere else.
    pulses(RETURN_PULSES - 1);
    sample();
    pulses(1);
    sample();
    pulses(RETURN_PULSES - 1);
    sample();
    pulses(1);
    sample();
    pulses(RETURN_PULSES - 1);
    sample();
    pulses(1);
    sample();

    expect(seen).toEqual([
      [0, 0],
      [1, 1],
      [1, 1],
      [2, 2],
      [2, 2],
      [3, 3],
    ]);
  });

  it('brings back another creature due on the same pulse when one placement fails', async () => {
    useSteppedPulses();
    const running = await start({ pulseMs: STEP_MS });
    const first = await enterForest(running, 'Cyd');
    const second = await enterForest(running, 'Dax');
    startedFight(running, first.id, 'cave-rat');
    startedFight(running, second.id, 'cave-rat#2');
    vi.spyOn(Math, 'random').mockImplementation(() => HIGH);
    pulses(ROUND_PULSES);
    vi.restoreAllMocks();
    expect(enemyIdsIn(running.engine, 'forest-path')).toEqual([]);
    placingExcept(running.engine, 'cave-rat', () => ({ status: 'no-room' }));

    pulses(RETURN_PULSES);

    expect(running.engine.getCharacterRoomId('cave-rat#2')).toBe('forest-path');
    expect(running.engine.getCharacterRoomId('cave-rat')).toBeUndefined();
  });

  it('brings back another creature due on the same pulse when one placement throws, and retries the one that threw', async () => {
    useSteppedPulses();
    const running = await start({ pulseMs: STEP_MS });
    const first = await enterForest(running, 'Eve');
    const second = await enterForest(running, 'Fyn');
    startedFight(running, first.id, 'cave-rat');
    startedFight(running, second.id, 'cave-rat#2');
    vi.spyOn(Math, 'random').mockImplementation(() => HIGH);
    pulses(ROUND_PULSES);
    vi.restoreAllMocks();
    expect(enemyIdsIn(running.engine, 'forest-path')).toEqual([]);
    placingExcept(running.engine, 'cave-rat', () => {
      throw new Error('the placement blew up');
    });

    pulses(RETURN_PULSES);

    expect(running.engine.getCharacterRoomId('cave-rat#2')).toBe('forest-path');
    expect(running.engine.getCharacterRoomId('cave-rat')).toBeUndefined();

    vi.restoreAllMocks();
    pulses(RETURN_PULSES);

    expect(running.engine.getCharacterRoomId('cave-rat')).toBe('forest-path');
    expect(running.engine.getCharacterValue('cave-rat', 'health')).toBe(RAT_HEALTH);
  });

  it('keeps out a creature world code removed in a new run, when an entry from the run before comes due', async () => {
    useSteppedPulses();
    const dir = await mkdtemp(join(tmpdir(), 'mudloom-demo-combat-'));
    directories.push(dir);
    const running = await start({
      pulseMs: STEP_MS,
      stores: makeSqliteStores({ dbPath: join(dir, 'world.db'), logger: silentLogger }),
    });
    await fellGoblinOnRound(running, 'Gwen');

    await running.engine.stop();
    await running.engine.start();
    expect(running.engine.getPulseCount()).toBe(0);
    expect(running.engine.getCharacterRoomId('goblin')).toBe('dark-cave');
    expect(running.engine.removeCharacter('goblin')).toEqual({ status: 'removed' });

    pulses(ROUND_PULSES + RETURN_PULSES + 1);

    expect(running.engine.getCharacterRoomId('goblin')).toBeUndefined();
    expect(goblinsIn(running.engine, 'dark-cave')).toEqual([]);
  });

  it('queues a fresh defeat in a new run, and returns it after one interval', async () => {
    useSteppedPulses();
    const dir = await mkdtemp(join(tmpdir(), 'mudloom-demo-combat-'));
    directories.push(dir);
    const running = await start({
      pulseMs: STEP_MS,
      stores: makeSqliteStores({ dbPath: join(dir, 'world.db'), logger: silentLogger }),
    });
    const first = await fellGoblinOnRound(running, 'Hob');
    first.client.close();
    await settle();
    await running.engine.stop();
    await running.engine.start();

    const back = await running.join('Hob');
    expect(welcomeId(back)).toBe(first.id);
    expect(running.engine.getPlayerRoomId(first.id)).toBe('dark-cave');
    expect(running.engine.setCharacterValue('goblin', 'health', 4)).toEqual({ status: 'set' });
    say(back, 'attack goblin');
    expect(lastOutput(back).content).toBe('You attack the Goblin.');
    stubRandom();
    pulses(ROUND_PULSES);
    vi.restoreAllMocks();
    expect(running.engine.getCharacterRoomId('goblin')).toBeUndefined();

    pulses(RETURN_PULSES - 1);
    expect(running.engine.getCharacterRoomId('goblin')).toBeUndefined();
    pulses(1);

    expect(running.engine.getCharacterRoomId('goblin')).toBe('dark-cave');
    expect(goblinHealth(running.engine)).toBe(GOBLIN_HEALTH);
  });

  it('leaves a creature already standing when its entry comes due exactly as it is', async () => {
    useSteppedPulses();
    const running = await start({ pulseMs: STEP_MS });
    const { client } = await fellGoblinOnRound(running, 'Ida');
    expect(running.engine.placeCharacter('goblin', 'dark-cave')).toEqual({ status: 'placed' });
    expect(running.engine.setCharacterValue('goblin', 'health', 12)).toEqual({ status: 'set' });
    const mark = client.received.length;

    pulses(RETURN_PULSES);

    expect(running.engine.getCharacterRoomId('goblin')).toBe('dark-cave');
    expect(goblinHealth(running.engine)).toBe(12);
    expect(
      outputs(client).filter((line) => line.content === 'The Goblin is back.'),
    ).toEqual([]);
    expect(roomUpdates(since(client, mark))).toEqual([]);
  });
});
