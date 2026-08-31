import { createConnection } from 'node:net';
import type { Socket as NetSocket } from 'node:net';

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

// Not exported from @mudloom/server's public entry point on purpose, the same
// reasoning every other suite in this repository gives for its own imports:
// straight from source by relative .ts path, so this file never depends on
// packages/server having been built.
import type { ClientMessage } from '../packages/server/src/net/transport.ts';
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
