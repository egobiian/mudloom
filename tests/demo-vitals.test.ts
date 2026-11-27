import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate, setTimeout } from 'node:timers';

import { afterEach, describe, expect, it } from 'vitest';

import type {
  IEngineAPI,
  IStat,
  JsonValue,
  SetStatsResult,
  SetValueResult,
} from '@mudloom/shared';

// Straight from source by relative .ts path, the same reasoning every other
// suite gives for its own imports: nothing here depends on a build.
import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type { IStores } from '../packages/server/src/persistence/stores.ts';
import type { ServerMessage } from '../packages/server/src/net/transport.ts';
import { completesPeriod, TICK_PULSES } from '../game/behaviour/rhythm.ts';
import { HEALTH_PER_TICK } from '../game/behaviour/vitals.ts';
import world from '../game/world.ts';
import { makeSqliteStores } from '../packages/storage-sqlite/src/index.ts';
import { MemoryTransport } from '../packages/transport-memory/src/index.ts';
import type { IMemoryClient } from '../packages/transport-memory/src/index.ts';
import { createStubEngine } from './engine-stub.ts';

const silentLogger: ILogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

// The repository's own game/, because what is under test is the demo world's
// vitals: the onPlayerJoin hook, the score command and what they leave in a
// player's stored values. The engine's own stats behaviour is covered against a
// fixture world in tests/player-stats.test.ts.
const gamePath = join(import.meta.dirname, '..', 'game');

const FULL_HEALTH: IStat = { id: 'health', label: 'Health', value: 100, max: 100 };
const WOUNDED_HEALTH: IStat = { id: 'health', label: 'Health', value: 42, max: 100 };

// A newcomer's other two stats: level 1, and no experience towards level 2 at 50.
const FIRST_LEVEL: IStat = { id: 'level', label: 'Level', value: 1 };
const NO_EXPERIENCE: IStat = { id: 'experience', label: 'Experience', value: 0, max: 50 };
const NO_GOLD: IStat = { id: 'gold', label: 'Gold', value: 0 };

// What the world publishes for a wounded newcomer: the whole list, in its order.
const WOUNDED_STATS: IStat[] = [WOUNDED_HEALTH, FIRST_LEVEL, NO_EXPERIENCE, NO_GOLD];

// What a wound is, as the stored value spells it. Written by hand here instead
// of through the world's own helper, so a change in how the helper builds the
// value cannot make this suite agree with itself.
const WOUNDED_VALUE = { health: 42, maxHealth: 100 };

function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

const engines: GameEngine[] = [];
const clients: IMemoryClient[] = [];
const directories: string[] = [];

afterEach(async () => {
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

// An in-memory database unless the test restarts the engine, in which case it
// is handed the file both engines share. A pulseMs is passed only by a test that
// has to see the world's own rhythm come round without waiting for it.
async function start(
  stores?: IStores,
  pulseMs?: number,
  reconnectGracePulses?: number,
): Promise<IRunning> {
  const transport = new MemoryTransport();
  const engine = new GameEngine({
    name: 'Demo Test World',
    gamePath,
    logger: silentLogger,
    stores: stores ?? makeSqliteStores({ dbPath: ':memory:', logger: silentLogger }),
    transports: [transport],
    ...(pulseMs === undefined ? {} : { pulseMs }),
    ...(reconnectGracePulses === undefined ? {} : { reconnectGracePulses }),
  });
  engines.push(engine);
  await engine.loadWorld();
  await engine.start();

  return {
    engine,
    async join(username) {
      const client = transport.connect();
      clients.push(client);
      client.send(
        { type: 'player:join', username },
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

function statLists(client: IMemoryClient): IStat[][] {
  return client.received.flatMap((message: ServerMessage) =>
    message.type === 'player:stats' ? [message.data] : [],
  );
}

function outputs(client: IMemoryClient): Array<{ type: string; content: string }> {
  return client.received.flatMap((message: ServerMessage) =>
    message.type === 'game:output' ? [message.data] : [],
  );
}

// The world's own score, found through the registry rather than typed in, which
// is the only way to run it for a player who has no connection to type with.
function runScore(engine: GameEngine, playerId: string): void {
  const score = engine.getCommands().find((command) => command.name === 'score');
  if (score === undefined) {
    throw new Error('Expected the world to register a score command.');
  }
  score.execute(playerId, [], engine);
}

describe('joining the demo world', () => {
  it('publishes Health 100/100 with Level 1, Experience 0/50 and Gold 0 after the engine empty list, and stores the vitals', async () => {
    const { engine, join } = await start();

    const client = await join('Amara');

    expect(client.received.map((message) => message.type)).toEqual([
      'game:welcome',
      'inventory:update',
      'player:stats',
      'group:update',
      'player:stats',
    ]);
    expect(statLists(client)).toEqual([[], [FULL_HEALTH, FIRST_LEVEL, NO_EXPERIENCE, NO_GOLD]]);
    expect(engine.getPlayerValue(welcomeId(client), 'vitals')).toEqual({
      health: 100,
      maxHealth: 100,
    });
  });

  it('keeps the vitals off every projection a client is sent besides the stats', async () => {
    const { join } = await start();

    const client = await join('Boris');
    const watcher = await join('Cleo');

    const others = [...client.received, ...watcher.received].filter(
      (message) => message.type !== 'player:stats',
    );
    expect(JSON.stringify(others)).not.toMatch(/vitals|maxHealth|health/i);
  });
});

describe('score', () => {
  it('prints the name and the health as one narrative output', async () => {
    const { join } = await start();
    const client = await join('Dara');
    const before = client.received.length;

    client.send({ type: 'player:command', input: 'score' });

    expect(client.received).toHaveLength(before + 1);
    expect(outputs(client).slice(-1)).toEqual([
      { type: 'narrative', content: 'Dara\nHealth: 100/100\nLevel: 1 (0/50 experience)\nGold: 0\nWielding: nothing' },
    ]);
  });

  it('is listed by help', async () => {
    const { join } = await start();
    const client = await join('Elan');

    client.send({ type: 'player:command', input: 'help' });

    const listing = outputs(client).at(-1);
    expect(listing?.type).toBe('info');
    expect(listing?.content).toMatch(/^\s+score\s+Show your name, health, level, gold and weapon\.$/m);
  });

  it('says nothing for a player who is gone', async () => {
    const { engine, join } = await start();
    const client = await join('Fara');
    const id = welcomeId(client);
    client.close();
    const before = client.received.length;

    expect(() => runScore(engine, id)).not.toThrow();

    expect(client.received).toHaveLength(before);
  });

  it('answers without numbers when what is stored is not readable, rather than inventing a 100/100', async () => {
    const { engine, join } = await start();
    const client = await join('Gus');
    // Overwritten after the join, so the hook has already run and nothing
    // repairs the value before score reads it.
    engine.setPlayerValue(welcomeId(client), 'vitals', 'garbled');
    const before = client.received.length;

    client.send({ type: 'player:command', input: 'score' });

    expect(client.received).toHaveLength(before + 1);
    const answer = outputs(client).at(-1);
    expect(answer?.type).toBe('narrative');
    expect(answer?.content).not.toMatch(/\d/);
  });
});

describe('a wound', () => {
  // Hurt the way a world's combat would: the stored value and what the client
  // shows move together, and both come from the engine's public API.
  function wound(engine: GameEngine, playerId: string): void {
    expect(engine.setPlayerValue(playerId, 'vitals', WOUNDED_VALUE)).toEqual({ status: 'set' });
    expect(engine.setPlayerStats(playerId, WOUNDED_STATS)).toEqual({ status: 'set' });
  }

  it('survives a reconnect, and is what the new connection is sent, without the hook running again', async () => {
    const { engine, join } = await start(undefined, undefined, 1000);
    const first = await join('Hana');
    const id = welcomeId(first);
    wound(engine, id);
    first.close();

    const second = await join('Hana');

    // Exactly four messages: a held reclaim sends the current list once and does
    // not run onPlayerJoin, which would add a second player:stats and, worse,
    // could reset what a wound had left.
    expect(second.received.map((message) => message.type)).toEqual([
      'game:welcome',
      'inventory:update',
      'player:stats',
      'group:update',
    ]);
    expect(statLists(second)).toEqual([WOUNDED_STATS]);
    expect(engine.getPlayerValue(id, 'vitals')).toEqual(WOUNDED_VALUE);

    second.send({ type: 'player:command', input: 'score' });
    expect(outputs(second).at(-1)).toEqual({
      type: 'narrative',
      content: 'Hana\nHealth: 42/100\nLevel: 1 (0/50 experience)\nGold: 0\nWielding: nothing',
    });
  });

  it('survives leaving and rejoining, and is published again rather than reset to 100', async () => {
    const { engine, join } = await start();
    const first = await join('Ines');
    const id = welcomeId(first);
    wound(engine, id);
    first.close();
    await settle();

    const second = await join('Ines');

    expect(welcomeId(second)).toBe(id);
    // Stats are the session's and not stored, so the engine starts the new
    // session empty and the hook publishes what the stored value says.
    expect(statLists(second)).toEqual([[], WOUNDED_STATS]);
    expect(engine.getPlayerValue(id, 'vitals')).toEqual(WOUNDED_VALUE);
  });

  it('survives a real engine restart against the same file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mudloom-demo-vitals-'));
    directories.push(dir);
    const dbPath = join(dir, 'world.db');

    // Stopped before the second engine starts: an engine still running would
    // prove only that memory holds what memory just wrote.
    const first = await start(makeSqliteStores({ dbPath, logger: silentLogger }));
    const firstClient = await first.join('Jo');
    const id = welcomeId(firstClient);
    wound(first.engine, id);
    firstClient.close();
    await first.engine.stop();

    const second = await start(makeSqliteStores({ dbPath, logger: silentLogger }));
    const returned = await second.join('Jo');

    expect(welcomeId(returned)).toBe(id);
    expect(statLists(returned)).toEqual([[], WOUNDED_STATS]);
    expect(second.engine.getPlayerValue(id, 'vitals')).toEqual(WOUNDED_VALUE);
  });
});

describe('a stored value the guard refuses', () => {
  const refused: ReadonlyArray<readonly [string, JsonValue]> = [
    ['health above the maximum', { health: 500, maxHealth: 100 }],
    ['negative health', { health: -1, maxHealth: 100 }],
    ['a maximum of zero', { health: 0, maxHealth: 0 }],
    ['a string for health', { health: 'full', maxHealth: 100 }],
    ['a missing maximum', { health: 10 }],
    ['an array', [100, 100]],
    ['a plain string', 'healthy'],
    ['null', null],
  ];

  it.each(refused)('is reset to the starting values on the next join: %s', async (_name, value) => {
    const { engine, join } = await start();
    const first = await join('Kai');
    const id = welcomeId(first);
    // Straight into the store through the engine, which accepts any JSON: the
    // guard is the world's and so is the decision to refuse.
    expect(engine.setPlayerValue(id, 'vitals', value)).toEqual({ status: 'set' });
    first.close();
    await settle();

    const second = await join('Kai');

    expect(statLists(second)).toEqual([[], [FULL_HEALTH, FIRST_LEVEL, NO_EXPERIENCE, NO_GOLD]]);
    expect(engine.getPlayerValue(id, 'vitals')).toEqual({ health: 100, maxHealth: 100 });
  });
});

describe('regeneration', () => {
  const MAX = 100;
  const TICK = TICK_PULSES;
  // One past a tick: a pulse the world's rhythm does not complete.
  const OFF_TICK = TICK_PULSES + 1;

  interface IRecorded {
    readonly engine: IEngineAPI;
    readonly values: Map<string, JsonValue>;
    readonly writes: Array<{ id: string; value: JsonValue }>;
    readonly publishes: Array<{ id: string; stats: readonly IStat[] }>;
  }

  // A stand-in engine whose players hold the given stored values. Writes and
  // publishes are recorded and a write is applied to the map, so what the hook
  // stored can be read back exactly as the engine would hand it out.
  function population(
    stored: Record<string, JsonValue | undefined>,
    faults: {
      write?: (id: string) => SetValueResult | undefined;
      publish?: (id: string) => SetStatsResult | undefined;
    } = {},
  ): IRecorded {
    const values = new Map<string, JsonValue>();
    for (const [id, value] of Object.entries(stored)) {
      if (value !== undefined) {
        values.set(id, value);
      }
    }
    const writes: IRecorded['writes'] = [];
    const publishes: IRecorded['publishes'] = [];

    const engine = createStubEngine({
      getPlayers: () => Object.keys(stored).map((id) => ({ id, username: id })),
      // Key-aware: only the vitals are stored, so experience reads as nothing
      // stored, which the world takes as 0.
      getPlayerValue: (id, key) => (key === 'vitals' ? values.get(id) : undefined),
      setPlayerValue: (id, key, value) => {
        if (key !== 'vitals') {
          return { status: 'invalid-key' };
        }
        writes.push({ id, value });
        const fault = faults.write?.(id);
        if (fault !== undefined) {
          return fault;
        }
        values.set(id, value);
        return { status: 'set' };
      },
      setPlayerStats: (id, stats) => {
        publishes.push({ id, stats });
        return faults.publish?.(id) ?? { status: 'set' };
      },
    });

    return { engine, values, writes, publishes };
  }

  // What a publish carries for a player at level 1 with nothing earned.
  function listFor(health: number): IStat[] {
    return [{ id: 'health', label: 'Health', value: health, max: MAX }, FIRST_LEVEL, NO_EXPERIENCE, NO_GOLD];
  }

  function wounded(health: number): JsonValue {
    return { health, maxHealth: MAX };
  }

  function pulse(engine: IEngineAPI, count: number): void {
    world.onPulse?.(count, engine);
  }

  it('does nothing on a pulse that does not complete the tick', () => {
    expect(completesPeriod(OFF_TICK, TICK)).toBe(false);
    const { engine, writes, publishes } = population({ a: wounded(10) });

    pulse(engine, OFF_TICK);

    expect(writes).toEqual([]);
    expect(publishes).toEqual([]);
  });

  it('raises a wounded player by exactly one tick of healing, stored and published', () => {
    expect(completesPeriod(TICK, TICK)).toBe(true);
    const { engine, values, writes, publishes } = population({ a: wounded(10) });

    pulse(engine, TICK);

    const expected = { health: 10 + HEALTH_PER_TICK, maxHealth: MAX };
    expect(values.get('a')).toEqual(expected);
    expect(writes).toEqual([{ id: 'a', value: expected }]);
    expect(publishes).toEqual([
      {
        id: 'a',
        stats: listFor(10 + HEALTH_PER_TICK),
      },
    ]);
  });

  it('stops at the maximum when the gain would pass it', () => {
    const { engine, values, publishes } = population({ a: wounded(MAX - 1) });

    pulse(engine, TICK);

    expect(values.get('a')).toEqual({ health: MAX, maxHealth: MAX });
    expect(publishes.map((entry) => entry.stats)).toEqual([listFor(MAX)]);
  });

  it('costs a world at full health no write and no publish, so an idle world saves nothing', () => {
    const { engine, writes, publishes } = population({
      a: wounded(MAX),
      b: wounded(MAX),
      c: wounded(MAX),
    });

    pulse(engine, TICK);
    pulse(engine, TICK * 2);

    expect(writes).toEqual([]);
    expect(publishes).toEqual([]);
  });

  it('writes and publishes only for the wounded player in a mixed group', () => {
    const { engine, values, writes, publishes } = population({
      healthy: wounded(MAX),
      hurt: wounded(50),
      other: wounded(MAX),
    });

    pulse(engine, TICK);

    expect(writes.map((entry) => entry.id)).toEqual(['hurt']);
    expect(publishes.map((entry) => entry.id)).toEqual(['hurt']);
    expect(values.get('hurt')).toEqual({ health: 50 + HEALTH_PER_TICK, maxHealth: MAX });
    expect(values.get('healthy')).toEqual(wounded(MAX));
  });

  it('leaves a player with an unreadable stored value alone, and still heals the others', () => {
    const { engine, values, writes, publishes } = population({
      broken: { health: 500, maxHealth: MAX },
      missing: undefined,
      hurt: wounded(20),
    });

    expect(() => pulse(engine, TICK)).not.toThrow();

    expect(writes.map((entry) => entry.id)).toEqual(['hurt']);
    expect(publishes.map((entry) => entry.id)).toEqual(['hurt']);
    expect(values.get('broken')).toEqual({ health: 500, maxHealth: MAX });
    expect(values.has('missing')).toBe(false);
  });

  it('heals the players after one whose write failed, then throws once naming only that id', () => {
    const { engine, values, publishes } = population(
      { first: wounded(10), bad: wounded(10), last: wounded(10) },
      { write: (id) => (id === 'bad' ? { status: 'invalid-value' } : undefined) },
    );

    let thrown: unknown;
    try {
      pulse(engine, TICK);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    const message = (thrown as Error).message;
    expect(message).toContain('bad');
    expect(message).not.toContain('first');
    expect(message).not.toContain('last');
    expect(values.get('first')).toEqual(wounded(10 + HEALTH_PER_TICK));
    expect(values.get('last')).toEqual(wounded(10 + HEALTH_PER_TICK));
    expect(values.get('bad')).toEqual(wounded(10));
    expect(publishes.map((entry) => entry.id)).toEqual(['first', 'last']);
  });

  it('heals the players after one whose publish failed, then throws once naming only that id', () => {
    const { engine, values } = population(
      { first: wounded(10), bad: wounded(10), last: wounded(10) },
      { publish: (id) => (id === 'bad' ? { status: 'invalid-stats' } : undefined) },
    );

    let thrown: unknown;
    try {
      pulse(engine, TICK);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    const message = (thrown as Error).message;
    expect(message).toContain('bad');
    expect(message).not.toContain('first');
    expect(message).not.toContain('last');
    expect(values.get('first')).toEqual(wounded(10 + HEALTH_PER_TICK));
    expect(values.get('last')).toEqual(wounded(10 + HEALTH_PER_TICK));
  });

  it('heals a connected player on the engine own pulse, and the client is sent the raised stat', async () => {
    // A 1ms pulse so the tick comes round in a fraction of a second. Nothing
    // waits on a duration: the test resumes when the message it wants arrives,
    // and the deadline only turns a world that never heals into a failure
    // instead of a hung run.
    const { engine, join } = await start(undefined, 1);
    const client = await join('Lena');
    const id = welcomeId(client);
    expect(engine.setPlayerValue(id, 'vitals', WOUNDED_VALUE)).toEqual({ status: 'set' });
    expect(engine.setPlayerStats(id, WOUNDED_STATS)).toEqual({ status: 'set' });
    const raised = WOUNDED_VALUE.health + HEALTH_PER_TICK;

    const deadline = Date.now() + 10_000;
    const arrived = (): boolean =>
      statLists(client).some((list) => list.some((stat) => stat.value === raised));
    while (!arrived() && Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 5);
      });
    }

    expect(arrived()).toBe(true);
    const published = statLists(client).flat().filter((stat) => stat.value === raised);
    expect(published[0]).toEqual({ ...WOUNDED_HEALTH, value: raised });
    // Read back after the message, so a later tick can only have moved it on.
    const stored = engine.getPlayerValue(id, 'vitals');
    expect(stored).toEqual({
      health: expect.any(Number),
      maxHealth: WOUNDED_VALUE.maxHealth,
    });
    const storedHealth = (stored as { health: number }).health;
    expect(storedHealth).toBeGreaterThanOrEqual(raised);
    expect((storedHealth - WOUNDED_VALUE.health) % HEALTH_PER_TICK).toBe(0);
  }, 15_000);
});
