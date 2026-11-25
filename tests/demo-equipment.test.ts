import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { IItemPublic } from '@mudloom/shared';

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
// equipment: the commands, the stored value and what a fight reads from it.
const gamePath = join(import.meta.dirname, '..', 'game');

// A pulse period the engine's own timer will never reach during a test, so a
// round happens only when the test calls the world's pulse hook itself.
const IDLE_PULSE_MS = 2_000_000_000;

// Just under the top of the range, so a roll lands on the high end.
const HIGH = 0.9999;

const GOBLIN_HEALTH = 20;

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
    name: 'Demo Equipment Test World',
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

// What one command added to what the client had been sent.
function answerTo(client: IMemoryClient, input: string): Array<{ type: string; content: string }> {
  const before = outputs(client).length;
  say(client, input);
  return outputs(client).slice(before);
}

function wielding(engine: GameEngine, playerId: string): unknown {
  return engine.getPlayerValue(playerId, 'wielding');
}

function created(engine: GameEngine, playerId: string, prototypeId: string): IItemPublic {
  const result = engine.createItem(prototypeId, { kind: 'player', id: playerId });
  if (result.status !== 'created') {
    throw new Error(`Expected ${prototypeId} to be created, got ${result.status}.`);
  }
  return result.item;
}

function round(engine: GameEngine): void {
  world.onPulse?.(ROUND_PULSES, engine);
}

function stubRandom(...values: number[]): void {
  let index = 0;
  vi.spyOn(Math, 'random').mockImplementation(() => {
    const value = values[index] ?? 0;
    index += 1;
    return value;
  });
}

// A player in the cave with the cave's own sword in the pack.
async function armed(
  running: IRunning,
  username: string,
): Promise<{ client: IMemoryClient; id: string; sword: IItemPublic }> {
  const client = await running.join(username);
  const id = welcomeId(client);
  say(client, 'east');
  say(client, 'northeast');
  expect(running.engine.getPlayerRoomId(id)).toBe('dark-cave');
  say(client, 'take sword');
  const sword = running.engine.getInventory(id)?.find((item) => item.protoId === 'rusty-sword');
  if (sword === undefined) {
    throw new Error('Expected the sword to be in the pack after take.');
  }
  return { client, id, sword };
}

describe('equip', () => {
  it('asks what to equip when no argument is given', async () => {
    const running = await start();
    const client = await running.join('Amara');

    expect(answerTo(client, 'equip')).toEqual([
      { type: 'error', content: 'Equip what? Try: equip sword.' },
    ]);
  });

  it('answers the empty-pack sentence when nothing is carried', async () => {
    const running = await start();
    const client = await running.join('Boris');

    expect(answerTo(client, 'equip sword')).toEqual([
      { type: 'error', content: 'You are not carrying anything to wield.' },
    ]);
  });

  it('lists what is carried when the name matches nothing', async () => {
    const running = await start();
    const client = await running.join('Cleo');
    created(running.engine, welcomeId(client), 'fountain');

    expect(answerTo(client, 'equip dragon')).toEqual([
      { type: 'error', content: "You have nothing called 'dragon'. You are carrying: Fountain." },
    ]);
  });

  it('refuses a carried item that is not a weapon, and wields nothing', async () => {
    const running = await start();
    const client = await running.join('Dara');
    const id = welcomeId(client);
    created(running.engine, id, 'fountain');

    expect(answerTo(client, 'equip fountain')).toEqual([
      { type: 'error', content: 'The Fountain is not something you can wield.' },
    ]);
    expect(wielding(running.engine, id) ?? null).toBeNull();
  });

  it('takes up the sword and stores its instance id', async () => {
    const running = await start();
    const { client, id, sword } = await armed(running, 'Elan');

    const answer = answerTo(client, 'equip sword');

    expect(answer.at(0)).toEqual({ type: 'narrative', content: 'You take up the Rusty Sword.' });
    expect(wielding(running.engine, id)).toBe(sword.id);
  });

  it.each(['wield', 'WIELD'])('is also reached by the %s alias', async (word) => {
    const running = await start();
    const { client, id, sword } = await armed(running, 'Fara');

    const answer = answerTo(client, `${word} sword`);

    expect(answer.at(0)).toEqual({ type: 'narrative', content: 'You take up the Rusty Sword.' });
    expect(wielding(running.engine, id)).toBe(sword.id);
  });

  it('says so when the sword is already in hand, and changes nothing', async () => {
    const running = await start();
    const { client, id, sword } = await armed(running, 'Gus');
    say(client, 'equip sword');

    const answer = answerTo(client, 'equip sword');

    expect(answer).toEqual([
      { type: 'info', content: 'You are already wielding the Rusty Sword.' },
    ]);
    expect(wielding(running.engine, id)).toBe(sword.id);
  });

  it('switches between two copies, saying one and another, and holds the instance named first', async () => {
    const running = await start();
    const { client, id, sword } = await armed(running, 'Hana');
    const other = created(running.engine, id, 'rusty-sword');
    // The name matches the first copy in the pack, which is the cave's.
    say(client, 'equip sword');
    expect(wielding(running.engine, id)).toBe(sword.id);

    // A name matches the first copy in the pack, so the second is put in hand
    // first and the swap is raising the first by name.
    running.engine.setPlayerValue(id, 'wielding', other.id);
    const answer = answerTo(client, 'equip sword');

    expect(answer.at(0)).toEqual({
      type: 'narrative',
      content: 'You put away one Rusty Sword and take up another.',
    });
    expect(wielding(running.engine, id)).toBe(sword.id);
  });
});

describe('remove', () => {
  it('is an error with nothing wielded', async () => {
    const running = await start();
    const client = await running.join('Ines');

    expect(answerTo(client, 'remove')).toEqual([
      { type: 'error', content: 'You are not wielding anything.' },
    ]);
  });

  it('refuses a name that is not the wielded weapon, and keeps it in hand', async () => {
    const running = await start();
    const { client, id, sword } = await armed(running, 'Jo');
    say(client, 'equip sword');

    expect(answerTo(client, 'remove lantern')).toEqual([
      { type: 'error', content: "You are wielding the Rusty Sword, not 'lantern'." },
    ]);
    expect(wielding(running.engine, id)).toBe(sword.id);
  });

  it.each(['remove', 'remove sword', 'unwield', 'unwield sword'])(
    'puts the sword away on %s, keeps it in the pack and stores null',
    async (input) => {
      const running = await start();
      const { client, id, sword } = await armed(running, 'Kai');
      say(client, 'equip sword');

      expect(answerTo(client, input)).toEqual([
        { type: 'narrative', content: 'You lower the Rusty Sword.' },
      ]);
      expect(wielding(running.engine, id)).toBeNull();
      expect(running.engine.getInventory(id)?.map((item) => item.id)).toContain(sword.id);
    },
  );
});

describe('score', () => {
  it('names the wielded weapon, and says nothing after remove', async () => {
    const running = await start();
    const { client } = await armed(running, 'Lena');

    say(client, 'equip sword');
    expect(answerTo(client, 'score')).toEqual([
      { type: 'narrative', content: 'Lena\nHealth: 100/100\nLevel: 1 (0/50 experience)\nGold: 0\nWielding: Rusty Sword' },
    ]);

    say(client, 'remove');
    expect(answerTo(client, 'score')).toEqual([
      { type: 'narrative', content: 'Lena\nHealth: 100/100\nLevel: 1 (0/50 experience)\nGold: 0\nWielding: nothing' },
    ]);
  });
});

describe('drop', () => {
  it('lowers the wielded sword before setting it down, and score then says nothing', async () => {
    const running = await start();
    const { client, id } = await armed(running, 'Mira');
    say(client, 'equip sword');

    const answer = answerTo(client, 'drop sword');

    expect(answer.map((output) => output.content)).toEqual([
      'You lower the Rusty Sword.',
      'You set the Rusty Sword down.',
    ]);
    expect(wielding(running.engine, id)).toBeNull();
    expect(answerTo(client, 'score')).toEqual([
      { type: 'narrative', content: 'Mira\nHealth: 100/100\nLevel: 1 (0/50 experience)\nGold: 0\nWielding: nothing' },
    ]);
  });

  it('keeps the wielded sword when another copy is the one dropped', async () => {
    const running = await start();
    const { client, id, sword } = await armed(running, 'Nico');
    // The second copy goes behind the first, so a drop by name finds the
    // wielded one first; drop it away from the hand to leave only the spare.
    const spare = created(running.engine, id, 'rusty-sword');
    expect(running.engine.setPlayerValue(id, 'wielding', spare.id)).toEqual({ status: 'set' });

    const answer = answerTo(client, 'drop sword');

    // The first match is the cave's sword, which is not the one in hand.
    expect(answer.map((output) => output.content)).toEqual(['You set the Rusty Sword down.']);
    expect(wielding(running.engine, id)).toBe(spare.id);
    expect(running.engine.getInventory(id)?.map((item) => item.id)).toEqual([spare.id]);
    expect(sword.id).not.toBe(spare.id);
  });
});

describe('a stale or unreadable stored value', () => {
  it('reads as unarmed once the instance is destroyed, without an error', async () => {
    const running = await start();
    const { client, id, sword } = await armed(running, 'Olga');
    say(client, 'equip sword');
    expect(running.engine.destroyItem({ kind: 'player', id }, sword.id).status).toBe('destroyed');

    const answer = answerTo(client, 'score');

    expect(answer).toEqual([
      { type: 'narrative', content: 'Olga\nHealth: 100/100\nLevel: 1 (0/50 experience)\nGold: 0\nWielding: nothing' },
    ]);
    expect(outputs(client).some((output) => output.type === 'error')).toBe(false);
  });

  it('reads a value that is not an id as unarmed', async () => {
    const running = await start();
    const client = await running.join('Pia');
    const id = welcomeId(client);
    expect(running.engine.setPlayerValue(id, 'wielding', 42)).toEqual({ status: 'set' });

    expect(answerTo(client, 'score')).toEqual([
      { type: 'narrative', content: 'Pia\nHealth: 100/100\nLevel: 1 (0/50 experience)\nGold: 0\nWielding: nothing' },
    ]);
    expect(answerTo(client, 'remove')).toEqual([
      { type: 'error', content: 'You are not wielding anything.' },
    ]);
  });
});

describe('combat damage', () => {
  // The player roll, the target pick and the goblin roll, in the order a round
  // consumes them. Only the first decides what these tests read.
  async function goblinAfterRound(running: IRunning, client: IMemoryClient): Promise<unknown> {
    say(client, 'attack goblin');
    stubRandom(HIGH, 0, HIGH);
    round(running.engine);
    return running.engine.getCharacterValue('goblin', 'health');
  }

  it('hits for 8 with bare hands at the top of the range', async () => {
    const running = await start();
    const client = await running.join('Quin');
    say(client, 'east');
    say(client, 'northeast');

    expect(await goblinAfterRound(running, client)).toBe(GOBLIN_HEALTH - 8);
  });

  it('hits for 10 with the sword at the top of the range', async () => {
    const running = await start();
    const { client } = await armed(running, 'Rhea');
    say(client, 'equip sword');

    expect(await goblinAfterRound(running, client)).toBe(GOBLIN_HEALTH - 10);
  });

  it('hits bare-handed again once the sword is put away', async () => {
    const running = await start();
    const { client } = await armed(running, 'Sol');
    say(client, 'equip sword');
    say(client, 'remove');

    expect(await goblinAfterRound(running, client)).toBe(GOBLIN_HEALTH - 8);
  });
});

describe('a restart', () => {
  it('keeps the wielded sword across an engine restart on the same file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mudloom-demo-equipment-'));
    directories.push(dir);
    const dbPath = join(dir, 'world.db');

    // Stopped before the second engine starts: one still running would prove
    // only that memory holds what memory just wrote.
    const first = await start(makeSqliteStores({ dbPath, logger: silentLogger }));
    const { client, id, sword } = await armed(first, 'Tess');
    say(client, 'equip sword');
    client.close();
    await first.engine.stop();

    const second = await start(makeSqliteStores({ dbPath, logger: silentLogger }));
    const returned = await second.join('Tess');

    expect(welcomeId(returned)).toBe(id);
    expect(wielding(second.engine, id)).toBe(sword.id);
    expect(second.engine.getInventory(id)?.map((item) => item.id)).toContain(sword.id);
    expect(answerTo(returned, 'score')).toEqual([
      { type: 'narrative', content: 'Tess\nHealth: 100/100\nLevel: 1 (0/50 experience)\nGold: 0\nWielding: Rusty Sword' },
    ]);
  });
});
