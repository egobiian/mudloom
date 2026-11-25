import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { IItemPublic, IStat } from '@mudloom/shared';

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
// consumables: the command, the stored vitals and the pack.
const gamePath = join(import.meta.dirname, '..', 'game');

// A pulse period the engine's own timer will never reach during a test, so a
// round happens only when the test calls the world's pulse hook itself.
const IDLE_PULSE_MS = 2_000_000_000;

const LOW = 0;
const DRAUGHT = 'healing-draught';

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

async function start(stores?: IStores): Promise<IRunning> {
  const transport = new MemoryTransport();
  const engine = new GameEngine({
    name: 'Demo Consumables Test World',
    gamePath,
    logger: silentLogger,
    stores: stores ?? makeSqliteStores({ dbPath: ':memory:', logger: silentLogger }),
    transports: [transport],
    pulseMs: IDLE_PULSE_MS,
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

function say(client: IMemoryClient, input: string): void {
  client.send({ type: 'player:command', input });
}

// What one command added to what the client had been sent.
function answerTo(client: IMemoryClient, input: string): Array<{ type: string; content: string }> {
  const before = outputs(client).length;
  say(client, input);
  return outputs(client).slice(before);
}

function playerStatLists(client: IMemoryClient): IStat[][] {
  return client.received.flatMap((message: ServerMessage) =>
    message.type === 'player:stats' ? [message.data] : [],
  );
}

function inventoryUpdates(client: IMemoryClient): number {
  return client.received.filter((message: ServerMessage) => message.type === 'inventory:update')
    .length;
}

function created(engine: GameEngine, playerId: string, prototypeId: string): IItemPublic {
  const result = engine.createItem(prototypeId, { kind: 'player', id: playerId });
  if (result.status !== 'created') {
    throw new Error(`Expected ${prototypeId} to be created, got ${result.status}.`);
  }
  return result.item;
}

function setVitals(engine: GameEngine, playerId: string, health: number, maxHealth: number): void {
  expect(engine.setPlayerValue(playerId, 'vitals', { health, maxHealth })).toEqual({
    status: 'set',
  });
}

function storedVitals(engine: GameEngine, playerId: string): unknown {
  return engine.getPlayerValue(playerId, 'vitals');
}

function protoIds(engine: GameEngine, playerId: string): string[] {
  return (engine.getInventory(playerId) ?? []).map((item) => item.protoId);
}

function round(engine: GameEngine): void {
  world.onPulse?.(ROUND_PULSES, engine);
}

function stubRandom(...values: number[]): { readonly calls: () => number } {
  let index = 0;
  const spy = vi.spyOn(Math, 'random').mockImplementation(() => {
    const value = values[index] ?? 0;
    index += 1;
    return value;
  });
  return { calls: () => spy.mock.calls.length };
}

// A player in the town square, wounded to the given health, with a draught.
async function wounded(
  running: IRunning,
  username: string,
  health: number,
): Promise<{ client: IMemoryClient; id: string; draught: IItemPublic }> {
  const client = await running.join(username);
  const id = welcomeId(client);
  const draught = created(running.engine, id, DRAUGHT);
  setVitals(running.engine, id, health, 100);
  return { client, id, draught };
}

describe('use: what is asked and what is carried', () => {
  it('asks what to use when no argument is given', async () => {
    const running = await start();
    const client = await running.join('Amara');

    expect(answerTo(client, 'use')).toEqual([
      { type: 'error', content: 'Use what? Try: use draught.' },
    ]);
  });

  it('answers the empty-pack sentence when nothing is carried', async () => {
    const running = await start();
    const client = await running.join('Boris');

    expect(answerTo(client, 'use draught')).toEqual([
      { type: 'error', content: 'You are not carrying anything to use.' },
    ]);
  });

  it('lists what is carried when the name matches nothing', async () => {
    const running = await start();
    const client = await running.join('Cleo');
    const id = welcomeId(client);
    created(running.engine, id, DRAUGHT);
    created(running.engine, id, 'fountain');

    expect(answerTo(client, 'use dragon')).toEqual([
      {
        type: 'error',
        content: "You have nothing called 'dragon'. You are carrying: Healing Draught, Fountain.",
      },
    ]);
    expect(protoIds(running.engine, id)).toEqual([DRAUGHT, 'fountain']);
  });

  it('refuses a carried item that is not a consumable, and keeps it', async () => {
    const running = await start();
    const client = await running.join('Dara');
    const id = welcomeId(client);
    created(running.engine, id, 'rusty-sword');

    expect(answerTo(client, 'use sword')).toEqual([
      { type: 'error', content: 'The Rusty Sword is not something you can use.' },
    ]);
    expect(protoIds(running.engine, id)).toEqual(['rusty-sword']);
  });

  it('refuses a wielded sword the same way, and keeps it in hand', async () => {
    const running = await start();
    const client = await running.join('Elan');
    const id = welcomeId(client);
    const sword = created(running.engine, id, 'rusty-sword');
    say(client, 'equip sword');
    expect(running.engine.getPlayerValue(id, 'wielding')).toBe(sword.id);

    expect(answerTo(client, 'use sword')).toEqual([
      { type: 'error', content: 'The Rusty Sword is not something you can use.' },
    ]);
    expect(running.engine.getPlayerValue(id, 'wielding')).toBe(sword.id);
    expect(protoIds(running.engine, id)).toEqual(['rusty-sword']);
  });
});

describe('use: refusals that keep the draught', () => {
  it('says so at full health, and changes nothing', async () => {
    const running = await start();
    const client = await running.join('Fara');
    const id = welcomeId(client);
    created(running.engine, id, DRAUGHT);
    const updates = inventoryUpdates(client);
    const stats = playerStatLists(client).length;

    expect(answerTo(client, 'use draught')).toEqual([
      { type: 'info', content: 'You are already at full health, so you keep the Healing Draught.' },
    ]);
    expect(protoIds(running.engine, id)).toEqual([DRAUGHT]);
    expect(storedVitals(running.engine, id)).toEqual({ health: 100, maxHealth: 100 });
    expect(inventoryUpdates(client)).toBe(updates);
    expect(playerStatLists(client)).toHaveLength(stats);
  });

  it('keeps the draught when the stored vitals are not readable', async () => {
    const running = await start();
    const client = await running.join('Gus');
    const id = welcomeId(client);
    created(running.engine, id, DRAUGHT);
    expect(running.engine.setPlayerValue(id, 'vitals', 'garbage')).toEqual({ status: 'set' });

    expect(answerTo(client, 'use draught')).toEqual([
      {
        type: 'narrative',
        content: 'There is no readable record of your health for the Healing Draught to mend, so you keep it.',
      },
    ]);
    expect(protoIds(running.engine, id)).toEqual([DRAUGHT]);
    expect(storedVitals(running.engine, id)).toBe('garbage');
  });

  it('keeps the draught while a defeated player has not yet landed in the recovery room', async () => {
    const running = await start();
    const { client, id } = await wounded(running, 'Hana', 100);
    say(client, 'east');
    say(client, 'northeast');
    expect(running.engine.getPlayerRoomId(id)).toBe('dark-cave');
    setVitals(running.engine, id, 3, 100);
    say(client, 'attack goblin');
    stubRandom(LOW, 0, LOW);
    round(running.engine);
    expect(outputs(client).map((line) => line.content)).toContain(
      'The Goblin knocks you down. You come to, hurt but alive.',
    );
    const restored = storedVitals(running.engine, id);
    expect(restored).toEqual({ health: 50, maxHealth: 100 });
    vi.restoreAllMocks();

    // Called outside the engine's own pulse, the world's hook moves the player
    // at once and marks nobody, so the window is reached the way a restart
    // reaches it: the stored mark, honoured on the next join.
    expect(running.engine.setPlayerValue(id, 'recovering', true)).toEqual({ status: 'set' });
    say(client, 'quit');
    await settle();
    const back = await running.join('Hana');
    expect(welcomeId(back)).toBe(id);

    expect(answerTo(back, 'use draught')).toEqual([
      { type: 'error', content: 'You are in no state to use the Healing Draught just now.' },
    ]);
    expect(protoIds(running.engine, id)).toEqual([DRAUGHT]);
    expect(storedVitals(running.engine, id)).toEqual(restored);
  });

  it('keeps the draught when health is set to zero by hand', async () => {
    const running = await start();
    const { client, id } = await wounded(running, 'Ines', 0);

    expect(answerTo(client, 'use draught')).toEqual([
      { type: 'error', content: 'You are in no state to use the Healing Draught just now.' },
    ]);
    expect(protoIds(running.engine, id)).toEqual([DRAUGHT]);
    expect(storedVitals(running.engine, id)).toEqual({ health: 0, maxHealth: 100 });
  });
});

describe('use: drinking the draught', () => {
  it('mends 25, publishes the new health and spends the instance', async () => {
    const running = await start();
    const { client, id, draught } = await wounded(running, 'Jo', 60);
    const updates = inventoryUpdates(client);

    const answer = answerTo(client, 'use draught');

    expect(answer).toEqual([
      {
        type: 'narrative',
        content: 'You use up the Healing Draught and recover 25 health. Health: 85/100.',
      },
    ]);
    expect(storedVitals(running.engine, id)).toEqual({ health: 85, maxHealth: 100 });
    expect(playerStatLists(client).at(-1)?.find((stat) => stat.id === 'health')).toEqual({
      id: 'health',
      label: 'Health',
      value: 85,
      max: 100,
    });
    expect(running.engine.getInventory(id)).toEqual([]);
    expect(running.engine.getInventory(id)?.map((item) => item.id)).not.toContain(draught.id);
    expect(inventoryUpdates(client)).toBeGreaterThan(updates);
    const lastInventory = client.received
      .filter((message: ServerMessage) => message.type === 'inventory:update')
      .at(-1);
    expect(lastInventory).toMatchObject({ type: 'inventory:update', data: [] });
  });

  it('caps at the maximum and reports only what was recovered', async () => {
    const running = await start();
    const { client, id } = await wounded(running, 'Kai', 90);

    expect(answerTo(client, 'use draught')).toEqual([
      {
        type: 'narrative',
        content: 'You use up the Healing Draught and recover 10 health. Health: 100/100.',
      },
    ]);
    expect(storedVitals(running.engine, id)).toEqual({ health: 100, maxHealth: 100 });
    expect(playerStatLists(client).at(-1)?.[0]?.value).toBe(100);
    expect(protoIds(running.engine, id)).toEqual([]);
  });

  it('consumes exactly one of two draughts', async () => {
    const running = await start();
    const { client, id, draught } = await wounded(running, 'Lena', 10);
    const second = created(running.engine, id, DRAUGHT);

    say(client, 'use draught');

    expect(storedVitals(running.engine, id)).toEqual({ health: 35, maxHealth: 100 });
    expect(running.engine.getInventory(id)?.map((item) => item.id)).toEqual([second.id]);
    expect(draught.id).not.toBe(second.id);

    say(client, 'use draught');

    expect(storedVitals(running.engine, id)).toEqual({ health: 60, maxHealth: 100 });
    expect(running.engine.getInventory(id)).toEqual([]);
  });

  it('does not provoke the goblin, even when the roll would have', async () => {
    const running = await start();
    const { client, id } = await wounded(running, 'Mira', 100);
    say(client, 'east');
    say(client, 'northeast');
    expect(running.engine.getPlayerRoomId(id)).toBe('dark-cave');
    setVitals(running.engine, id, 60, 100);
    const combatBefore = outputs(client).filter((line) => line.type === 'combat').length;
    const random = stubRandom(LOW);

    say(client, 'use draught');

    expect(random.calls()).toBe(0);
    expect(outputs(client).filter((line) => line.type === 'combat')).toHaveLength(combatBefore);
    // No fight began: a round strikes nobody.
    round(running.engine);
    expect(running.engine.getCharacterValue('goblin', 'health') ?? 20).toBe(20);
    expect(storedVitals(running.engine, id)).toEqual({ health: 85, maxHealth: 100 });
  });
});

describe('the healing draught is never seeded', () => {
  it('stands in no room at boot', async () => {
    const running = await start();
    const rooms = ['town-square', 'tavern', 'forest-path', 'dark-cave'];

    for (const roomId of rooms) {
      const room = running.engine.getRoom(roomId);
      expect(room, roomId).toBeDefined();
      expect((room?.items ?? []).map((item) => item.protoId)).not.toContain(DRAUGHT);
    }
  });

  it('does not come back after a restart once it has been used', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mudloom-demo-consumables-'));
    directories.push(dir);
    const dbPath = join(dir, 'world.db');

    // Stopped before the second engine starts: one still running would prove
    // only that memory holds what memory just wrote.
    const first = await start(makeSqliteStores({ dbPath, logger: silentLogger }));
    const { client, id } = await wounded(first, 'Nico', 60);
    say(client, 'use draught');
    expect(protoIds(first.engine, id)).toEqual([]);
    client.close();
    await first.engine.stop();

    const second = await start(makeSqliteStores({ dbPath, logger: silentLogger }));
    const returned = await second.join('Nico');

    expect(welcomeId(returned)).toBe(id);
    expect(protoIds(second.engine, id)).toEqual([]);
    expect(storedVitals(second.engine, id)).toEqual({ health: 85, maxHealth: 100 });
    for (const roomId of ['town-square', 'tavern', 'forest-path', 'dark-cave']) {
      expect(
        (second.engine.getRoom(roomId)?.items ?? []).map((item) => item.protoId),
        roomId,
      ).not.toContain(DRAUGHT);
    }
  });
});
