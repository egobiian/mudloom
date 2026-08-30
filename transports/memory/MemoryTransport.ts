import type {
  ClientMessage,
  IPlayerConnection,
  ITransport,
  ITransportHost,
  ServerMessage,
} from '@mudloom/server';

// The second implementation of ITransport, and the point of it is not that
// another protocol was needed. A seam with one implementation is the same
// dependency wearing a wrapper: everything the engine claims about being
// decoupled from a protocol is only exercised once a second implementation
// shares none of the first one's machinery. This one has no port, no wire and no
// library under it, so what it has in common with the socket.io transport beside
// it is the interface and nothing else.
//
// The other reason is what it does for a test. A test that opens a real socket
// to check that a room's occupant list is right is checking that list through a
// network, and the day it fails on a loaded machine it is the network that
// failed rather than the world. Here there is nothing between the two ends: a
// send is an array append and a client message is a straight call, so a test
// that fails found a bug in the engine.

// The handle a caller holds for one connection: it says what a client says,
// reads what the server said, and hangs up. Three members deliberately — waiting
// for a message to arrive, filtering the list by type and asserting on it are
// the caller's own work, and every helper of that kind added here is one more
// thing to keep true of the implementation that is meant to be the simple end of
// the comparison.
export interface IMemoryClient {
  // What a client says, handed over as a ClientMessage rather than as a payload
  // to parse. There is no wire here, so a payload would be a format invented for
  // this file alone and a caller feeding it one would be exercising the
  // invention. Parsing is what a transport with a wire owes its host, and it is
  // tested against the transport that has one.
  send(message: ClientMessage): void;

  // Everything the server has sent this connection, in the order it was sent
  // (5). The list outlives the connection, so a caller that hung up — or that
  // stopped the engine — still reads what arrived before the close, which is
  // where a goodbye is.
  readonly received: readonly ServerMessage[];

  // The client dropping. It reaches the host's disconnected() exactly once (1),
  // through the same call the engine's own close() goes through, because from
  // the host's side there is no difference between the two.
  close(): void;
}

// A transport with nothing under it: no socket to bind, no protocol to speak and
// no thread of events to wait on. Connections do not arrive on their own here,
// since there is no client library on the other side to make one; connect() is
// how a caller makes one arrive.
//
// It takes no construction options at all, and the emptiness is the honest
// answer rather than a gap: a port belongs to whoever opens one and this opens
// none, the logger is the host's and arrives at start(), and there is nothing
// else left to configure.
export class MemoryTransport implements ITransport {
  // Held from start() and dropped again by stop(). Its absence is what says a
  // connection cannot be opened: there would be nobody to deliver to.
  private host: ITransportHost | undefined = undefined;

  // The connections still open, so stop() can close every one of them (1). A
  // connection takes itself out as it closes, which is why stop() walks a copy.
  private readonly open = new Set<MemoryConnection>();

  // For log lines and nothing else, like every id on this seam: the session
  // indexes by the connection object, so numbering from 1 here collides with
  // nothing, not even with another MemoryTransport numbering from 1 beside it.
  private nextId = 1;

  // Nothing to bind and nothing to wait for. The promise is here because the
  // interface is written for the implementations that do have something to wait
  // for, and a caller holding a resolved one is entitled to assume a connection
  // can arrive — which, from the line below, it can.
  async start(host: ITransportHost): Promise<void> {
    this.host = host;
  }

  // Safe on a transport that never started and on one already stopped: both find
  // no connections open and no host to drop, so a startup that failed halfway
  // unwinds through this same path.
  async stop(): Promise<void> {
    // A copy, because closing removes the connection from the set being walked.
    for (const connection of [...this.open]) {
      // (1) Each one reaches the host's disconnected() on its way out, through
      // exactly the close() a client hanging up goes through. There is no second
      // teardown path here for the shutdown case to take.
      connection.close();
    }

    this.host = undefined;
  }

  // Opens a connection and hands back the handle that drives it.
  connect(): IMemoryClient {
    const host = this.host;

    // Loud and immediate, because the alternative is a connection whose messages
    // go nowhere: with no host there is no session to hand a join to, and a
    // caller who quietly got no answer would read that as a bug in the engine
    // rather than as the wiring mistake it is. Calling connect() after stop()
    // fails here too, and for the same reason.
    if (host === undefined) {
      throw new Error(
        'MemoryTransport.connect() was called before start(): there is no host to deliver to.',
      );
    }

    const connection = new MemoryConnection(`memory-${this.nextId}`, host, (closed) => {
      this.open.delete(closed);
    });

    this.nextId += 1;
    this.open.add(connection);

    return new MemoryClient(connection, host);
  }
}

// One connection as the engine sees it: somewhere to send, and a way to end it.
// Everything on this side is an array append or a flag — no buffer, no socket,
// no serialisation step — and leaving all three out is what this transport is
// for rather than a corner cut while building it.
class MemoryConnection implements IPlayerConnection {
  readonly id: string;
  private readonly host: ITransportHost;
  private readonly onClosed: (connection: MemoryConnection) => void;
  private readonly delivered: ServerMessage[] = [];
  private closed = false;

  constructor(
    id: string,
    host: ITransportHost,
    onClosed: (connection: MemoryConnection) => void,
  ) {
    this.id = id;
    this.host = host;
    this.onClosed = onClosed;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  send(message: ServerMessage): void {
    // (4) Nothing at all after close(). Noted at debug rather than dropped in
    // silence: a message the engine sent to a connection it had already closed is
    // worth seeing while reading a failure.
    if (this.closed) {
      this.host.logger.debug('Dropped a message for a closed connection', {
        connection: this.id,
        message: message.type,
      });
      return;
    }

    // (4) And it never throws, with no try/catch to make that true: an append to
    // an array has nothing under it that can fail — no encoding, no library, no
    // wire — so the guard above is the whole of the obligation here.
    //
    // (5) One array, appended to in call order, which is the whole of what order
    // means on this transport.
    //
    // (3) A send followed by a close arrives, and the reason is this line:
    // delivery *is* the append, so nothing is ever in flight for a close to cut
    // off, and a goodbye sent before close() is already in the list the client
    // reads. Said out loud because in a file this small an obligation that costs
    // nothing and one that was never considered look identical.
    //
    // The message is stored whole rather than switched over member by member,
    // and that is not the socket.io transport's switch left out. That switch
    // exists because each message has to be translated into an emit, and the
    // compiler is what forces a new member to be given one. Nothing is
    // translated here, so a member added to ServerMessage arrives in this list
    // already carried, in the shape the engine handed it over in.
    this.delivered.push(message);
  }

  close(): void {
    // (6) Idempotent. The flag is set before the host is told, so a close that
    // arrives from inside that call stops here and produces no second
    // disconnected().
    if (this.closed) {
      return;
    }

    this.closed = true;

    // Out of the transport's set first, so a stop() walking that set never
    // reaches a connection that is already on its way out.
    this.onClosed(this);

    // (1) The one call every death goes through, whichever side ended it: the
    // client hung up, the engine called close(), or stop() took the transport
    // down. Synchronous, which the host explicitly allows, and which is what
    // leaves a caller with nothing to wait for.
    this.host.disconnected(this);
  }

  // A snapshot and not the live array, so a list read before an action does not
  // change underneath the assertion that follows it.
  snapshot(): readonly ServerMessage[] {
    return [...this.delivered];
  }
}

// The client's end of one connection, and the counterpart of MemoryConnection
// above: the two objects are the two sides of a wire that is not there. Two
// objects rather than one because send() means opposite directions on each of
// them, and because the engine is handed the connection while the caller holds
// this.
class MemoryClient implements IMemoryClient {
  private readonly connection: MemoryConnection;
  private readonly host: ITransportHost;

  constructor(connection: MemoryConnection, host: ITransportHost) {
    this.connection = connection;
    this.host = host;
  }

  send(message: ClientMessage): void {
    // A client that has hung up says nothing more. Dropped rather than
    // delivered, because the host has already torn this session down and a
    // message arriving afterwards is one no client could have sent.
    if (this.connection.isClosed) {
      this.host.logger.debug('Dropped a message from a closed connection', {
        connection: this.connection.id,
        message: message.type,
      });
      return;
    }

    // Straight through, and nothing is examined on the way: what a transport
    // owes its host on a real wire is parsing, and a ClientMessage is already
    // past that. Whether the sender is a player at all, and whether the name on
    // a join is one this world accepts, are the host's questions and stay the
    // host's — a transport is a porter and answers nothing on its own behalf.
    this.host.received(this.connection, message);
  }

  get received(): readonly ServerMessage[] {
    return this.connection.snapshot();
  }

  close(): void {
    this.connection.close();
  }
}
