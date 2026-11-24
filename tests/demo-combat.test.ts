import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate, setTimeout } from 'node:timers';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { IStat } from '@mudloom/shared';

// Straight from source by relative .ts path, the same reasoning every other
// suite gives for its own imports: nothing here depends on a build.
import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type { IStores } from '../packages/server/src/persistence/stores.ts';
import type { ServerMessage } from '../packages/server/src/net/transport.ts';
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
}

async function start(options: IStartOptions = {}): Promise<IRunning> {
  const transport = new MemoryTransport();
  const engine = new GameEngine({
    name: 'Demo Combat Test World',
    gamePath,
    logger: silentLogger,
    stores: options.stores ?? makeSqliteStores({ dbPath: ':memory:', logger: silentLogger }),
    transports: [transport],
    pulseMs: options.pulseMs ?? IDLE_PULSE_MS,
    ...(options.reconnectGracePulses === undefined
      ? {}
      : { reconnectGracePulses: options.reconnectGracePulses }),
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

    expect(playerStatLists(client).at(-1)).toEqual([
      { id: 'health', label: 'Health', value: 94, max: 100 },
    ]);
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
    const spy = stubRandom(LOW);

    round(running.engine);

    // Only the player's roll: no pick and no goblin roll were taken.
    expect(spy.calls()).toBe(1);
    expect(goblinHealth(running.engine)).toBe(0);
    expect(playerHealth(running.engine, id)).toBe(FULL_HEALTH);
    expect(lastOutput(client).content).toBe('You bring the Goblin down.');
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

describe('zero', () => {
  it('ends every fight against a goblin that is down, leaves it in the room and refuses a new attack', async () => {
    const running = await start();
    const first = await enterCave(running, 'Sol');
    const second = await enterCave(running, 'Tess');
    expect(running.engine.setCharacterValue('goblin', 'health', 4)).toEqual({ status: 'set' });
    say(first.client, 'attack goblin');
    say(second.client, 'attack goblin');
    const spy = stubRandom(LOW);

    round(running.engine);

    // The first blow felled it, so the second attacker never struck.
    expect(spy.calls()).toBe(1);
    expect(goblinHealth(running.engine)).toBe(0);

    round(running.engine);

    expect(spy.calls()).toBe(1);
    expect(playerHealth(running.engine, first.id)).toBe(FULL_HEALTH);
    expect(playerHealth(running.engine, second.id)).toBe(FULL_HEALTH);
    expect(running.engine.getCharacterRoomId('goblin')).toBe('dark-cave');
    expect(running.engine.getRoom('dark-cave')?.enemies.map((enemy) => enemy.id)).toEqual([
      'goblin',
    ]);
    say(first.client, 'attack goblin');
    expect(lastOutput(first.client)).toEqual({
      type: 'error',
      content: 'The Goblin is already down.',
    });
    say(second.client, 'flee');
    expect(lastOutput(second.client).type).toBe('error');
  });

  it('takes a player at zero out of the fight, keeps them at 0, and refuses their next attack', async () => {
    const running = await start();
    const { client, id } = await enterCave(running, 'Ulla');
    expect(running.engine.setPlayerValue(id, 'vitals', { health: 3, maxHealth: 100 })).toEqual({
      status: 'set',
    });
    say(client, 'attack goblin');
    const spy = stubRandom(LOW, 0, LOW);

    round(running.engine);

    expect(spy.calls()).toBe(3);
    expect(playerHealth(running.engine, id)).toBe(0);
    expect(playerStatLists(client).at(-1)).toEqual([
      { id: 'health', label: 'Health', value: 0, max: 100 },
    ]);

    round(running.engine);

    // Out of the fight: nothing was rolled, and nothing moved.
    expect(spy.calls()).toBe(3);
    expect(playerHealth(running.engine, id)).toBe(0);
    expect(goblinHealth(running.engine)).toBe(GOBLIN_HEALTH - 4);

    say(client, 'attack goblin');
    expect(lastOutput(client)).toEqual({ type: 'error', content: 'You are in no state to fight.' });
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
    expect(playerStatLists(returned).at(-1)).toEqual([
      { id: 'health', label: 'Health', value: 97, max: 100 },
    ]);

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
