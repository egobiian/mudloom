import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers';

import { afterEach, describe, expect, it } from 'vitest';

import type { GameOutput, WelcomePayload } from '@mudloom/shared';
import { PROTOCOL_VERSION } from '@mudloom/shared';
import { io as ioClient } from 'socket.io-client';
import type { Socket } from 'socket.io-client';

import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
// In-memory stores: isolation with nothing on disk, never the project's data/.
import { makeSqliteStores } from '../packages/storage-sqlite/src/index.ts';
import { SocketIOTransport } from '../packages/transport-socketio/src/index.ts';

const MAX_COMMAND_LENGTH = 2048;
const TOO_LONG = 'That command is too long. A command is at most 2048 characters.';

const HUB_SOURCE = `
export default { id: 'hub', name: 'Hub', start: true, exits: {} };
`;
// Reports the length of what it received, so a test can tell a command that
// ran from one that never did.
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

const silent: ILogger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

interface ITestClient {
  readonly socket: Socket;
  readonly outputs: GameOutput[];
  disconnected: boolean;
}

const directories: string[] = [];
const clients: ITestClient[] = [];
const engines: GameEngine[] = [];

afterEach(async () => {
  // Even after a failed assertion: a hang here is something holding the loop.
  for (const client of clients.splice(0)) {
    client.socket.close();
  }
  for (const engine of engines.splice(0)) {
    await engine.stop();
  }
  for (const dir of directories.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

// Waits on the observed condition, not on a duration. The bound only turns a
// condition that never holds into a failure instead of a hang.
async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 2000; i += 1) {
    if (condition()) {
      return;
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 5);
    });
  }
  throw new Error('Condition never held.');
}

async function boot(): Promise<{ engine: GameEngine; port: number }> {
  const dir = await mkdtemp(join(tmpdir(), 'mudloom-socketio-size-'));
  directories.push(dir);
  await mkdir(join(dir, 'rooms'));
  await mkdir(join(dir, 'commands'));
  await writeFile(join(dir, 'rooms', 'hub.ts'), HUB_SOURCE, 'utf8');
  await writeFile(join(dir, 'commands', 'echo.ts'), ECHO_SOURCE, 'utf8');
  await writeFile(join(dir, 'commands', 'ping.ts'), PING_SOURCE, 'utf8');

  // Port 0: the OS picks a free one, so parallel files never collide.
  const transport = new SocketIOTransport({ port: 0 });
  const engine = new GameEngine({
    name: 'Message Size Test World',
    gamePath: dir,
    logger: silent,
    stores: makeSqliteStores({ dbPath: ':memory:', logger: silent }),
    transports: [transport],
  });
  engines.push(engine);
  await engine.loadWorld();
  await engine.start();

  const port = transport.getPort();
  if (port === undefined) {
    throw new Error('SocketIOTransport has no bound port; did start() run?');
  }
  return { engine, port };
}

async function connect(port: number): Promise<ITestClient> {
  const socket = ioClient(`http://localhost:${port}`, { reconnection: false, transports: ['websocket'] });
  const client: ITestClient = { socket, outputs: [], disconnected: false };
  clients.push(client);
  socket.on('game:output', (data: GameOutput) => client.outputs.push(data));
  socket.on('disconnect', () => {
    client.disconnected = true;
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('connect_error', (error: Error) => reject(error));
  });
  return client;
}

async function joinGame(port: number, username: string): Promise<ITestClient> {
  const client = await connect(port);
  let welcomed = false;
  client.socket.on('game:welcome', (_data: WelcomePayload) => {
    welcomed = true;
  });
  client.socket.emit('player:join', { username, protocol: PROTOCOL_VERSION });
  await until(() => welcomed);
  return client;
}

function say(client: ITestClient, input: string): void {
  client.socket.emit('player:command', { input });
}

function contents(client: ITestClient): string[] {
  return client.outputs.map((output) => output.content);
}

// `echo ` plus a payload sized so the whole line is exactly `total` code units.
function echoLine(unit: string, total: number): string {
  const prefix = 'echo ';
  return prefix + unit.repeat((total - prefix.length) / unit.length);
}

describe('the socket.io message size bound', () => {
  it('leaves an ordinary session unaffected', async () => {
    const { port } = await boot();
    const client = await joinGame(port, 'ada');

    say(client, 'ping');
    await until(() => contents(client).includes('pong'));

    expect(client.disconnected).toBe(false);
  });

  it('still delivers the worst-case frame of an allowed-length command', async () => {
    const { port } = await boot();
    const client = await joinGame(port, 'ada');
    // A control character is escaped to six bytes, the most any code unit costs.
    const unit = '\u0001';
    expect(JSON.stringify(unit)).toBe('"\\u0001"');
    const line = echoLine(unit, MAX_COMMAND_LENGTH);
    expect(line.length).toBe(MAX_COMMAND_LENGTH);

    say(client, line);
    await until(() => client.outputs.length >= 1 || client.disconnected);

    // Answered by the session, whether the command ran or the verb was unknown.
    expect(client.disconnected).toBe(false);
    expect(contents(client)).not.toContain(TOO_LONG);
    expect(client.socket.connected).toBe(true);
  });

  it('answers a line one unit over the limit from the session and keeps the socket open', async () => {
    const { port } = await boot();
    const client = await joinGame(port, 'ada');
    const line = echoLine('\u0001', MAX_COMMAND_LENGTH + 1);
    expect(line.length).toBe(MAX_COMMAND_LENGTH + 1);

    say(client, line);
    await until(() => contents(client).includes(TOO_LONG) || client.disconnected);

    expect(client.disconnected).toBe(false);
    expect(contents(client)).toContain(TOO_LONG);
    // The command itself never ran.
    expect(contents(client).some((content) => content.startsWith('echo:'))).toBe(false);
  });

  it('disconnects a client that sends a frame over the transport bound, and nobody else', async () => {
    const { engine, port } = await boot();
    const bystander = await joinGame(port, 'grace');
    const offender = await joinGame(port, 'mallory');
    await until(() => engine.getPlayers().length === 2);

    say(offender, `echo ${'a'.repeat(20 * 1024)}`);
    await until(() => offender.disconnected);

    // The session never saw the command: it neither ran nor was refused as too long.
    expect(contents(offender).some((content) => content.startsWith('echo:'))).toBe(false);
    expect(contents(offender)).not.toContain(TOO_LONG);

    // The server keeps running: the other client is untouched and still served.
    expect(bystander.disconnected).toBe(false);
    say(bystander, 'ping');
    await until(() => contents(bystander).includes('pong'));

    // And a new client can still join and play.
    const newcomer = await joinGame(port, 'heidi');
    say(newcomer, 'ping');
    await until(() => contents(newcomer).includes('pong'));

    // Nothing ran the oversized command for anyone.
    expect(contents(bystander).some((content) => content.startsWith('echo:'))).toBe(false);
    expect(contents(newcomer).some((content) => content.startsWith('echo:'))).toBe(false);
  });

  it('removes the dropped client from the engine', async () => {
    const { engine, port } = await boot();
    await joinGame(port, 'grace');
    const offender = await joinGame(port, 'mallory');
    await until(() => engine.getPlayers().length === 2);

    say(offender, 'a'.repeat(20 * 1024));
    await until(() => offender.disconnected);
    await until(() => engine.getPlayers().length === 1);

    expect(engine.getPlayers().map((player) => player.username)).toEqual(['grace']);
  });
});
