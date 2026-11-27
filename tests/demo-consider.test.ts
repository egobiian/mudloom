import { setImmediate } from 'node:timers';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { GameOutput } from '@mudloom/shared';

import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import { ROUND_PULSES } from '../game/behaviour/rhythm.ts';
import fountain from '../game/items/fountain.ts';
import rustySword from '../game/items/rusty-sword.ts';
import goblin from '../game/enemies/goblin.ts';
import oldMerchant from '../game/npcs/old-merchant.ts';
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

// The repository's own game/, because what is under test is the demo's consider
// command as the world loads it.
const gamePath = join(import.meta.dirname, '..', 'game');

// A pulse period the engine's own timer never reaches.
const IDLE_PULSE_MS = 2_000_000_000;

const TO_CAVE = ['east', 'northeast'] as const;

function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

const engines: GameEngine[] = [];
const clients: IMemoryClient[] = [];

afterEach(async () => {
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
    name: 'Demo Consider Test World',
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

// Every game:output after the mark, typed, so a test can tell an error from a
// narrative.
function outputs(player: IPlayer, from: number): GameOutput[] {
  return player.client.received
    .slice(from)
    .flatMap((message) => (message.type === 'game:output' ? [message.data] : []));
}

// What one typed line answers with, and nothing else.
function ask(player: IPlayer, input: string): GameOutput[] {
  const before = mark(player);
  say(player, input);
  return outputs(player, before);
}

function stubRandom(...values: number[]): void {
  let index = 0;
  vi.spyOn(Math, 'random').mockImplementation(() => {
    const value = values[index] ?? 0;
    index += 1;
    return value;
  });
}

function described(name: string, description: string | undefined): string {
  return `${name}\n\n${description}`;
}

describe('consider in the town square', () => {
  it('reads out the fountain: its name, a blank line, then its own description', async () => {
    const running = await start();
    const player = await running.join('Ana');

    expect(ask(player, 'consider fountain')).toEqual([
      { type: 'narrative', content: described('Fountain', fountain.description) },
    ]);
  });

  it('answers the x alias exactly as it answers consider', async () => {
    const running = await start();
    const player = await running.join('Bea');

    const full = ask(player, 'consider fountain');
    const short = ask(player, 'x fountain');

    expect(short).toEqual(full);
    expect(short).toHaveLength(1);
  });

  it('folds case and accepts a fragment of a name', async () => {
    const running = await start();
    const player = await running.join('Cy');
    const expected = [{ type: 'narrative', content: described('Fountain', fountain.description) }];

    expect(ask(player, 'x FOUNT')).toEqual(expected);
    expect(ask(player, 'consider fountain')).toEqual(expected);
  });

  it('reads out the old merchant with his name and description', async () => {
    const running = await start();
    const player = await running.join('Dov');

    expect(ask(player, 'consider merchant')).toEqual([
      { type: 'narrative', content: described(oldMerchant.name, oldMerchant.description) },
    ]);
  });

  it('joins several words into one name', async () => {
    const running = await start();
    const player = await running.join('Eli');

    expect(ask(player, 'consider old merchant')).toEqual([
      { type: 'narrative', content: described(oldMerchant.name, oldMerchant.description) },
    ]);
  });

  it('does not leak the merchant dialogue or prices into what it says', async () => {
    const running = await start();
    const player = await running.join('Fay');

    const [output] = ask(player, 'consider merchant');

    expect(output?.content).not.toMatch(/trestle|price|healing-draught/i);
  });

  it('answers an empty consider with the usage hint as an error', async () => {
    const running = await start();
    const player = await running.join('Gus');

    expect(ask(player, 'consider')).toEqual([
      { type: 'error', content: 'Consider what? Try: consider fountain.' },
    ]);
  });

  it('answers a name nothing goes by with an error listing what is present', async () => {
    const running = await start();
    const player = await running.join('Hal');

    const result = ask(player, 'consider dragon');

    expect(result).toHaveLength(1);
    expect(result[0]?.type).toBe('error');
    const content = result[0]?.content ?? '';
    expect(content.startsWith("Nothing here or in your hands goes by 'dragon'. You could consider:")).toBe(
      true,
    );
    expect(content).toContain(oldMerchant.name);
    expect(content).toContain('Fountain');
    expect(content.endsWith('.')).toBe(true);
  });

  it('does not offer other players as something to consider', async () => {
    const running = await start();
    const player = await running.join('Ida');
    await running.join('Jax');

    const result = ask(player, 'consider jax');

    expect(result[0]?.type).toBe('error');
    expect(result[0]?.content).not.toContain('Jax.');
  });
});

describe('consider in the dark cave', () => {
  it('reads out the goblin with no stat lines before any blow has been struck', async () => {
    const running = await start();
    const player = await running.join('Kai');
    for (const direction of TO_CAVE) {
      say(player, direction);
    }
    expect(running.engine.getPlayerRoomId(player.id)).toBe('dark-cave');
    stubRandom(0.9999);

    expect(ask(player, 'consider goblin')).toEqual([
      { type: 'narrative', content: described(goblin.name, goblin.description) },
    ]);
  });

  it('ends the goblin reading with a blank line and its published health once it has been hit', async () => {
    const running = await start();
    const player = await running.join('Lia');
    for (const direction of TO_CAVE) {
      say(player, direction);
    }
    say(player, 'attack goblin');
    // The player's low blow of 4, the draw of whom the goblin hits, then its blow.
    stubRandom(0, 0, 0);
    world.onPulse?.(ROUND_PULSES, running.engine);
    vi.mocked(Math.random).mockRestore();
    stubRandom(0.9999);

    const result = ask(player, 'x goblin');

    expect(result).toEqual([
      {
        type: 'narrative',
        content: `${described(goblin.name, goblin.description)}\n\nHealth: 16/20`,
      },
    ]);
  });

  it('finds a sword once it is in the inventory and the floor no longer has it', async () => {
    const running = await start();
    const player = await running.join('Max');
    for (const direction of TO_CAVE) {
      say(player, direction);
    }
    stubRandom(0.9999);
    say(player, 'take rusty');
    expect(running.engine.getInventory(player.id)?.map((item) => item.protoId)).toEqual(['rusty-sword']);
    expect(running.engine.getRoom('dark-cave')?.items).toEqual([]);

    expect(ask(player, 'consider rusty')).toEqual([
      { type: 'narrative', content: described(rustySword.name, rustySword.description) },
    ]);
  });

  it('gives the same reading for the sword on the floor as for the sword in hand', async () => {
    const running = await start();
    const player = await running.join('Nia');
    for (const direction of TO_CAVE) {
      say(player, direction);
    }
    stubRandom(0.9999);

    const onFloor = ask(player, 'consider rusty');
    say(player, 'take rusty');
    const inHand = ask(player, 'consider rusty');

    expect(inHand).toEqual(onFloor);
    expect(inHand[0]?.type).toBe('narrative');
  });

  it('lists the goblin and the floor among the names when a miss happens in the cave', async () => {
    const running = await start();
    const player = await running.join('Oz');
    for (const direction of TO_CAVE) {
      say(player, direction);
    }
    stubRandom(0.9999);

    const result = ask(player, 'consider dragon');

    expect(result[0]?.type).toBe('error');
    expect(result[0]?.content).toContain(goblin.name);
    expect(result[0]?.content).toContain(rustySword.name);
  });
});
