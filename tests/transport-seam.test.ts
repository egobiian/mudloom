import { join } from 'node:path';
import { setImmediate } from 'node:timers';

import { describe, expect, it } from 'vitest';

import type { ChatMessage, IRoomState } from '@mudloom/shared';

// Straight from source by relative .ts path, the same reasoning every other
// suite gives: this file never depends on packages/server having been built.
import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type {
  ClientMessage,
  IPlayerConnection,
  ITransport,
  ITransportHost,
  ServerMessage,
} from '../packages/server/src/net/transport.ts';
// Every engine in this file gets its own in-memory database: isolation with
// nothing on disk, no shared state between test files and no cleanup step, the
// same way port: 0 gets an isolated port. Nothing here ever reaches the
// project's own data/.
import { makeSqliteStores } from '../packages/storage-sqlite/src/index.ts';

import { MemoryTransport } from '../packages/transport-memory/src/index.ts';
import type { IMemoryClient } from '../packages/transport-memory/src/index.ts';

// What the conformance suite beside this file does not cover: it checks each
// transport against the contract on its own, with a recording host standing in
// for the engine. These cases put a real engine behind the seam and check the
// seam itself — what the engine promises about transports as a set, and what
// it does when one of them breaks the contract. Everything runs on the memory
// transport, or on a deliberately wrong implementation written below, because
// nothing here is about a wire.

const silentLogger: ILogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

// A logger that keeps what the engine reported at error level and drops the
// rest, for the one case below whose whole point is that a failure was
// logged rather than thrown.
function recordingLogger(errors: string[]): ILogger {
  return {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: (message) => {
      errors.push(message);
    },
  };
}

// The repository's own world, never a fixture: the cases below need a start
// room and a plain room one hop north of it, and the shipped one has both.
const gamePath = join(import.meta.dirname, '..', 'game');

// A pulse short enough that a case waiting on the loop waits a few
// milliseconds rather than a second. The default is a rate for people; this
// is a rate for a test.
const QUICK_PULSE_MS = 5;

function describeMessage(message: ServerMessage | undefined): string {
  return message === undefined ? 'nothing' : `'${message.type}'`;
}

// Narrowed on the discriminant rather than cast, the way the memory suite
// reads its own list: a message of the wrong shape fails here, naming what
// arrived, instead of three lines later on a field that was never there.
function roomOf(message: ServerMessage | undefined): IRoomState {
  if (message === undefined) {
    throw new Error("Expected 'game:welcome' or 'room:update', got nothing.");
  }
  if (message.type === 'game:welcome') {
    return message.data.room;
  }
  if (message.type === 'room:update') {
    return message.data;
  }
  throw new Error(`Expected 'game:welcome' or 'room:update', got ${describeMessage(message)}.`);
}

function chatsOf(client: IMemoryClient): ChatMessage[] {
  const chats: ChatMessage[] = [];
  for (const message of client.received) {
    if (message.type === 'room:chat') {
      chats.push(message.data);
    }
  }
  return chats;
}

function lastRoomOf(client: IMemoryClient): IRoomState {
  const candidates = client.received.filter(
    (message) => message.type === 'game:welcome' || message.type === 'room:update',
  );
  return roomOf(candidates[candidates.length - 1]);
}

// A join asks the store who this name belongs to, so its welcome lands on a
// later turn rather than inside send(). Yielding to a macrotask is what waits
// for it without waiting on a duration: every promise the join awaits is
// resolved before it is handed back, the stores under these engines being
// synchronous, so the whole chain has run by the time a setImmediate callback
// does. Every command below is still answered inside the call that sent it.
async function joinAs(transport: MemoryTransport, username: string): Promise<IMemoryClient> {
  const client = transport.connect();
  client.send({ type: 'player:join', username });
  await settled();
  return client;
}

function settled(): Promise<void> {
  return new Promise((settle) => {
    setImmediate(settle);
  });
}

// A transport that breaks obligation (4) on purpose: every connection it opens
// throws from send(). It exists so that the case below can show what the
// engine does about a transport that lies, which is the one thing the
// conformance suite cannot show — that suite checks that a transport keeps
// the promise, not what happens when one does not.
class BrittleTransport implements ITransport {
  private host: ITransportHost | undefined = undefined;
  private readonly open = new Set<BrittleConnection>();

  async start(host: ITransportHost): Promise<void> {
    this.host = host;
  }

  async stop(): Promise<void> {
    for (const connection of [...this.open]) {
      connection.close();
    }
    this.host = undefined;
  }

  // Opens a connection and joins through it, the way a client would, so the
  // engine indexes a player whose every send is going to throw.
  joinAs(username: string): void {
    const host = this.host;
    if (host === undefined) {
      throw new Error('BrittleTransport.joinAs() was called before start().');
    }

    const connection = new BrittleConnection(host, () => {
      this.open.delete(connection);
    });
    this.open.add(connection);

    const message: ClientMessage = { type: 'player:join', username };
    host.received(connection, message);
  }
}

class BrittleConnection implements IPlayerConnection {
  readonly id = 'brittle';
  private readonly host: ITransportHost;
  private readonly onClosed: () => void;
  private closed = false;
  private delivered = 0;

  constructor(host: ITransportHost, onClosed: () => void) {
    this.host = host;
    this.onClosed = onClosed;
  }

  // The welcome goes through and everything after it throws: a wire that fell
  // off once the handshake was done. Throwing on the welcome itself is a
  // different case with a different answer — a join whose answer cannot be
  // delivered is closed by the session, since a player nobody can reach is a
  // ghost in the room — and that answer is the join containment's, not the
  // fan-out's, so it is not what this file is checking.
  send(): void {
    this.delivered += 1;
    if (this.delivered > 1) {
      throw new Error('the wire fell off');
    }
  }

  // The one obligation this transport does keep, so that stop() and the
  // engine's teardown still see the connection go exactly once.
  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.onClosed();
    this.host.disconnected(this);
  }
}

// A transport whose start() fails the way a bound port fails: after the
// transports before it in the list have already come up.
class UnbindableTransport implements ITransport {
  stopped = 0;

  async start(): Promise<void> {
    throw new Error('address already in use');
  }

  async stop(): Promise<void> {
    this.stopped += 1;
  }
}

describe('the transport seam, with a real engine behind it', () => {
  it('an engine handed no transports loads, beats, stops, and starts again', async () => {
    const engine = new GameEngine({
      name: 'Unreachable',
      gamePath,
      transports: [],
      logger: silentLogger,
      stores: makeSqliteStores({ dbPath: ':memory:', logger: silentLogger }),
      pulseMs: QUICK_PULSE_MS,
    });

    await engine.loadWorld();
    await engine.start();
    await new Promise((settle) => setTimeout(settle, QUICK_PULSE_MS * 6));

    // Nobody can reach it, and it beats anyway: the loop is a fact about the
    // world, not about whether anyone is listening.
    expect(engine.getPulseCount()).toBeGreaterThan(0);

    await engine.stop();

    // A stopped engine is a startable one, with or without transports.
    await engine.start();
    await engine.stop();
  });

  it('two transports at once share one world, one room and one broadcast', async () => {
    const first = new MemoryTransport();
    const second = new MemoryTransport();
    const engine = new GameEngine({
      name: 'Shared',
      gamePath,
      transports: [first, second],
      logger: silentLogger,
      stores: makeSqliteStores({ dbPath: ':memory:', logger: silentLogger }),
    });

    await engine.loadWorld();
    await engine.start();

    const one = await joinAs(first, 'One');
    const two = await joinAs(second, 'Two');

    // The second player's welcome already lists the first: one occupant list,
    // whichever transport each of them arrived on.
    const seenByTwo = lastRoomOf(two).players.map((player) => player.username);
    expect(seenByTwo).toEqual(['One', 'Two']);

    one.send({ type: 'player:command', input: 'say across the seam' });

    expect(chatsOf(two).map((chat) => chat.message)).toEqual(['across the seam']);
    expect(chatsOf(two)[0]?.from).toBe('One');

    await engine.stop();
  });

  it('a transport that throws on send costs its own player and nobody else', async () => {
    const errors: string[] = [];
    const brittle = new BrittleTransport();
    const steady = new MemoryTransport();
    const engine = new GameEngine({
      name: 'Contained',
      gamePath,
      transports: [brittle, steady],
      logger: recordingLogger(errors),
      stores: makeSqliteStores({ dbPath: ':memory:', logger: silentLogger }),
    });

    await engine.loadWorld();
    await engine.start();

    // The brittle player joins first, so that in the room's occupant list they
    // come before the player whose delivery has to survive them. Their welcome
    // is the one message their wire carries; the arrival notice that Steady's
    // join sends them is already a throw.
    brittle.joinAs('Brittle');
    // Settled before the second join rather than left to interleave with it:
    // BrittleTransport has no client handle to await, and what this test needs
    // is for Brittle to already be in the occupant list when Steady's arrival
    // is announced to it.
    await settled();
    const witness = await joinAs(steady, 'Steady');
    expect(lastRoomOf(witness).players.map((player) => player.username)).toEqual([
      'Brittle',
      'Steady',
    ]);

    witness.send({ type: 'player:command', input: 'say still here' });

    // The broadcast walked past the throwing connection and reached the one
    // after it. Without the containment, it would have stopped at Brittle.
    expect(chatsOf(witness).map((chat) => chat.message)).toEqual(['still here']);

    // And the command that caused the broadcast was not reported as broken to
    // whoever typed it: a transport's defect is not a world-authored failure.
    const complaints = witness.received.filter(
      (message) =>
        message.type === 'game:output' && message.data.content.includes('Something went wrong'),
    );
    expect(complaints).toEqual([]);

    // What the engine did about it instead.
    expect(errors).toContain('A transport threw while delivering a message');

    // The engine is still standing and still answering.
    witness.send({ type: 'player:command', input: 'look' });
    const outputs = witness.received.filter((message) => message.type === 'game:output');
    expect(outputs.length).toBeGreaterThan(0);

    await engine.stop();
  });

  it('a broadcast reaches exactly the occupants of its room', async () => {
    const transport = new MemoryTransport();
    const engine = new GameEngine({
      name: 'Exact',
      gamePath,
      transports: [transport],
      logger: silentLogger,
      stores: makeSqliteStores({ dbPath: ':memory:', logger: silentLogger }),
    });

    await engine.loadWorld();
    await engine.start();

    const speaker = await joinAs(transport, 'Speaker');
    const neighbour = await joinAs(transport, 'Neighbour');
    const traveller = await joinAs(transport, 'Traveller');

    traveller.send({ type: 'player:command', input: 'north' });
    const startRoom = lastRoomOf(speaker).id;
    expect(lastRoomOf(traveller).id).not.toBe(startRoom);

    speaker.send({ type: 'player:command', input: 'say only here' });

    expect(chatsOf(neighbour).map((chat) => chat.message)).toEqual(['only here']);
    expect(chatsOf(speaker).map((chat) => chat.message)).toEqual(['only here']);
    expect(chatsOf(traveller)).toEqual([]);

    await engine.stop();
  });

  it('start() is all-or-nothing: one transport that cannot bind takes the others down again', async () => {
    const healthy = new MemoryTransport();
    const unbindable = new UnbindableTransport();
    const engine = new GameEngine({
      name: 'Partial',
      gamePath,
      transports: [healthy, unbindable],
      logger: silentLogger,
      stores: makeSqliteStores({ dbPath: ':memory:', logger: silentLogger }),
    });

    await engine.loadWorld();
    await expect(engine.start()).rejects.toThrow('address already in use');

    // The healthy transport had started, and was stopped again on the way
    // out: opening a connection on it now finds no host to deliver to.
    expect(() => healthy.connect()).toThrow(/before start\(\)/);
    expect(unbindable.stopped).toBe(1);

    // And the engine unwound completely rather than half: a second attempt
    // fails for the same reason, not because it believes it is already running.
    await expect(engine.start()).rejects.toThrow('address already in use');

    // stop() on an engine whose start never completed is quiet.
    await engine.stop();
  });
});
