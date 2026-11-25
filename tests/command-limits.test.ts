import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers';

import { afterEach, describe, expect, it } from 'vitest';

import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type { ServerMessage } from '../packages/server/src/net/transport.ts';
// In-memory stores: isolation with nothing on disk, never the project's data/.
import { makeSqliteStores } from '../storage/src/index.ts';
import { MemoryTransport } from '../transports/memory/index.ts';
import type { IMemoryClient } from '../transports/memory/index.ts';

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

// Waits on the observed condition, not on a duration. The bound only turns a
// condition that never holds into a failure instead of a hang.
async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 1000; i += 1) {
    if (condition()) {
      return;
    }
    await tick();
  }
  throw new Error('Condition never held.');
}

async function boot(): Promise<MemoryTransport> {
  const dir = await makeWorld();
  const transport = new MemoryTransport();
  const engine = new GameEngine({
    name: 'Command Limits Test World',
    gamePath: dir,
    logger: silent,
    stores: makeSqliteStores({ dbPath: ':memory:', logger: silent }),
    transports: [transport],
  });
  engines.push(engine);
  await engine.loadWorld();
  await engine.start();
  return transport;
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
