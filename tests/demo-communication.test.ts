import { setImmediate } from 'node:timers';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { GameOutput } from '@mudloom/shared';

import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type { ServerMessage } from '../packages/server/src/net/transport.ts';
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
// tell, shout and emote commands.
const gamePath = join(import.meta.dirname, '..', 'game');

// A pulse period the engine's own timer will never reach during a test.
const IDLE_PULSE_MS = 2_000_000_000;

function tick(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await tick();
  }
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

interface IPerson {
  readonly client: IMemoryClient;
  readonly id: string;
}

interface IRunning {
  readonly engine: GameEngine;
  join(username: string): Promise<IPerson>;
}

async function start(): Promise<IRunning> {
  const transport = new MemoryTransport();
  const engine = new GameEngine({
    name: 'Demo Communication Test World',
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

function outputs(client: IMemoryClient): GameOutput[] {
  return client.received.flatMap((message: ServerMessage) =>
    message.type === 'game:output' ? [message.data] : [],
  );
}

function say(person: IPerson, input: string): void {
  person.client.send({ type: 'player:command', input });
}

// Everything a client is sent from here on, read when the test asks.
function watch(person: IPerson): () => GameOutput[] {
  const before = outputs(person.client).length;
  return () => outputs(person.client).slice(before);
}

// Sends one command and returns what the sender alone was sent for it.
async function answerTo(person: IPerson, input: string): Promise<GameOutput[]> {
  const read = watch(person);
  say(person, input);
  await settle();
  return read();
}

describe('tell', () => {
  it('delivers the sent line to the sender and the received line to the recipient only', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const bea = await running.join('Bea');
    const cy = await running.join('Cy');
    const adaSees = watch(ada);
    const beaSees = watch(bea);
    const cySees = watch(cy);

    say(ada, 'tell Bea hi there');
    await settle();

    expect(adaSees()).toEqual([{ type: 'dialogue', content: 'You tell Bea: hi there' }]);
    expect(beaSees()).toEqual([{ type: 'dialogue', content: 'Ada tells you: hi there' }]);
    expect(cySees()).toEqual([]);
  });

  it('reaches a recipient standing in another room and nobody else', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const bea = await running.join('Bea');
    const cy = await running.join('Cy');
    say(bea, 'east');
    await settle();
    const adaSees = watch(ada);
    const beaSees = watch(bea);
    const cySees = watch(cy);

    say(ada, 'tell Bea over here');
    await settle();

    expect(adaSees().map((o) => o.content)).toEqual(['You tell Bea: over here']);
    expect(beaSees().map((o) => o.content)).toEqual(['Ada tells you: over here']);
    expect(cySees()).toEqual([]);
  });

  it('resolves the name case-insensitively', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const bea = await running.join('Bea');
    const beaSees = watch(bea);

    const sent = await answerTo(ada, 'tell bEA hi there');

    expect(sent).toEqual([{ type: 'dialogue', content: 'You tell Bea: hi there' }]);
    expect(beaSees()).toEqual([{ type: 'dialogue', content: 'Ada tells you: hi there' }]);
  });

  it('resolves a unique prefix of the name', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const bea = await running.join('Beatrice');
    const beaSees = watch(bea);

    const sent = await answerTo(ada, 'tell bea hi there');

    expect(sent).toEqual([{ type: 'dialogue', content: 'You tell Beatrice: hi there' }]);
    expect(beaSees()).toEqual([{ type: 'dialogue', content: 'Ada tells you: hi there' }]);
  });

  it('reaches a player by a unique start of their name', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const pell = await running.join('Pellmarsh');
    const pellSees = watch(pell);

    const sent = await answerTo(ada, 'tell pell hello');

    expect(sent).toEqual([{ type: 'dialogue', content: 'You tell Pellmarsh: hello' }]);
    expect(pellSees()).toEqual([{ type: 'dialogue', content: 'Ada tells you: hello' }]);
  });

  it('refuses with a prompt when given no arguments', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const bea = await running.join('Bea');
    const beaSees = watch(bea);

    const sent = await answerTo(ada, 'tell');

    expect(sent).toEqual([
      { type: 'error', content: 'Tell whom what? Try: tell <name> <message>.' },
    ]);
    expect(beaSees()).toEqual([]);
  });

  it('refuses a name with no message and says the name back as spelled', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const bea = await running.join('Bea');
    const beaSees = watch(bea);

    const sent = await answerTo(ada, 'tell bea');

    expect(sent).toEqual([
      { type: 'error', content: 'Tell Bea what? Try: tell <name> <message>.' },
    ]);
    expect(beaSees()).toEqual([]);
  });

  it('refuses when nobody online answers to the name', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const bea = await running.join('Bea');
    const beaSees = watch(bea);

    const sent = await answerTo(ada, 'tell zed hello');

    expect(sent).toEqual([
      { type: 'error', content: "Nobody online answers to 'zed'. Type who to see who is." },
    ]);
    expect(beaSees()).toEqual([]);
  });

  it('refuses to tell oneself anything', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const bea = await running.join('Bea');
    const beaSees = watch(bea);

    const sent = await answerTo(ada, 'tell ada hello');

    expect(sent).toEqual([{ type: 'error', content: 'You cannot tell yourself anything.' }]);
    expect(beaSees()).toEqual([]);
  });
});

describe('shout', () => {
  it('tells the speaker once and every other player once, wherever they stand', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const bea = await running.join('Bea');
    const cy = await running.join('Cy');
    say(cy, 'east');
    await settle();
    const adaSees = watch(ada);
    const beaSees = watch(bea);
    const cySees = watch(cy);

    say(ada, 'shout hello all');
    await settle();

    expect(adaSees()).toEqual([{ type: 'dialogue', content: 'You shout: hello all' }]);
    expect(beaSees()).toEqual([{ type: 'dialogue', content: 'Ada shouts: hello all' }]);
    expect(cySees()).toEqual([{ type: 'dialogue', content: 'Ada shouts: hello all' }]);
  });

  it('refuses a blank shout and sends nothing to anyone else', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const bea = await running.join('Bea');
    const beaSees = watch(bea);

    const sent = await answerTo(ada, 'shout');
    const spaced = await answerTo(ada, 'shout    ');

    const expected = [{ type: 'error', content: 'Shout what? Try: shout hello.' }];
    expect(sent).toEqual(expected);
    expect(spaced).toEqual(expected);
    expect(beaSees()).toEqual([]);
  });
});

describe('emote', () => {
  it('shows one narrative line to everyone in the actor room, the actor included', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const bea = await running.join('Bea');
    const cy = await running.join('Cy');
    say(cy, 'east');
    await settle();
    const adaSees = watch(ada);
    const beaSees = watch(bea);
    const cySees = watch(cy);

    say(ada, 'emote waves cheerfully');
    await settle();

    expect(adaSees()).toEqual([{ type: 'narrative', content: 'Ada waves cheerfully' }]);
    expect(beaSees()).toEqual([{ type: 'narrative', content: 'Ada waves cheerfully' }]);
    expect(cySees()).toEqual([]);
  });

  it('refuses a blank emote and sends nothing to the room', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const bea = await running.join('Bea');
    const beaSees = watch(bea);

    const sent = await answerTo(ada, 'emote');

    expect(sent).toEqual([{ type: 'error', content: 'Emote what? Try: emote waves.' }]);
    expect(beaSees()).toEqual([]);
  });
});

describe('plain text output', () => {
  const markup = '<b>hi</b> & stuff';

  it('delivers markup-like characters verbatim through tell', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const bea = await running.join('Bea');
    const beaSees = watch(bea);

    const sent = await answerTo(ada, `tell Bea ${markup}`);

    expect(sent.map((o) => o.content)).toEqual([`You tell Bea: ${markup}`]);
    expect(beaSees().map((o) => o.content)).toEqual([`Ada tells you: ${markup}`]);
  });

  it('delivers markup-like characters verbatim through shout', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const bea = await running.join('Bea');
    const beaSees = watch(bea);

    const sent = await answerTo(ada, `shout ${markup}`);

    expect(sent.map((o) => o.content)).toEqual([`You shout: ${markup}`]);
    expect(beaSees().map((o) => o.content)).toEqual([`Ada shouts: ${markup}`]);
  });

  it('delivers markup-like characters verbatim through emote', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const bea = await running.join('Bea');
    const beaSees = watch(bea);

    const sent = await answerTo(ada, `emote ${markup}`);

    expect(sent.map((o) => o.content)).toEqual([`Ada ${markup}`]);
    expect(beaSees().map((o) => o.content)).toEqual([`Ada ${markup}`]);
  });
});
