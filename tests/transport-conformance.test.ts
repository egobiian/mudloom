import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import type { Socket as NetSocket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate, setTimeout } from 'node:timers';

import { afterEach, describe, expect, it } from 'vitest';

import type {
  ChatMessage,
  GameOutput,
  IRoomState,
  JoinRejection,
  PlayerNotification,
  WelcomePayload,
} from '@mudloom/shared';
import { PROTOCOL_VERSION } from '@mudloom/shared';
import { io as ioClient } from 'socket.io-client';
import type { Socket } from 'socket.io-client';

import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
// Not exported from @mudloom/server's public entry point on purpose, the same
// reasoning every other suite in this repository gives for its own imports:
// straight from source by relative .ts path, so this file never depends on
// packages/server having been built.
import type {
  ClientMessage,
  IPlayerConnection,
  ITransportHost,
} from '../packages/server/src/net/transport.ts';
import { makeSqliteStores } from '../storage/src/index.ts';
// The three implementations under test, each imported by its real .ts
// extension for the same reason as every relative import above: this file
// runs as authored, and tests/tsconfig.json allows the extension.
import { MemoryTransport } from '../transports/memory/index.ts';
import type { IMemoryClient } from '../transports/memory/index.ts';
import { SocketIOTransport } from '../transports/socketio/index.ts';
import { TelnetTransport } from '../transports/telnet/index.ts';

import { runTransportContractSuite } from './transport-contract.ts';
import type { TransportContractClient, TransportContractConfig } from './transport-contract.ts';

// This file is the whole of what makes the battery in transport-contract.ts
// mean anything: one adapter per shipped transport, translating its own wire
// into what runTransportContractSuite asks every adapter for, and nothing
// else. Nothing in here reads a message's content or its order — that is the
// battery's own job, run identically against all three.

// ── MemoryTransport ──────────────────────────────────

// The simplest of the three by a wide margin: connect() is a plain function
// call, send() a synchronous array push, and IMemoryClient's own `received`
// is already a ServerMessage per entry, so rendering one as text is a single
// JSON.stringify — nothing here parses a byte or waits on an event.
const memoryConfig: TransportContractConfig<MemoryTransport> = {
  name: 'MemoryTransport',
  createTransport: () => new MemoryTransport(),
  openClient: (transport) => {
    const client: IMemoryClient = transport.connect();

    return Promise.resolve({
      send: (message: ClientMessage) => client.send(message),
      close: () => client.close(),
      received: () => client.received.map((message) => JSON.stringify(message)),
    });
  },
};

// ── SocketIOTransport ────────────────────────────────

// getPort() answers `number | undefined`, since the one way to be absent is
// that nothing is listening. An adapter about to connect a client has
// nothing to do with that case but fail loudly at it, the same reasoning
// tests/multiplayer.test.ts gives for its own copy of this helper.
function requireBoundPort(transport: SocketIOTransport): number {
  const port = transport.getPort();
  if (port === undefined) {
    throw new Error('SocketIOTransport has no bound port; did start() run?');
  }
  return port;
}

// Untyped against the shared event maps on purpose: socket.io-client's own
// io() is not generic over them, so a Socket it hands back is one typed
// against socket.io's DefaultEventsMap, the same reasoning
// tests/multiplayer.test.ts gives for its own TestSocket alias.
type TestSocket = Socket;

// Everything a ClientMessage becomes on this wire: player:join and
// player:command payloads, with protocol attached to the join — the field
// this transport gates on and net/transport.ts's own ClientMessage carries
// nowhere at all, because the check belongs to the one implementation with a
// cached bundle that could go stale.
function sendOverSocketIO(socket: TestSocket, message: ClientMessage): void {
  switch (message.type) {
    case 'player:join': {
      const payload =
        message.resumeId === undefined
          ? { username: message.username, protocol: PROTOCOL_VERSION }
          : { username: message.username, protocol: PROTOCOL_VERSION, resumeId: message.resumeId };
      socket.emit('player:join', payload);
      return;
    }

    case 'player:command':
      socket.emit('player:command', { input: message.input });
      return;

    default: {
      const unreachable: never = message;
      throw new Error(`This adapter cannot send a ClientMessage of shape ${JSON.stringify(unreachable)}.`);
    }
  }
}

const socketioConfig: TransportContractConfig<SocketIOTransport> = {
  name: 'SocketIOTransport',
  // Port 0 always: the OS picks a free one, so parallel files opening this
  // transport never collide on a port a fixed number would have reused.
  createTransport: () => new SocketIOTransport({ port: 0 }),
  openClient: (transport) => {
    return new Promise((resolve, reject) => {
      const port = requireBoundPort(transport);
      const socket: TestSocket = ioClient(`http://localhost:${port}`, {
        reconnection: false,
        transports: ['websocket'],
      });

      // Every event ServerMessage can arrive as, rendered as one string apiece
      // and kept in the order socket.io delivered them — one listener per
      // member of the closed union on the other side of this wire, the same
      // reasoning SocketIOTransport's own send() gives for writing one case
      // each rather than a generic emit.
      const events: string[] = [];
      socket.on('game:welcome', (data: WelcomePayload) => events.push(`game:welcome:${JSON.stringify(data)}`));
      socket.on('game:rejected', (data: JoinRejection) => events.push(`game:rejected:${JSON.stringify(data)}`));
      socket.on('game:output', (data: GameOutput) => events.push(`game:output:${JSON.stringify(data)}`));
      socket.on('room:chat', (data: ChatMessage) => events.push(`room:chat:${JSON.stringify(data)}`));
      socket.on('room:update', (data: IRoomState) => events.push(`room:update:${JSON.stringify(data)}`));
      socket.on('room:playerJoined', (data: PlayerNotification) =>
        events.push(`room:playerJoined:${JSON.stringify(data)}`),
      );
      socket.on('room:playerLeft', (data: PlayerNotification) =>
        events.push(`room:playerLeft:${JSON.stringify(data)}`),
      );
      socket.on('game:ended', () => events.push('game:ended'));

      socket.once('connect', () => {
        resolve({
          send: (message: ClientMessage) => sendOverSocketIO(socket, message),
          close: () => socket.close(),
          received: () => [...events],
        });
      });
      socket.once('connect_error', (error: Error) => reject(error));
    });
  },
};

// ── TelnetTransport ──────────────────────────────────

// getPort() answers `number | undefined` for the same reason SocketIOTransport's
// own does, and this is the same guard against the same case.
function requireBoundTelnetPort(transport: TelnetTransport): number {
  const port = transport.getPort();
  if (port === undefined) {
    throw new Error('TelnetTransport has no bound port; did start() run?');
  }
  return port;
}

// The tiny line reader this transport's protocol needs and none of the other
// two do: a stream carries no message boundary of its own, so what arrives on
// 'data' may be part of a line, a whole one, or three of them at once. Buffers
// until a line feed shows up, strips the trailing carriage return this
// transport's own EOL constant writes, and keeps every complete line in
// arrival order.
function createLineReader(): { push(chunk: Buffer): void; lines: readonly string[] } {
  let pending = '';
  const lines: string[] = [];

  return {
    push(chunk: Buffer): void {
      pending += chunk.toString('utf8');

      let newline = pending.indexOf('\n');
      while (newline !== -1) {
        const raw = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        lines.push(raw.endsWith('\r') ? raw.slice(0, -1) : raw);
        newline = pending.indexOf('\n');
      }
    },
    lines,
  };
}

// Everything a ClientMessage becomes on this wire: one line. TelnetConnection
// reads the first line any connection ever sends as its username regardless
// of what this file calls it, so a player:join sent first is what makes that
// line a join rather than a stray command with nobody behind it yet — every
// case in the battery sends exactly one, first, for that reason.
function sendOverTelnet(socket: NetSocket, message: ClientMessage): void {
  switch (message.type) {
    case 'player:join':
      socket.write(`${message.username}\n`);
      return;

    case 'player:command':
      socket.write(`${message.input}\n`);
      return;

    default: {
      const unreachable: never = message;
      throw new Error(`This adapter cannot send a ClientMessage of shape ${JSON.stringify(unreachable)}.`);
    }
  }
}

const telnetConfig: TransportContractConfig<TelnetTransport> = {
  name: 'TelnetTransport',
  createTransport: () => new TelnetTransport({ port: 0 }),
  openClient: (transport) => {
    return new Promise<TransportContractClient>((resolve, reject) => {
      const port = requireBoundTelnetPort(transport);
      const socket = createConnection({ port, host: '127.0.0.1' });
      const reader = createLineReader();

      socket.on('data', (chunk: Buffer) => reader.push(chunk));
      socket.once('error', reject);
      socket.once('connect', () => {
        resolve({
          send: (message: ClientMessage) => sendOverTelnet(socket, message),
          // end(), never destroy(): a client that hangs up gracefully is what
          // the rest of this suite's clients do too, and destroy() would risk
          // dropping bytes already in flight on the very obligation (3)
          // exists to protect.
          close: () => socket.end(),
          received: () => [...reader.lines],
        });
      });
    });
  },
};

// ── The battery, once per transport ─────────────────

runTransportContractSuite(memoryConfig);
runTransportContractSuite(socketioConfig);
runTransportContractSuite(telnetConfig);

// ── SocketIOTransport: a client that leaves its namespace ────

// The official client closes the wire when its last namespace leaves, so it
// cannot produce this case. A raw WebSocket speaking engine.io and socket.io
// by hand can: `41` leaves the namespace and the wire stays open.

const silentLogger: ILogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

// Polls a condition on short real turns and gives up after a generous bound,
// so a failure reads as a named timeout rather than a hung suite. Nothing
// here waits on a guessed duration: the bound is only ever reached on failure.
async function until(condition: () => boolean, label: string): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > 5000) {
      throw new Error(`Timed out waiting for: ${label}`);
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 2);
    });
  }
}

// Enough macrotasks for anything already written to a loopback wire to have
// been delivered, without waiting on a duration.
async function drainWire(): Promise<void> {
  for (let turn = 0; turn < 25; turn += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

class RawSocketIOWire {
  readonly frames: string[] = [];
  readonly ws: WebSocket;

  constructor(port: number) {
    this.ws = new WebSocket(`ws://localhost:${port}/socket.io/?EIO=4&transport=websocket`);
    this.ws.addEventListener('message', (event) => {
      const text = String(event.data);
      if (text === '2') {
        this.ws.send('3');
        return;
      }
      this.frames.push(text);
    });
  }

  async open(): Promise<void> {
    await until(() => this.frames.some((frame) => frame.startsWith('0')), 'engine.io open');
  }

  async enterNamespace(): Promise<void> {
    const before = this.frames.filter((frame) => frame.startsWith('40')).length;
    this.ws.send('40');
    await until(
      () => this.frames.filter((frame) => frame.startsWith('40')).length > before,
      'namespace connect',
    );
  }

  leaveNamespace(): void {
    this.ws.send('41');
  }

  join(username: string): void {
    this.ws.send(`42${JSON.stringify(['player:join', { username, protocol: PROTOCOL_VERSION }])}`);
  }

  isOpen(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }

  framesContaining(text: string): string[] {
    return this.frames.filter((frame) => frame.includes(text));
  }

  close(): void {
    this.ws.close();
  }
}

interface StubHost extends ITransportHost {
  readonly connections: IPlayerConnection[];
  readonly joined: string[];
  readonly disconnectedConnections: IPlayerConnection[];
}

function makeStubHost(): StubHost {
  const connections: IPlayerConnection[] = [];
  const joined: string[] = [];
  const disconnectedConnections: IPlayerConnection[] = [];
  return {
    connections,
    joined,
    disconnectedConnections,
    received(connection, message) {
      if (message.type === 'player:join') {
        connections.push(connection);
        joined.push(message.username);
      }
    },
    disconnected(connection) {
      disconnectedConnections.push(connection);
    },
    logger: silentLogger,
    health: () => ({ ready: true, players: 0, rooms: 0 }),
  };
}

function output(content: string): { type: 'game:output'; data: { type: 'narrative'; content: string } } {
  return { type: 'game:output', data: { type: 'narrative', content } };
}

describe('SocketIOTransport: a client that leaves its namespace and keeps the wire open', () => {
  const wires: RawSocketIOWire[] = [];
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const wire of wires.splice(0)) {
      wire.close();
    }
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup();
    }
  });

  async function startTransport(): Promise<{ transport: SocketIOTransport; host: StubHost; port: number }> {
    const transport = new SocketIOTransport({ port: 0 });
    const host = makeStubHost();
    await transport.start(host);
    cleanups.push(() => transport.stop());
    return { transport, host, port: requireBoundPort(transport) };
  }

  async function openWire(port: number): Promise<RawSocketIOWire> {
    const wire = new RawSocketIOWire(port);
    wires.push(wire);
    await wire.open();
    await wire.enterNamespace();
    return wire;
  }

  it('writes none of a teardown\'s private output to a socket that already left', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mudloom-leave-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const game = join(dir, 'game');
    await mkdir(join(game, 'rooms'), { recursive: true });
    await mkdir(join(game, 'commands'), { recursive: true });
    await writeFile(
      join(game, 'commands', 'ping.ts'),
      `export default { name: 'ping', description: 'Answers.', usage: 'ping',
        execute(playerId, _args, engine) { engine.sendTo(playerId, { type: 'system', content: 'pong' }); },
      };\n`,
    );
    await writeFile(
      join(game, 'rooms', 'hub.ts'),
      `export default { id: 'hub', name: 'Hub', start: true, exits: {},
        onLeave(playerId, engine) { engine.sendTo(playerId, { type: 'narrative', content: 'PRIVATE-FROM-ONLEAVE' }); },
      };\n`,
    );
    await writeFile(
      join(game, 'world.ts'),
      `export default {
        onPlayerLeave(playerId, engine) { engine.sendTo(playerId, { type: 'narrative', content: 'PRIVATE-FROM-PLAYERLEAVE' }); },
      };\n`,
    );

    const transport = new SocketIOTransport({ port: 0 });
    const engine = new GameEngine({
      name: 'Leave Test World',
      gamePath: game,
      logger: silentLogger,
      stores: makeSqliteStores({ dbPath: ':memory:', logger: silentLogger }),
      transports: [transport],
    });
    await engine.loadWorld();
    await engine.start();
    cleanups.push(() => engine.stop());

    const wire = await openWire(requireBoundPort(transport));
    wire.join('Wire');
    await until(() => wire.framesContaining('game:welcome').length > 0, 'welcome');
    await drainWire();

    wire.leaveNamespace();
    await until(() => engine.getPlayers().length === 0, 'session torn down');
    await drainWire();

    expect(wire.isOpen()).toBe(true);
    expect(wire.framesContaining('PRIVATE-FROM-ONLEAVE')).toEqual([]);
    expect(wire.framesContaining('PRIVATE-FROM-PLAYERLEAVE')).toEqual([]);
  });

  it('neither throws nor writes when send() is called after the host heard of the disconnect', async () => {
    const { host, port } = await startTransport();
    const wire = await openWire(port);

    wire.join('Leaver');
    await until(() => host.connections.length === 1, 'join delivered');
    const connection = host.connections[0];
    if (connection === undefined) {
      throw new Error('The host never received the join.');
    }

    wire.leaveNamespace();
    await until(() => host.disconnectedConnections.length === 1, 'disconnect delivered');

    expect(() => connection.send(output('TO-A-SOCKET-THAT-LEFT'))).not.toThrow();
    await drainWire();

    expect(wire.isOpen()).toBe(true);
    expect(wire.framesContaining('TO-A-SOCKET-THAT-LEFT')).toEqual([]);
  });

  it('serves a new session on the same wire without anything addressed to the earlier one', async () => {
    const { host, port } = await startTransport();
    const wire = await openWire(port);

    wire.join('First');
    await until(() => host.connections.length === 1, 'first join delivered');
    const first = host.connections[0];
    if (first === undefined) {
      throw new Error('The host never received the first join.');
    }

    wire.leaveNamespace();
    await until(() => host.disconnectedConnections.length === 1, 'first disconnect delivered');

    await wire.enterNamespace();
    wire.join('Second');
    await until(() => host.connections.length === 2, 'second join delivered');
    const second = host.connections[1];
    if (second === undefined) {
      throw new Error('The host never received the second join.');
    }

    first.send(output('FOR-THE-EARLIER-SESSION'));
    second.send(output('FOR-THE-NEW-SESSION'));
    await until(() => wire.framesContaining('FOR-THE-NEW-SESSION').length === 1, 'new session output');
    await drainWire();

    expect(second.id).not.toBe(first.id);
    expect(host.joined).toEqual(['First', 'Second']);
    expect(wire.framesContaining('FOR-THE-EARLIER-SESSION')).toEqual([]);
  });

  it('delivers what send() wrote before an immediate close() on a live connection', async () => {
    const { host, port } = await startTransport();
    const wire = await openWire(port);

    wire.join('Parting');
    await until(() => host.connections.length === 1, 'join delivered');
    const connection = host.connections[0];
    if (connection === undefined) {
      throw new Error('The host never received the join.');
    }

    connection.send(output('GOODBYE-BEFORE-CLOSE'));
    connection.close();
    await until(() => wire.framesContaining('GOODBYE-BEFORE-CLOSE').length === 1, 'goodbye delivered');

    expect(host.disconnectedConnections).toEqual([connection]);
  });

  it('does not cut the wire now carrying a new session when close() reaches a connection that already left', async () => {
    const { host, port } = await startTransport();
    const wire = await openWire(port);

    wire.join('First');
    await until(() => host.connections.length === 1, 'first join delivered');
    const first = host.connections[0];
    if (first === undefined) {
      throw new Error('The host never received the first join.');
    }

    wire.leaveNamespace();
    await until(() => host.disconnectedConnections.length === 1, 'first disconnect delivered');

    await wire.enterNamespace();
    wire.join('Second');
    await until(() => host.connections.length === 2, 'second join delivered');
    const second = host.connections[1];
    if (second === undefined) {
      throw new Error('The host never received the second join.');
    }

    first.close();
    await drainWire();

    expect(wire.isOpen()).toBe(true);
    expect(host.disconnectedConnections).toEqual([first]);

    second.send(output('STILL-ALIVE'));
    await until(() => wire.framesContaining('STILL-ALIVE').length === 1, 'new session output');
  });
});
