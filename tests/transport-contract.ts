import { describe, expect, it } from 'vitest';

// Not exported from @mudloom/server's public entry point on purpose, the same
// reasoning every other suite in this repository gives for its own imports:
// straight from source by relative .ts path, so this file never depends on
// packages/server having been built.
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type {
  ClientMessage,
  IHealthSnapshot,
  IPlayerConnection,
  ITransport,
  ITransportHost,
} from '../packages/server/src/net/transport.ts';

// The battery net/transport.ts asks for, written once and run against whatever
// implements ITransport. What makes a fourth transport — the one nobody has
// written yet — checkable before it ever carries a game: its author writes a
// factory and an adapter, calls runTransportContractSuite(), and either every
// case here passes or one of them names the obligation that does not hold.
//
// This file is not itself a suite: nothing in tests/**/*.test.ts matches its
// name, so vitest never collects it on its own. tests/transport-conformance.
// test.ts is what calls the function below, once per transport, and that is
// the only file vitest ever runs this from.

// The suite's own view of a connection reaching it, and everything it needs
// from a real one is speaking ClientMessages and closing from that side —
// both described on TransportContractConfig below, alongside the factory a
// case uses to get a fresh transport per case. What is deliberately absent is
// anything about a host: the suite drives its own, RecordingHost below, so an
// adapter never has to build one and never has to know what the engine would
// have done with what arrived.
export interface TransportContractClient {
  // Speaks one ClientMessage through this connection, however this
  // transport's wire actually carries it — an emit, a line, a plain object
  // handed across an array.
  send(message: ClientMessage): void;

  // Everything the server has sent this connection so far, each entry
  // rendered as one greppable string, in the order it arrived. What is
  // inside a given entry is a property of the protocol the adapter speaks; a
  // marker this suite put into a message it asked the engine side to send
  // showing up in this list, in the order it was sent, is not.
  received(): readonly string[];

  // The client hanging up.
  close(): void;
}

// What a transport's author supplies, and the whole of it: a name for the
// describe blocks this produces, a way to build one unstarted transport per
// case, and a way to open one client connection against a transport this
// suite has already started. Nothing here mentions a socket, a line or a
// port — those are exactly the details this parameter exists to hide from
// the battery below.
export interface TransportContractConfig<T extends ITransport = ITransport> {
  name: string;
  createTransport(): T;
  openClient(transport: T): Promise<TransportContractClient>;
}

// How often a wait below re-reads the condition it is waiting on, and the
// point past which it decides a condition will never come true rather than
// that it merely hasn't yet — the same two numbers and the same reasoning
// tests/notifications.test.ts and tests/pulse.test.ts give for their own
// copies: small against everything this file waits on, and comfortably under
// vitest's own per-test timeout.
const POLL_INTERVAL_MS = 2;
const WAIT_TIMEOUT_MS = 3_000;

// Waits on state this file's own host reports, never on a duration guessed in
// advance — a real transport's connect, join and close are each a network
// round trip, and nothing here may assume how long one of those takes.
// Resolves the instant predicate() is true; rejects, naming what it was
// waiting for, if it never is within WAIT_TIMEOUT_MS.
function waitUntil(predicate: () => boolean, description: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();

    const poll = (): void => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() - startedAt > WAIT_TIMEOUT_MS) {
        reject(new Error(`Timed out waiting for: ${description}`));
        return;
      }
      setTimeout(poll, POLL_INTERVAL_MS);
    };

    poll();
  });
}

const silentLogger: ILogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

// The real host object this suite drives instead of a GameEngine: the
// contract is between a transport and whatever holds it, and a battery that
// booted a whole engine to check a wire would be testing two things at once.
// It logs what received() and disconnected() were called with, and answers a
// fixed health snapshot — there is no world here for that snapshot to be
// honest about.
//
// Connections are recorded keyed by object identity, never by
// IPlayerConnection.id: net/transport.ts's own comment on that field says two
// transports numbering from 1 must never collide, and identity is what makes
// that true here too.
class RecordingHost implements ITransportHost {
  readonly logger: ILogger = silentLogger;

  // Every connection this host has been told about, in the order received()
  // first named it. There is deliberately no connected() to build this list
  // from any earlier point — net/transport.ts says why: a connection the host
  // has not heard from yet is not one it has anything to say about.
  private readonly seen: IPlayerConnection[] = [];
  private readonly disconnectedCounts = new Map<IPlayerConnection, number>();

  received(connection: IPlayerConnection, _message: ClientMessage): void {
    if (!this.seen.includes(connection)) {
      this.seen.push(connection);
    }
  }

  disconnected(connection: IPlayerConnection): void {
    this.disconnectedCounts.set(connection, this.disconnectedCountOf(connection) + 1);
  }

  health(): IHealthSnapshot {
    return { ready: true, players: 0, rooms: 0 };
  }

  connectionsSeen(): readonly IPlayerConnection[] {
    return [...this.seen];
  }

  disconnectedCountOf(connection: IPlayerConnection): number {
    return this.disconnectedCounts.get(connection) ?? 0;
  }
}

// What a case runs against: the transport and host for that one case, plus
// openClient() bound to this transport, so a case never has to pass the
// transport back to config.openClient() itself.
interface TransportContractContext<T extends ITransport> {
  transport: T;
  host: RecordingHost;
  openClient(): Promise<TransportContractClient>;
}

// One transport, one host, one case. Built fresh every time this is called —
// never shared between cases — so a connection one case leaves open can never
// be mistaken for one the next case opened itself. Every client openClient()
// hands out is closed on the way out, whatever the case did with it, the same
// safety net tests/multiplayer.test.ts's own afterAll keeps for exactly the
// clients a test expected to already be gone.
async function withTransport<T extends ITransport>(
  config: TransportContractConfig<T>,
  run: (context: TransportContractContext<T>) => Promise<void>,
): Promise<void> {
  const transport = config.createTransport();
  const host = new RecordingHost();
  const clients: TransportContractClient[] = [];

  const openClient = async (): Promise<TransportContractClient> => {
    const client = await config.openClient(transport);
    clients.push(client);
    return client;
  };

  await transport.start(host);
  try {
    await run({ transport, host, openClient });
  } finally {
    for (const client of clients) {
      client.close();
    }
    await transport.stop();
  }
}

function requireConnection(host: RecordingHost, index: number): IPlayerConnection {
  const connection = host.connectionsSeen()[index];
  if (connection === undefined) {
    throw new Error(`Expected the host to have already seen a connection at index ${index}.`);
  }
  return connection;
}

// A counter and not a fixed string, so two flushes inside the same run — one
// per case, potentially — never search for a marker the other one already
// planted.
let flushCounter = 0;

// Opens one more connection on the same transport, sends it one message with
// a marker nothing else in this file uses, and waits for that connection's
// own client to read it. Once it has, whatever an earlier send on some other
// connection was ever going to deliver has already arrived or never will —
// which is what turns "nothing new so far" into a fact rather than a guess
// about timing, the same idiom tests/multiplayer.test.ts's own "flush" and
// "sawFlush" promises use to prove a negative on a real socket.
async function flush<T extends ITransport>(context: TransportContractContext<T>): Promise<void> {
  flushCounter += 1;
  const marker = `contract-flush-${flushCounter}`;
  const before = context.host.connectionsSeen().length;

  const client = await context.openClient();
  client.send({ type: 'player:join', username: `Flush${flushCounter}` });
  await waitUntil(
    () => context.host.connectionsSeen().length === before + 1,
    'the flush connection to register with the host',
  );

  const connection = requireConnection(context.host, before);
  connection.send({ type: 'game:output', data: { type: 'system', content: marker } });

  await waitUntil(
    () => client.received().some((entry) => entry.includes(marker)),
    'the flush message to reach its own client',
  );
}

// Declares the whole battery against one transport. Every case builds its own
// transport and its own host through withTransport() above, so a case never
// depends on what an earlier one left behind — one of net/transport.ts's own
// six numbered obligations at a time, named in each title.
export function runTransportContractSuite<T extends ITransport>(
  config: TransportContractConfig<T>,
): void {
  describe(`transport contract: ${config.name}`, () => {
    it('(1) closing from the client side reaches disconnected() exactly once', async () => {
      await withTransport(config, async (context) => {
        const client = await context.openClient();
        client.send({ type: 'player:join', username: 'ClientClose' });
        await waitUntil(
          () => context.host.connectionsSeen().length === 1,
          'the join to register a connection with the host',
        );
        const connection = requireConnection(context.host, 0);

        client.close();
        await waitUntil(
          () => context.host.disconnectedCountOf(connection) === 1,
          'the host to see the client-initiated close',
        );

        // Exactly once, not merely at least once: the flush proves nothing
        // further bumps this count past what the close above already
        // produced.
        await flush(context);
        expect(context.host.disconnectedCountOf(connection)).toBe(1);
      });
    });

    it('(1) closing from the engine side reaches disconnected() exactly once too', async () => {
      await withTransport(config, async (context) => {
        const client = await context.openClient();
        client.send({ type: 'player:join', username: 'EngineClose' });
        await waitUntil(
          () => context.host.connectionsSeen().length === 1,
          'the join to register a connection with the host',
        );
        const connection = requireConnection(context.host, 0);

        // The connection the host was handed — calling close() on it directly
        // is what "the engine side" means: there is no engine here, only the
        // object net/transport.ts says an engine would have held.
        connection.close();
        await waitUntil(
          () => context.host.disconnectedCountOf(connection) === 1,
          'the host to see the engine-initiated close',
        );

        await flush(context);
        expect(context.host.disconnectedCountOf(connection)).toBe(1);
      });
    });

    it('(1) stop() with connections still open reaches disconnected() for each of them', async () => {
      await withTransport(config, async (context) => {
        const usernames = ['StopA', 'StopB', 'StopC'];
        for (const username of usernames) {
          const client = await context.openClient();
          client.send({ type: 'player:join', username });
        }
        await waitUntil(
          () => context.host.connectionsSeen().length === usernames.length,
          'every join to register its own connection with the host',
        );
        const connections = context.host.connectionsSeen();

        await context.transport.stop();

        await waitUntil(
          () =>
            connections.every((connection) => context.host.disconnectedCountOf(connection) === 1),
          'stop() to tell the host about every connection that was still open',
        );

        for (const connection of connections) {
          expect(context.host.disconnectedCountOf(connection)).toBe(1);
        }
      });
    });

    // (2) "A connection the host never heard of is ordinary here, not an
    // error" is ITransportHost's own promise about itself, not a demand it
    // makes of a transport — there is nothing on this side of the seam for a
    // battery driven against a transport to exercise, so this is the one
    // obligation this file skips on purpose.

    it('(3) a send() followed immediately by close() still delivers what was sent', async () => {
      await withTransport(config, async (context) => {
        const client = await context.openClient();
        client.send({ type: 'player:join', username: 'SendThenClose' });
        await waitUntil(
          () => context.host.connectionsSeen().length === 1,
          'the join to register a connection with the host',
        );
        const connection = requireConnection(context.host, 0);

        const marker = 'contract-goodbye';
        connection.send({ type: 'game:output', data: { type: 'system', content: marker } });
        connection.close();

        await waitUntil(
          () => client.received().some((entry) => entry.includes(marker)),
          'the message sent immediately before close() to reach the client',
        );
      });
    });

    it('(4) send() after close() neither throws nor delivers', async () => {
      await withTransport(config, async (context) => {
        const client = await context.openClient();
        client.send({ type: 'player:join', username: 'SendAfterClose' });
        await waitUntil(
          () => context.host.connectionsSeen().length === 1,
          'the join to register a connection with the host',
        );
        const connection = requireConnection(context.host, 0);

        connection.close();
        await waitUntil(
          () => context.host.disconnectedCountOf(connection) === 1,
          'the host to see the close before the forbidden send is attempted',
        );

        const before = client.received().length;
        expect(() => {
          connection.send({ type: 'game:output', data: { type: 'system', content: 'too-late' } });
        }).not.toThrow();

        // The flush is what proves non-delivery rather than assumes it: once
        // an independent connection's own message has arrived, whatever the
        // forbidden send above would have delivered has already failed to.
        await flush(context);
        expect(client.received().length).toBe(before);
      });
    });

    it('(5) a burst of messages arrives in the order sent', async () => {
      await withTransport(config, async (context) => {
        const client = await context.openClient();
        client.send({ type: 'player:join', username: 'Burst' });
        await waitUntil(
          () => context.host.connectionsSeen().length === 1,
          'the join to register a connection with the host',
        );
        const connection = requireConnection(context.host, 0);

        const markers = ['burst-first', 'burst-second', 'burst-third'];
        for (const marker of markers) {
          connection.send({ type: 'game:output', data: { type: 'system', content: marker } });
        }

        await waitUntil(
          () => markers.every((marker) => client.received().some((entry) => entry.includes(marker))),
          'every message in the burst to arrive',
        );

        const [first, second, third] = markers.map(
          (marker) => client.received().findIndex((entry) => entry.includes(marker)),
        );
        if (first === undefined || second === undefined || third === undefined) {
          throw new Error('Expected a position for each of the three burst markers.');
        }
        expect(first).toBeLessThan(second);
        expect(second).toBeLessThan(third);
      });
    });

    it('(6) close() twice produces one disconnected(), and the second call does not throw', async () => {
      await withTransport(config, async (context) => {
        const client = await context.openClient();
        client.send({ type: 'player:join', username: 'DoubleClose' });
        await waitUntil(
          () => context.host.connectionsSeen().length === 1,
          'the join to register a connection with the host',
        );
        const connection = requireConnection(context.host, 0);

        connection.close();
        await waitUntil(
          () => context.host.disconnectedCountOf(connection) === 1,
          'the host to see the first close',
        );

        expect(() => connection.close()).not.toThrow();

        await flush(context);
        expect(context.host.disconnectedCountOf(connection)).toBe(1);
      });
    });
  });
}
