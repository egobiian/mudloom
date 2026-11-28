import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { IItemPublic, IStat, JsonValue } from '@mudloom/shared';

import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type { IStores } from '../packages/server/src/persistence/stores.ts';
import type { ServerMessage } from '../packages/server/src/net/transport.ts';
import { ROUND_PULSES } from '../game/behaviour/rhythm.ts';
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

// The repository's own game/, because what is under test is the demo world's
// shop: the three commands, the purse they move and the items they hand over.
const gamePath = join(import.meta.dirname, '..', 'game');

// A pulse period the engine's own timer never reaches, so a round happens only
// when the test hands one to the world's hook itself.
const IDLE_PULSE_MS = 2_000_000_000;

const HIGH = 0.9999;
const LOW = 0;
const GOBLIN_HEALTH = 20;

const NOBODY = 'There is nobody here to trade with.';

function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

const engines: GameEngine[] = [];
const clients: IMemoryClient[] = [];
const directories: string[] = [];

afterEach(async () => {
  // First, so a stubbed method or Math.random is never left behind.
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
  join(username: string): Promise<IMemoryClient>;
}

async function start(stores?: IStores, logger: ILogger = silentLogger): Promise<IRunning> {
  const transport = new MemoryTransport();
  const engine = new GameEngine({
    name: 'Demo Shop Test World',
    gamePath,
    logger,
    stores: stores ?? makeSqliteStores({ dbPath: ':memory:', logger: silentLogger }),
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
      client.send(
        { type: 'player:join', username },
      );
      await settle();
      return client;
    },
  };
}

function recordingLogger(errors: string[]): ILogger {
  return {
    ...silentLogger,
    error: (message, data) => {
      errors.push(`${message} ${JSON.stringify(data ?? {})}`);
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

function say(client: IMemoryClient, input: string): void {
  client.send({ type: 'player:command', input });
}

type Output = { type: string; content: string };

function outputs(client: IMemoryClient): Output[] {
  return client.received.flatMap((message: ServerMessage) =>
    message.type === 'game:output' ? [message.data] : [],
  );
}

// What one command added to what the client had been sent.
function answerTo(client: IMemoryClient, input: string): Output[] {
  const before = outputs(client).length;
  say(client, input);
  return outputs(client).slice(before);
}

function goldStat(client: IMemoryClient): IStat | undefined {
  return client.received
    .flatMap((message: ServerMessage) => (message.type === 'player:stats' ? [message.data] : []))
    .at(-1)
    ?.find((stat) => stat.id === 'gold');
}

function setGold(engine: GameEngine, playerId: string, value: JsonValue): void {
  expect(engine.setPlayerValue(playerId, 'gold', value)).toEqual({ status: 'set' });
}

function goldOf(engine: GameEngine, playerId: string): JsonValue | undefined {
  return engine.getPlayerValue(playerId, 'gold');
}

function pack(engine: GameEngine, playerId: string): string[] {
  return (engine.getInventory(playerId) ?? []).map((item) => item.protoId);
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

// A player standing in the town square, where the merchant is, with some gold.
async function shopper(
  running: IRunning,
  username: string,
  gold = 100,
): Promise<{ client: IMemoryClient; id: string }> {
  const client = await running.join(username);
  const id = welcomeId(client);
  expect(running.engine.getPlayerRoomId(id)).toBe('town-square');
  setGold(running.engine, id, gold);
  return { client, id };
}

describe('the shop outside the merchant\'s room', () => {
  it.each(['list', 'buy draught', 'sell draught'])(
    'refuses %s in another room and changes nothing',
    async (input) => {
      const running = await start();
      const { client, id } = await shopper(running, 'Ada');
      const draught = created(running.engine, id, 'healing-draught');
      say(client, 'east');
      expect(running.engine.getPlayerRoomId(id)).toBe('forest-path');

      expect(answerTo(client, input)).toEqual([{ type: 'error', content: NOBODY }]);
      expect(goldOf(running.engine, id)).toBe(100);
      expect(running.engine.getInventory(id)?.map((item) => item.id)).toEqual([draught.id]);
    },
  );
});

describe('list', () => {
  it('shows what he sells, what he buys, and the gold carried', async () => {
    const running = await start();
    const { client } = await shopper(running, 'Bea', 37);

    expect(answerTo(client, 'list')).toEqual([
      {
        type: 'narrative',
        content: [
          'The Old Merchant sells:',
          '- Healing Draught: 12 gold',
          '- Iron Sword: 60 gold',
          'The Old Merchant buys:',
          '- Healing Draught: 6 gold',
          '- Iron Sword: 30 gold',
          '- Rusty Sword: 5 gold',
          'You have 37 gold.',
          'Type buy <item> or sell <item> to trade.',
        ].join('\n'),
      },
    ]);
  });

  it('says so when the purse is unreadable instead of claiming it is empty', async () => {
    const running = await start();
    const { client } = await shopper(running, 'Cleo', 0);
    setGold(running.engine, welcomeId(client), 'lots');

    const [answer] = answerTo(client, 'list');

    expect(answer?.type).toBe('narrative');
    expect(answer?.content).toContain('There is no readable record of your gold.');
    expect(answer?.content).not.toContain('You have');
  });
});

describe('buy', () => {
  it.each([
    ['healing draught', 'healing-draught', 12, 88],
    ['iron sword', 'iron-sword', 60, 40],
  ])('hands over the %s for its price and republishes gold', async (name, protoId, price, left) => {
    const running = await start();
    const { client, id } = await shopper(running, 'Dov');

    expect(answerTo(client, `buy ${name}`)).toEqual([
      {
        type: 'narrative',
        content: `You buy the ${name.replace(/\b\w/g, (c) => c.toUpperCase())} for ${price} gold.`,
      },
    ]);
    expect(goldOf(running.engine, id)).toBe(left);
    expect(pack(running.engine, id)).toEqual([protoId]);
    expect(goldStat(client)).toEqual({ id: 'gold', label: 'Gold', value: left });
  });

  it('matches a partial name and ignores case', async () => {
    const running = await start();
    const { client, id } = await shopper(running, 'Eli');

    say(client, 'buy IRON');

    expect(pack(running.engine, id)).toEqual(['iron-sword']);
  });

  it('spends exactly what the purse holds', async () => {
    const running = await start();
    const { client, id } = await shopper(running, 'Fay', 12);

    say(client, 'buy draught');

    expect(goldOf(running.engine, id)).toBe(0);
    expect(pack(running.engine, id)).toEqual(['healing-draught']);
  });

  it('refuses when gold is short, writing nothing and handing nothing over', async () => {
    const running = await start();
    const { client, id } = await shopper(running, 'Gus', 59);
    const writes = vi.spyOn(running.engine, 'setPlayerValue');
    const creates = vi.spyOn(running.engine, 'createItem');

    expect(answerTo(client, 'buy iron sword')).toEqual([
      { type: 'error', content: 'The Iron Sword costs 60 gold, and you have 59.' },
    ]);
    expect(writes).not.toHaveBeenCalled();
    expect(creates).not.toHaveBeenCalled();
    expect(goldOf(running.engine, id)).toBe(59);
    expect(pack(running.engine, id)).toEqual([]);
  });

  it('refuses a name he does not sell, including the sword he only buys', async () => {
    const running = await start();
    const { client, id } = await shopper(running, 'Hal');
    const expected = [
      {
        type: 'error',
        content: "The Old Merchant sells nothing called 'rusty sword'. For sale: Healing Draught, Iron Sword.",
      },
    ];

    expect(answerTo(client, 'buy rusty sword')).toEqual(expected);
    expect(answerTo(client, 'buy dragon')[0]?.content).toBe(
      "The Old Merchant sells nothing called 'dragon'. For sale: Healing Draught, Iron Sword.",
    );
    expect(goldOf(running.engine, id)).toBe(100);
    expect(pack(running.engine, id)).toEqual([]);
  });

  it('asks what to buy when given nothing, and the same for blank arguments', async () => {
    const running = await start();
    const { client, id } = await shopper(running, 'Ida');

    expect(answerTo(client, 'buy')).toEqual([
      { type: 'error', content: 'Buy what? Try: buy draught.' },
    ]);
    expect(answerTo(client, 'buy   ')).toEqual([
      { type: 'error', content: 'Buy what? Try: buy draught.' },
    ]);
    expect(goldOf(running.engine, id)).toBe(100);
  });

  it('resolves an ambiguous name by the first ware that matches, preferring a prefix', async () => {
    const running = await start();
    const { client, id } = await shopper(running, 'Jo', 200);

    // 'd' is inside both names and starts neither: the first listed wins.
    say(client, 'buy d');
    // 'i' starts only Iron Sword, though it is inside Healing Draught as well.
    say(client, 'buy i');

    expect(pack(running.engine, id)).toEqual(['healing-draught', 'iron-sword']);
    expect(goldOf(running.engine, id)).toBe(200 - 12 - 60);
  });

  it('refunds the price when the item cannot be made, and logs the fault', async () => {
    const errors: string[] = [];
    const running = await start(undefined, recordingLogger(errors));
    const { client, id } = await shopper(running, 'Kit');
    const real = running.engine.createItem.bind(running.engine);
    vi.spyOn(running.engine, 'createItem').mockImplementation((protoId, place) =>
      place.kind === 'player' ? { status: 'no-place' } : real(protoId, place),
    );

    // The command reports the fault by throwing after it has answered, so the
    // engine adds its generic line behind the specific one.
    expect(answerTo(client, 'buy iron sword')).toEqual([
      {
        type: 'error',
        content:
          'The Iron Sword could not be handed over, so your 60 gold is given back. You have 100 gold.',
      },
      { type: 'error', content: "Something went wrong running 'buy'." },
    ]);
    expect(goldOf(running.engine, id)).toBe(100);
    expect(pack(running.engine, id)).toEqual([]);
    expect(goldStat(client)).toEqual({ id: 'gold', label: 'Gold', value: 100 });
    expect(errors.some((line) => line.includes('Could not make iron-sword'))).toBe(true);
  });
});

describe('sell', () => {
  it.each([
    ['healing-draught', 'Healing Draught', 6],
    ['iron-sword', 'Iron Sword', 30],
    ['rusty-sword', 'Rusty Sword', 5],
  ])('pays for a %s and takes it from the pack', async (protoId, name, price) => {
    const running = await start();
    const { client, id } = await shopper(running, 'Lena', 10);
    created(running.engine, id, protoId);

    expect(answerTo(client, `sell ${name.toLowerCase()}`)).toEqual([
      { type: 'narrative', content: `You sell the ${name} for ${price} gold.` },
    ]);
    expect(goldOf(running.engine, id)).toBe(10 + price);
    expect(pack(running.engine, id)).toEqual([]);
    expect(goldStat(client)).toEqual({ id: 'gold', label: 'Gold', value: 10 + price });
  });

  it('sells only the first match when two of a kind are carried', async () => {
    const running = await start();
    const { client, id } = await shopper(running, 'Max', 0);
    const first = created(running.engine, id, 'healing-draught');
    const second = created(running.engine, id, 'healing-draught');

    say(client, 'sell draught');

    expect(goldOf(running.engine, id)).toBe(6);
    expect(running.engine.getInventory(id)).toHaveLength(1);
    expect([first.id, second.id]).toContain(running.engine.getInventory(id)?.[0]?.id);
  });

  it('refuses what is not on his list, leaving it in the pack', async () => {
    const running = await start();
    const { client, id } = await shopper(running, 'Nell');
    const fountain = created(running.engine, id, 'fountain');

    expect(answerTo(client, 'sell fountain')).toEqual([
      { type: 'error', content: `The Old Merchant will not buy the ${fountain.name}.` },
    ]);
    expect(goldOf(running.engine, id)).toBe(100);
    expect(running.engine.getInventory(id)?.map((item) => item.id)).toEqual([fountain.id]);
  });

  it('lists what is carried when the name matches nothing, and says when nothing is', async () => {
    const running = await start();
    const { client, id } = await shopper(running, 'Odo');

    expect(answerTo(client, 'sell draught')).toEqual([
      { type: 'error', content: 'You are not carrying anything to sell.' },
    ]);

    created(running.engine, id, 'rusty-sword');
    expect(answerTo(client, 'sell draught')).toEqual([
      {
        type: 'error',
        content: "You have nothing called 'draught'. You are carrying: Rusty Sword.",
      },
    ]);
    expect(answerTo(client, 'sell')).toEqual([
      { type: 'error', content: 'Sell what? Try: sell sword.' },
    ]);
  });

  it('refuses the wielded weapon, and sells it once it is put away', async () => {
    const running = await start();
    const { client, id } = await shopper(running, 'Pru', 60);
    say(client, 'buy iron sword');
    say(client, 'equip iron');
    const sword = running.engine.getInventory(id)?.[0];
    expect(running.engine.getPlayerValue(id, 'wielding')).toBe(sword?.id);

    expect(answerTo(client, 'sell iron sword')).toEqual([
      {
        type: 'error',
        content: 'You are wielding the Iron Sword. Type remove to put it away before you sell it.',
      },
    ]);
    expect(goldOf(running.engine, id)).toBe(0);
    expect(running.engine.getInventory(id)?.map((item) => item.id)).toEqual([sword?.id]);
    expect(running.engine.getPlayerValue(id, 'wielding')).toBe(sword?.id);

    say(client, 'remove');

    expect(answerTo(client, 'sell iron sword')).toEqual([
      { type: 'narrative', content: 'You sell the Iron Sword for 30 gold.' },
    ]);
    expect(goldOf(running.engine, id)).toBe(30);
    expect(pack(running.engine, id)).toEqual([]);
  });

  it('sells the spare when the name lands on the wielded copy, and keeps the one in hand', async () => {
    const running = await start();
    const { client, id } = await shopper(running, 'Posy', 0);
    // Made first, so it is the first match for the name and the one equip takes.
    const held = created(running.engine, id, 'iron-sword');
    const spare = created(running.engine, id, 'iron-sword');
    say(client, 'equip iron');
    expect(running.engine.getPlayerValue(id, 'wielding')).toBe(held.id);

    expect(answerTo(client, 'sell iron sword')).toEqual([
      { type: 'narrative', content: 'You sell the Iron Sword for 30 gold.' },
    ]);
    expect(goldOf(running.engine, id)).toBe(30);
    expect(running.engine.getInventory(id)?.map((item) => item.id)).toEqual([held.id]);
    expect(running.engine.getInventory(id)?.map((item) => item.id)).not.toContain(spare.id);
    expect(running.engine.getPlayerValue(id, 'wielding')).toBe(held.id);

    // With the spare gone the name lands on the blade in hand alone, and that
    // one is still refused.
    expect(answerTo(client, 'sell iron sword')).toEqual([
      {
        type: 'error',
        content: 'You are wielding the Iron Sword. Type remove to put it away before you sell it.',
      },
    ]);
    expect(goldOf(running.engine, id)).toBe(30);
    expect(running.engine.getInventory(id)?.map((item) => item.id)).toEqual([held.id]);
  });

  it('does not sell a different thing in place of the wielded weapon', async () => {
    const running = await start();
    const { client, id } = await shopper(running, 'Pim', 0);
    const held = created(running.engine, id, 'iron-sword');
    const other = created(running.engine, id, 'rusty-sword');
    say(client, 'equip iron');
    expect(running.engine.getPlayerValue(id, 'wielding')).toBe(held.id);

    // A Rusty Sword is a sword he would buy, but it is not a spare of this one.
    expect(answerTo(client, 'sell iron')).toEqual([
      {
        type: 'error',
        content: 'You are wielding the Iron Sword. Type remove to put it away before you sell it.',
      },
    ]);
    expect(goldOf(running.engine, id)).toBe(0);
    expect(running.engine.getInventory(id)?.map((item) => item.id)).toEqual([held.id, other.id]);
  });

  it('puts a fresh copy back when the payment fails, leaving gold as it was', async () => {
    const errors: string[] = [];
    const running = await start(undefined, recordingLogger(errors));
    const { client, id } = await shopper(running, 'Quill', 7);
    const original = created(running.engine, id, 'iron-sword');
    const real = running.engine.setPlayerValue.bind(running.engine);
    vi.spyOn(running.engine, 'setPlayerValue').mockImplementation((playerId, key, value) =>
      key === 'gold' ? { status: 'invalid-value' } : real(playerId, key, value),
    );

    expect(answerTo(client, 'sell iron sword')).toEqual([
      {
        type: 'error',
        content: 'The sale of the Iron Sword fell through, and it is back in your pack.',
      },
      { type: 'error', content: "Something went wrong running 'sell'." },
    ]);
    vi.restoreAllMocks();
    expect(goldOf(running.engine, id)).toBe(7);
    const held = running.engine.getInventory(id) ?? [];
    expect(held.map((item) => item.protoId)).toEqual(['iron-sword']);
    expect(held[0]?.id).not.toBe(original.id);
    expect(errors.some((line) => line.includes('Could not store gold'))).toBe(true);
  });
});

describe('a bought iron sword in a fight', () => {
  async function armedAndInCave(
    running: IRunning,
    username: string,
  ): Promise<IMemoryClient> {
    const { client } = await shopper(running, username, 60);
    say(client, 'buy iron sword');
    say(client, 'equip iron');
    say(client, 'east');
    say(client, 'northeast');
    return client;
  }

  it('hits for 13 at the top of the range', async () => {
    const running = await start();
    const client = await armedAndInCave(running, 'Rex');

    say(client, 'attack goblin');
    stubRandom(HIGH, 0, HIGH);
    round(running.engine);

    expect(running.engine.getCharacterValue('goblin', 'health')).toBe(GOBLIN_HEALTH - 13);
  });

  it('hits for 8 at the bottom of the range', async () => {
    const running = await start();
    const client = await armedAndInCave(running, 'Sia');

    say(client, 'attack goblin');
    stubRandom(LOW, 0, HIGH);
    round(running.engine);

    expect(running.engine.getCharacterValue('goblin', 'health')).toBe(GOBLIN_HEALTH - 8);
  });
});

describe('the merchant himself', () => {
  it('still answers interact with his greeting as dialogue', async () => {
    const running = await start();
    const { client } = await shopper(running, 'Tam');

    const mark = client.received.length;
    say(client, 'interact merchant');
    const spoken = client.received
      .slice(mark)
      .flatMap((message: ServerMessage) => (message.type === 'game:output' ? [message.data] : []));

    expect(spoken).toHaveLength(1);
    expect(spoken[0]?.type).toBe('dialogue');
    expect(spoken[0]?.from).toBe('Old Merchant');
    expect(spoken[0]?.content).toBe(oldMerchant.dialogue?.greeting);
  });
});

describe('help', () => {
  it('lists list, buy and sell with their descriptions', async () => {
    const running = await start();
    const { client } = await shopper(running, 'Uma');

    const listing = answerTo(client, 'help').at(-1)?.content ?? '';

    expect(listing).toMatch(/^\s+list\s+See what the merchant here sells, what he pays, and your gold\.$/m);
    expect(listing).toMatch(/^\s+buy <item>\s+Buy something the merchant here sells\.$/m);
    expect(listing).toMatch(/^\s+sell <item>\s+Sell something you are carrying to the merchant here\.$/m);
  });
});

describe('a restart', () => {
  it('keeps bought items and the gold left across an engine restart on the same file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mudloom-demo-shop-'));
    directories.push(dir);
    const dbPath = join(dir, 'world.db');

    const first = await start(makeSqliteStores({ dbPath, logger: silentLogger }));
    const { client, id } = await shopper(first, 'Vera', 100);
    say(client, 'buy iron sword');
    say(client, 'buy draught');
    const ids = first.engine.getInventory(id)?.map((item) => item.id).sort();
    expect(ids).toHaveLength(2);
    client.close();
    await first.engine.stop();

    const second = await start(makeSqliteStores({ dbPath, logger: silentLogger }));
    const returned = await second.join('Vera');

    expect(welcomeId(returned)).toBe(id);
    expect(goldOf(second.engine, id)).toBe(28);
    expect(second.engine.getInventory(id)?.map((item) => item.id).sort()).toEqual(ids);
    expect(pack(second.engine, id).sort()).toEqual(['healing-draught', 'iron-sword']);
  });
});

describe('what stays on the server', () => {
  it('keeps prices and gold out of the room and the public player', async () => {
    const running = await start();
    const { id } = await shopper(running, 'Wes');

    expect(Object.keys(running.engine.getPlayer(id) ?? {}).sort()).toEqual(['id', 'username']);
    expect(JSON.stringify(running.engine.getRoom('town-square'))).not.toMatch(/prices|gold/i);
  });
});
