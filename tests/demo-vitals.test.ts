import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers';

import { afterEach, describe, expect, it } from 'vitest';

import type { IStat, JsonValue } from '@mudloom/shared';

// Straight from source by relative .ts path, the same reasoning every other
// suite gives for its own imports: nothing here depends on a build.
import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type { IStores } from '../packages/server/src/persistence/stores.ts';
import type { ServerMessage } from '../packages/server/src/net/transport.ts';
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
// vitals: the onPlayerJoin hook, the score command and what they leave in a
// player's stored values. The engine's own stats behaviour is covered against a
// fixture world in tests/player-stats.test.ts.
const gamePath = join(import.meta.dirname, '..', 'game');

const FULL_HEALTH: IStat = { id: 'health', label: 'Health', value: 100, max: 100 };
const WOUNDED_HEALTH: IStat = { id: 'health', label: 'Health', value: 42, max: 100 };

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
  join(username: string, resumeId?: string): Promise<IMemoryClient>;
}

// An in-memory database unless the test restarts the engine, in which case it
// is handed the file both engines share.
async function start(stores?: IStores): Promise<IRunning> {
  const transport = new MemoryTransport();
  const engine = new GameEngine({
    name: 'Demo Test World',
    gamePath,
    logger: silentLogger,
    stores: stores ?? makeSqliteStores({ dbPath: ':memory:', logger: silentLogger }),
    transports: [transport],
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
  it('publishes Health 100/100 after the engine empty list, and stores the vitals', async () => {
    const { engine, join } = await start();

    const client = await join('Amara');

    expect(client.received.map((message) => message.type)).toEqual([
      'game:welcome',
      'inventory:update',
      'player:stats',
      'player:stats',
    ]);
    expect(statLists(client)).toEqual([[], [FULL_HEALTH]]);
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
      { type: 'narrative', content: 'Dara\nHealth: 100/100' },
    ]);
  });

  it('is listed by help', async () => {
    const { join } = await start();
    const client = await join('Elan');

    client.send({ type: 'player:command', input: 'help' });

    const listing = outputs(client).at(-1);
    expect(listing?.type).toBe('info');
    expect(listing?.content).toMatch(/^\s+score\s+Show your name and health\.$/m);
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
    expect(engine.setPlayerStats(playerId, [WOUNDED_HEALTH])).toEqual({ status: 'set' });
  }

  it('survives a reconnect, and is what the new connection is sent, without the hook running again', async () => {
    const { engine, join } = await start();
    const first = await join('Hana');
    const id = welcomeId(first);
    wound(engine, id);

    const second = await join('Hana', id);

    // Exactly three messages: a takeover sends the current list once and does
    // not run onPlayerJoin, which would add a second player:stats and, worse,
    // could reset what a wound had left.
    expect(second.received.map((message) => message.type)).toEqual([
      'game:welcome',
      'inventory:update',
      'player:stats',
    ]);
    expect(statLists(second)).toEqual([[WOUNDED_HEALTH]]);
    expect(engine.getPlayerValue(id, 'vitals')).toEqual(WOUNDED_VALUE);

    second.send({ type: 'player:command', input: 'score' });
    expect(outputs(second).at(-1)).toEqual({
      type: 'narrative',
      content: 'Hana\nHealth: 42/100',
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
    expect(statLists(second)).toEqual([[], [WOUNDED_HEALTH]]);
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
    expect(statLists(returned)).toEqual([[], [WOUNDED_HEALTH]]);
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

    expect(statLists(second)).toEqual([[], [FULL_HEALTH]]);
    expect(engine.getPlayerValue(id, 'vitals')).toEqual({ health: 100, maxHealth: 100 });
  });
});
