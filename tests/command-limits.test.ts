import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate, setTimeout } from 'node:timers';

import { afterEach, describe, expect, it } from 'vitest';

import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { GameEngineConfig } from '../packages/server/src/engine/GameEngine.ts';
import type { CommandLimit } from '../packages/server/src/net/ConnectionHandler.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type { ServerMessage } from '../packages/server/src/net/transport.ts';
// In-memory stores: isolation with nothing on disk, never the project's data/.
import { makeSqliteStores } from '../packages/storage-sqlite/src/index.ts';
import { MemoryTransport } from '../packages/transport-memory/src/index.ts';
import type { IMemoryClient } from '../packages/transport-memory/src/index.ts';

const MAX_COMMAND_LENGTH = 2048;
const TOO_LONG = 'That command is too long. A command is at most 2048 characters.';

const HUB_SOURCE = `
export default { id: 'hub', name: 'Hub', start: true, exits: {} };
`;
// Reports what it received, so a test can tell a command that ran from one that
// never did, and whether it was handed the whole line.
const ECHO_SOURCE = `
export default {
  name: 'echo',
  description: 'Reports the length of its argument.',
  usage: 'echo <text>',
  execute(playerId, args, engine) {
    engine.sendTo(playerId, { type: 'info', content: 'echo:' + args.join(' ').length });
  },
};
`;
// Sends its argument back as it was handed over, so a test can read what the
// command was given character by character.
const MIRROR_SOURCE = `
export default {
  name: 'mirror',
  description: 'Sends its argument back.',
  usage: 'mirror <text>',
  execute(playerId, args, engine) {
    engine.sendTo(playerId, { type: 'info', content: 'mirror:' + args.join(' ') });
  },
};
`;
const PING_SOURCE = `
export default {
  name: 'ping',
  description: 'Answers pong.',
  usage: 'ping',
  execute(playerId, args, engine) {
    engine.sendTo(playerId, { type: 'info', content: 'pong' });
  },
};
`;

// Nothing here asserts on logs, and a quiet suite is easier to read when it fails.
const silent: ILogger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

const directories: string[] = [];

async function makeWorld(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'mudloom-command-limits-'));
  directories.push(dir);
  await mkdir(join(dir, 'rooms'));
  await mkdir(join(dir, 'commands'));
  await writeFile(join(dir, 'rooms', 'hub.ts'), HUB_SOURCE, 'utf8');
  await writeFile(join(dir, 'commands', 'echo.ts'), ECHO_SOURCE, 'utf8');
  await writeFile(join(dir, 'commands', 'mirror.ts'), MIRROR_SOURCE, 'utf8');
  await writeFile(join(dir, 'commands', 'ping.ts'), PING_SOURCE, 'utf8');
  return dir;
}

const clients: IMemoryClient[] = [];
const engines: GameEngine[] = [];

afterEach(async () => {
  // Even after a failed assertion: a hang here is something holding the loop.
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

function tick(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

// Waits on the observed condition, not on a duration. The deadline only turns a
// condition that never holds into a failure instead of a hang. It is a time and
// not a count of turns of the loop: what a test waits on can cross a real
// socket, and how many turns that takes depends on the machine — a bound of
// turns that holds on a laptop runs out on a slower CI runner first.
const UNTIL_MS = 5000;

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + UNTIL_MS;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error('Condition never held.');
    }
    await tick();
  }
}

// The rate-limit options go in as a partial config, spread over the defaults so a
// test that leaves one out is leaving the option out and not setting it to undefined.
async function bootEngine(
  extra: Partial<GameEngineConfig> = {},
): Promise<{ engine: GameEngine; transport: MemoryTransport }> {
  const dir = await makeWorld();
  const transport = new MemoryTransport();
  const engine = new GameEngine({
    name: 'Command Limits Test World',
    gamePath: dir,
    logger: silent,
    stores: makeSqliteStores({ dbPath: ':memory:', logger: silent }),
    transports: [transport],
    ...extra,
  });
  engines.push(engine);
  await engine.loadWorld();
  await engine.start();
  return { engine, transport };
}

async function boot(): Promise<MemoryTransport> {
  return (await bootEngine()).transport;
}

function hasWelcome(client: IMemoryClient): boolean {
  return client.received.some((m: ServerMessage) => m.type === 'game:welcome');
}

async function joinGame(transport: MemoryTransport, username: string): Promise<IMemoryClient> {
  const client = transport.connect();
  clients.push(client);
  client.send({ type: 'player:join', username });
  await until(() => hasWelcome(client));
  return client;
}

// Every game:output received so far, as type and content.
function outputs(client: IMemoryClient): { type: string; content: string }[] {
  const result: { type: string; content: string }[] = [];
  for (const message of client.received) {
    if (message.type === 'game:output') {
      result.push({ type: message.data.type, content: message.data.content });
    }
  }
  return result;
}

// The outputs that come after the ones already seen, so a test looks only at
// what one command caused.
function outputsAfter(client: IMemoryClient, seen: number): { type: string; content: string }[] {
  return outputs(client).slice(seen);
}

// `echo ` plus a payload sized so the whole line is exactly `total` code units.
function echoLine(unit: string, total: number): string {
  const prefix = 'echo ';
  return prefix + unit.repeat((total - prefix.length) / unit.length);
}

describe('the command length limit', () => {
  it('runs a line of exactly 2048 code units and hands the command the whole line', async () => {
    const client = await joinGame(await boot(), 'ada');
    const line = echoLine('a', MAX_COMMAND_LENGTH);
    expect(line.length).toBe(MAX_COMMAND_LENGTH);
    const seen = outputs(client).length;

    client.send({ type: 'player:command', input: line });
    await until(() => outputsAfter(client, seen).length >= 1);

    expect(outputsAfter(client, seen)).toEqual([
      { type: 'info', content: `echo:${MAX_COMMAND_LENGTH - 'echo '.length}` },
    ]);
  });

  it('refuses a line of 2049 code units with one error and does not run the command', async () => {
    const client = await joinGame(await boot(), 'ada');
    const line = echoLine('a', MAX_COMMAND_LENGTH + 1);
    expect(line.length).toBe(MAX_COMMAND_LENGTH + 1);
    const seen = outputs(client).length;

    client.send({ type: 'player:command', input: line });
    // Commands are handled in order, so the answer to the second one arriving
    // proves everything the first one was going to cause has already arrived.
    client.send({ type: 'player:command', input: 'ping' });
    await until(() => outputs(client).some((o) => o.content === 'pong'));

    expect(outputsAfter(client, seen)).toEqual([
      { type: 'error', content: TOO_LONG },
      { type: 'info', content: 'pong' },
    ]);
    expect(outputs(client).some((o) => o.content.startsWith('echo:'))).toBe(false);
  });

  it('counts UTF-16 code units, not characters', async () => {
    const client = await joinGame(await boot(), 'ada');
    const seen = outputs(client).length;

    // 'echo ' is 5 units and each emoji is 2, so 1021 emoji and one letter land
    // exactly on the limit while being only 1027 characters. One more letter
    // is over it.
    const atLimit = 'echo ' + '😀'.repeat(1021) + 'a';
    const overLimit = atLimit + 'b';
    expect(atLimit.length).toBe(MAX_COMMAND_LENGTH);
    expect(overLimit.length).toBe(MAX_COMMAND_LENGTH + 1);

    client.send({ type: 'player:command', input: overLimit });
    client.send({ type: 'player:command', input: atLimit });
    await until(() => outputsAfter(client, seen).length >= 2);

    expect(outputsAfter(client, seen)).toEqual([
      { type: 'error', content: TOO_LONG },
      { type: 'info', content: `echo:${MAX_COMMAND_LENGTH - 'echo '.length}` },
    ]);
  });

  it('keeps the session usable after a refusal', async () => {
    const client = await joinGame(await boot(), 'ada');

    client.send({ type: 'player:command', input: echoLine('a', MAX_COMMAND_LENGTH + 1) });
    await until(() => outputs(client).some((o) => o.content === TOO_LONG));
    const seen = outputs(client).length;

    client.send({ type: 'player:command', input: 'echo hi' });
    await until(() => outputsAfter(client, seen).length >= 1);
    expect(outputsAfter(client, seen)).toEqual([{ type: 'info', content: 'echo:2' }]);
  });

  it('sends nothing to a connection that never joined', async () => {
    const transport = await boot();
    const stranger = transport.connect();
    clients.push(stranger);
    stranger.send({ type: 'player:command', input: echoLine('a', MAX_COMMAND_LENGTH + 1) });

    // Messages are handled in order: once this join is answered, the long
    // command before it has been handled too.
    stranger.send({ type: 'player:join', username: 'late' });
    await until(() => hasWelcome(stranger));

    expect(outputs(stranger).some((o) => o.content === TOO_LONG)).toBe(false);
  });
});

// The embeddings, overrides and isolates, written as escapes so that none of
// them sits invisibly in this file.
const DIRECTION_CONTROLS = [
  '\u202a',
  '\u202b',
  '\u202c',
  '\u202d',
  '\u202e',
  '\u2066',
  '\u2067',
  '\u2068',
  '\u2069',
];

describe('direction controls in a command line', () => {
  it('takes an override out of the line before the command is handed it', async () => {
    const client = await joinGame(await boot(), 'ada');
    const seen = outputs(client).length;

    client.send({ type: 'player:command', input: 'mirror hello \u202eolleh' });
    await until(() => outputsAfter(client, seen).length >= 1);

    expect(outputsAfter(client, seen)).toEqual([{ type: 'info', content: 'mirror:hello olleh' }]);
  });

  it.each(DIRECTION_CONTROLS.map((control) => [control.codePointAt(0)?.toString(16), control]))(
    'takes out U+%s wherever it sits',
    async (_code, control) => {
      const client = await joinGame(await boot(), 'ada');
      const seen = outputs(client).length;

      client.send({ type: 'player:command', input: `${control}mirror a${control}b${control}` });
      await until(() => outputsAfter(client, seen).length >= 1);

      expect(outputsAfter(client, seen)).toEqual([{ type: 'info', content: 'mirror:ab' }]);
    },
  );

  it('leaves right-to-left text and the direction marks as they were typed', async () => {
    const client = await joinGame(await boot(), 'ada');
    const seen = outputs(client).length;
    // Hebrew and Arabic letters, then the three marks that reorder nothing.
    const text = '\u05e9\u05dc\u05d5\u05dd \u0645\u0631\u062d\u0628\u0627 a\u200eb\u200fc\u061cd';

    client.send({ type: 'player:command', input: `mirror ${text}` });
    await until(() => outputsAfter(client, seen).length >= 1);

    expect(outputsAfter(client, seen)).toEqual([{ type: 'info', content: `mirror:${text}` }]);
  });

  it('reads a line of nothing but controls as a blank one', async () => {
    const client = await joinGame(await boot(), 'ada');
    const seen = outputs(client).length;

    client.send({ type: 'player:command', input: DIRECTION_CONTROLS.join('') });
    // Commands are handled in order, so the pong proves the line before it has
    // been answered with whatever it was going to be answered with.
    client.send({ type: 'player:command', input: 'ping' });
    await until(() => outputs(client).some((o) => o.content === 'pong'));

    expect(outputsAfter(client, seen)).toEqual([{ type: 'info', content: 'pong' }]);
  });

  it('measures the length of what arrived, controls included', async () => {
    const client = await joinGame(await boot(), 'ada');
    const seen = outputs(client).length;
    // 2048 code units of command and one control: over the limit as sent,
    // although it would fit once the control was gone.
    const line = echoLine('a', MAX_COMMAND_LENGTH) + '\u202e';
    expect(line.length).toBe(MAX_COMMAND_LENGTH + 1);

    client.send({ type: 'player:command', input: line });
    client.send({ type: 'player:command', input: 'ping' });
    await until(() => outputs(client).some((o) => o.content === 'pong'));

    expect(outputsAfter(client, seen)).toEqual([
      { type: 'error', content: TOO_LONG },
      { type: 'info', content: 'pong' },
    ]);
  });
});

const TOO_FAST = 'You are sending commands too fast. What you send is ignored for a moment.';

// Large enough that the window cannot roll during a test that is not about it.
// The memory transport delivers synchronously, so a burst lands in one pulse.
const SLOW_PULSE_MS = 60_000;

function pongs(client: IMemoryClient): number {
  return outputs(client).filter((o) => o.content === 'pong').length;
}

function tooFastErrors(client: IMemoryClient): number {
  return outputs(client).filter((o) => o.type === 'error' && o.content === TOO_FAST).length;
}

function sendPings(client: IMemoryClient, times: number): void {
  for (let i = 0; i < times; i += 1) {
    client.send({ type: 'player:command', input: 'ping' });
  }
}

async function waitForPulse(engine: GameEngine, pulse: number): Promise<void> {
  const deadline = Date.now() + 3000;
  while (engine.getPulseCount() < pulse) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for pulse ${pulse}.`);
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 1);
    });
  }
}

describe('the command rate limit', () => {
  it('lets every line through up to the limit, with no error', async () => {
    const { transport } = await bootEngine({
      pulseMs: SLOW_PULSE_MS,
      commandLimit: { commands: 3, perPulses: 10 },
    });
    const client = await joinGame(transport, 'ada');
    const seen = outputs(client).length;

    sendPings(client, 3);
    await until(() => pongs(client) >= 3);

    expect(outputsAfter(client, seen)).toEqual([
      { type: 'info', content: 'pong' },
      { type: 'info', content: 'pong' },
      { type: 'info', content: 'pong' },
    ]);
  });

  it('drops the line that goes over with one error and does not run the command', async () => {
    const { transport } = await bootEngine({
      pulseMs: SLOW_PULSE_MS,
      commandLimit: { commands: 3, perPulses: 10 },
    });
    const client = await joinGame(transport, 'ada');
    const seen = outputs(client).length;

    sendPings(client, 4);
    await until(() => tooFastErrors(client) >= 1);

    expect(outputsAfter(client, seen)).toEqual([
      { type: 'info', content: 'pong' },
      { type: 'info', content: 'pong' },
      { type: 'info', content: 'pong' },
      { type: 'error', content: TOO_FAST },
    ]);
  });

  it('warns once per window however many lines go over', async () => {
    const { transport } = await bootEngine({
      pulseMs: SLOW_PULSE_MS,
      commandLimit: { commands: 3, perPulses: 10 },
    });
    const client = await joinGame(transport, 'ada');
    const seen = outputs(client).length;

    sendPings(client, 13);
    // Handled in order and delivered synchronously: everything is already here.
    await tick();

    const after = outputsAfter(client, seen);
    expect(after.filter((o) => o.type === 'error')).toEqual([{ type: 'error', content: TOO_FAST }]);
    expect(after.filter((o) => o.content === 'pong')).toHaveLength(3);
    expect(after).toHaveLength(4);
  });

  it('lets lines through again once the window has passed, and warns again on going over in the next one', async () => {
    const perPulses = 3;
    const { engine, transport } = await bootEngine({
      pulseMs: 5,
      commandLimit: { commands: 2, perPulses },
    });
    const client = await joinGame(transport, 'ada');
    // Starting just after a boundary leaves the burst the rest of a pulse; it is
    // synchronous in any case, so it cannot straddle one.
    await waitForPulse(engine, engine.getPulseCount() + 1);
    const seen = outputs(client).length;

    const opened = engine.getPulseCount();
    sendPings(client, 3);
    expect(pongs(client)).toBe(2);
    expect(tooFastErrors(client)).toBe(1);

    await waitForPulse(engine, opened + perPulses);
    sendPings(client, 3);
    await tick();

    const after = outputsAfter(client, seen);
    expect(after.filter((o) => o.content === 'pong')).toHaveLength(4);
    expect(after.filter((o) => o.type === 'error')).toEqual([
      { type: 'error', content: TOO_FAST },
      { type: 'error', content: TOO_FAST },
    ]);
  });

  it('keeps the count across a takeover, so reconnecting is not a way round the limit', async () => {
    const { transport } = await bootEngine({
      pulseMs: SLOW_PULSE_MS,
      reconnectGracePulses: 40,
      commandLimit: { commands: 2, perPulses: 10 },
    });
    const first = await joinGame(transport, 'ada');
    const welcome = first.received.find((m) => m.type === 'game:welcome');
    if (welcome === undefined || welcome.type !== 'game:welcome') {
      throw new Error('Expected a game:welcome.');
    }
    sendPings(first, 2);
    expect(pongs(first)).toBe(2);
    expect(tooFastErrors(first)).toBe(0);

    first.close();
    const second = transport.connect();
    clients.push(second);
    second.send({ type: 'player:join', username: 'ada' });
    await until(() => hasWelcome(second));
    const seen = outputs(second).length;

    // The window is the same one, still unwarned: the reclaimed connection gets
    // the one error and nothing else, however many lines it sends.
    sendPings(second, 3);
    await tick();

    expect(outputsAfter(second, seen)).toEqual([{ type: 'error', content: TOO_FAST }]);
    expect(pongs(second)).toBe(0);
  });

  it('holds one flooding player to their own allowance and nobody else', async () => {
    const { transport } = await bootEngine({
      pulseMs: SLOW_PULSE_MS,
      commandLimit: { commands: 3, perPulses: 10 },
    });
    const flooder = await joinGame(transport, 'ada');
    const bystander = await joinGame(transport, 'bea');
    const seen = outputs(bystander).length;

    sendPings(flooder, 20);
    sendPings(bystander, 3);
    await tick();

    expect(pongs(flooder)).toBe(3);
    expect(tooFastErrors(flooder)).toBe(1);
    expect(outputsAfter(bystander, seen)).toEqual([
      { type: 'info', content: 'pong' },
      { type: 'info', content: 'pong' },
      { type: 'info', content: 'pong' },
    ]);
  });

  it('runs every line when no limit is configured', async () => {
    const { transport } = await bootEngine({ pulseMs: SLOW_PULSE_MS });
    const client = await joinGame(transport, 'ada');

    sendPings(client, 50);
    await tick();

    expect(pongs(client)).toBe(50);
    expect(tooFastErrors(client)).toBe(0);
  });

  it('counts blank and over-long lines against the allowance', async () => {
    const { transport } = await bootEngine({
      pulseMs: SLOW_PULSE_MS,
      commandLimit: { commands: 2, perPulses: 10 },
    });
    const client = await joinGame(transport, 'ada');
    const seen = outputs(client).length;

    client.send({ type: 'player:command', input: '' });
    client.send({ type: 'player:command', input: echoLine('a', MAX_COMMAND_LENGTH + 1) });
    sendPings(client, 1);
    await tick();

    const after = outputsAfter(client, seen);
    // The over-long line was admitted, so it got its own length refusal; the
    // ping is the one that went over.
    expect(after.filter((o) => o.content === TOO_LONG)).toHaveLength(1);
    expect(after.filter((o) => o.content === TOO_FAST)).toHaveLength(1);
    expect(after.some((o) => o.content === 'pong')).toBe(false);
  });
});

describe('the commandLimit option', () => {
  function buildWith(commandLimit: unknown): GameEngine {
    const config: GameEngineConfig = {
      name: 'Option Test World',
      gamePath: join(tmpdir(), 'mudloom-command-limits-never-loaded'),
      logger: silent,
      stores: makeSqliteStores({ dbPath: ':memory:', logger: silent }),
      transports: [],
    };
    // Cast through unknown on purpose: the entry point may run as authored with
    // nothing checking what it passes.
    return new GameEngine({ ...config, commandLimit: commandLimit as CommandLimit });
  }

  it.each<[string, unknown]>([
    ['zero commands', { commands: 0, perPulses: 10 }],
    ['zero perPulses', { commands: 3, perPulses: 0 }],
    ['negative commands', { commands: -1, perPulses: 10 }],
    ['fractional commands', { commands: 1.5, perPulses: 10 }],
    ['fractional perPulses', { commands: 3, perPulses: 2.5 }],
    ['NaN commands', { commands: Number.NaN, perPulses: 10 }],
    ['NaN perPulses', { commands: 3, perPulses: Number.NaN }],
    ['infinite perPulses', { commands: 3, perPulses: Number.POSITIVE_INFINITY }],
    ['a missing commands', { perPulses: 10 }],
    ['a missing perPulses', { commands: 3 }],
    ['a string for commands', { commands: '3', perPulses: 10 }],
    ['a number instead of an object', 5],
    ['null', null],
    ['a string instead of an object', 'fast'],
  ])('refuses %s at construction', (_label, value) => {
    expect(() => buildWith(value)).toThrow(/commandLimit/);
  });

  it('accepts a valid limit', () => {
    expect(() => buildWith({ commands: 3, perPulses: 10 })).not.toThrow();
  });
});
