import { createServer } from 'node:net';
import type { Server, Socket } from 'node:net';

import type { IGroupPublic, IItemPublic, IRoomState, IStat } from '@mudloom/shared';

import type {
  IPlayerConnection,
  ITransport,
  ITransportHost,
  ServerMessage,
} from '@mudloom/server';

// The third implementation of ITransport, and the one the seam was built for.
// It shares nothing with the socket.io transport beside it — no library, no
// events, no handshake, no framing, no rooms — and the engine cannot tell which
// of the three is carrying its world.
//
// It is deliberately crude, and that is worth reading before anyone plays on
// it. Its job is to show that the seam holds for a protocol that is nothing but
// a stream of text; it is not a good way to play, and a demonstration that does
// not admit to being one gets mistaken for a product.
//
// The reason it cannot be more than that is the shape of the contract rather
// than a corner cut here. A ServerMessage carries data — IRoomState,
// GameOutput — because the client that receives it resolves no business logic
// and so needs the state itself rather than a sentence about it. A terminal
// wants the sentence, so a decent telnet client needs a renderer: something
// that decides what a room reads like, what is worth repeating after a move and
// what is not, how a shopkeeper is told from a threat. Today the React client
// does that drawing, deliberately. Who draws for a terminal is a separate and
// larger decision, and this file does not take it — what it has instead is the
// shortest thing that can be read by a person.
//
// Written for a bare TCP client, `nc localhost 4001`, and not for a terminal's
// own telnet, which opens by negotiating options this speaks none of. Those
// bytes are discarded rather than ignored, because ignored means arriving as
// part of somebody's username.

// CR LF, which is what this protocol calls the end of a line. The carriage
// return is not decoration: a terminal left in raw mode staircases without it.
const EOL = '\r\n';

const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;

// The telnet command bytes this file has to recognise in order to throw them
// away. IAC is the escape that introduces every one of them.
const IAC = 255;
const SE = 240;
const SB = 250;
const WILL = 251;
const DONT = 254;

// Enough for a pasted line and nowhere near enough to be worth exhausting a
// process with.
const DEFAULT_MAX_LINE_BYTES = 4096;

// Everything a terminal or a text layout may treat as ending a line, which is
// wider than the CR LF that write() normalizes: a bare carriage return left in a
// label would send the cursor back and overprint the stats before it.
const LINE_BREAKS = /[\r\n\v\f\u0085\u2028\u2029]+/g;

// What must not reach a terminal, which would act on it instead of printing it:
// the C0 controls, DEL and the C1 range, where U+009B alone opens an escape
// sequence on a UTF-8 terminal. TAB and line feeds are text, and a carriage return
// is kept only as the first half of a CR LF.
const TERMINAL_CONTROLS = /\r(?!\n)|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

// This transport's own configuration. Two fields, and both are the protocol's:
// nothing here belongs to the engine, which has no port and no opinion about
// how long a line may be.
export interface TelnetTransportOptions {
  // A port belongs to whoever opens one, and this is a transport that opens one.
  port: number;

  // A stream carries no message boundary of its own, so a client that never
  // sends a newline would grow the buffer below without bound — one connection
  // spending the process's memory. Configurable rather than fixed because the
  // ceiling is a judgement about who is connecting, not a fact about telnet.
  maxLineBytes?: number;
}

// The listener, and one connection per socket. The port is this class's, taken
// as a construction option, because a port belongs to whoever opens one and the
// engine opens none.
//
// It never calls the host's health(): the three numbers are the engine's, and a
// protocol with no route to publish them on has nothing to ask for. A provider
// nobody asks costs nothing, which is why it is a provider.
export class TelnetTransport implements ITransport {
  private readonly server: Server;
  private readonly port: number;
  private readonly maxLineBytes: number;

  // The connections still open, so stop() can close every one of them (1). A
  // connection takes itself out as it closes, which is why stop() walks a copy.
  private readonly open = new Set<TelnetConnection>();

  // For log lines and nothing else, like every id on this seam: the session
  // indexes by the connection object, so numbering from 1 here collides with
  // nothing.
  private nextId = 1;

  constructor(options: TelnetTransportOptions) {
    this.port = options.port;
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;

    // No connection listener here. A socket arriving before start() would have
    // no host to deliver to, and wiring the listener there keeps the host in
    // scope rather than read back off `this` for every byte that arrives.
    this.server = createServer();
  }

  // Resolves once the port is accepting connections and rejects when binding
  // fails, EADDRINUSE being the case that matters. The host is stored on each
  // connection as it opens, so the first client to arrive finds a session
  // waiting rather than typing into nothing.
  async start(host: ITransportHost): Promise<void> {
    this.server.on('connection', (socket) => {
      const connection = new TelnetConnection(
        `telnet-${this.nextId}`,
        socket,
        host,
        this.maxLineBytes,
        (closed) => {
          this.open.delete(closed);
        },
      );

      this.nextId += 1;
      this.open.add(connection);
    });

    await new Promise<void>((settle, reject) => {
      const onListening = (): void => {
        this.server.removeListener('error', onError);
        settle();
      };

      // Each removes the other: a listener left behind would catch an error
      // belonging to some later part of the server's life and settle a promise
      // that had already settled.
      const onError = (error: Error): void => {
        this.server.removeListener('listening', onListening);
        reject(error);
      };

      this.server.once('listening', onListening);
      this.server.once('error', onError);
      this.server.listen(this.port);
    });

    // debug, not info: announcing the server is whoever started it.
    host.logger.debug('Telnet server listening', { port: this.getPort() ?? this.port });
  }

  // Safe to call on a transport that never started, so a startup that failed
  // halfway unwinds through the same shutdown path as a running one.
  async stop(): Promise<void> {
    await new Promise<void>((settle) => {
      // The callback waits for the last accepted socket to close, which is why
      // the connections are closed inside this promise rather than before it.
      // On a server that never listened it is called with an
      // ERR_SERVER_NOT_RUNNING error and still settles this, which is the whole
      // of what makes the never-started case safe.
      this.server.close(() => settle());

      // A copy, because closing removes the connection from the set being
      // walked.
      for (const connection of [...this.open]) {
        // (1) Each one reaches the host's disconnected() on its way out,
        // through exactly the close() the engine calls. There is no second
        // teardown path here for the shutdown case to take.
        connection.close();
      }
    });

    // So a transport started again does not end up with two listeners wrapping
    // one socket, the older of them holding a host that has been torn down.
    this.server.removeAllListeners('connection');
  }

  // The port actually bound, which is what makes asking the OS for a free one
  // by passing 0 usable. Nullable rather than a union: there is one way to be
  // absent, and it is that nothing is listening.
  getPort(): number | undefined {
    const address = this.server.address();

    // A string address is a Unix socket path, which has no port at all.
    return typeof address === 'object' && address !== null ? address.port : undefined;
  }
}

// One socket as an IPlayerConnection: somewhere to send, and a way to end it.
// Everything the protocol imposes and the engine knows nothing about lives
// here — the buffer that turns bytes into lines, and the one bit of state that
// says whether this connection has given a name yet.
class TelnetConnection implements IPlayerConnection {
  readonly id: string;
  private readonly socket: Socket;
  private readonly host: ITransportHost;
  private readonly maxLineBytes: number;
  private readonly onClosed: (connection: TelnetConnection) => void;

  // Bytes that have arrived with no newline behind them yet.
  private pending: Buffer = Buffer.alloc(0);

  // The whole of this protocol's handshake. There is no join payload to read a
  // username out of, so the first line is taken as one and every line after it
  // is a command — which makes "has this connection named itself" a piece of
  // state the protocol imposes, and therefore the transport's to hold.
  private named = false;

  // The stats line as last rendered, with '' standing for a list that was
  // cleared. A client with a screen redraws a panel in place and a stream of text
  // can only append, so a world publishing every pulse would otherwise bury
  // everything else this connection is showing under copies of one line.
  private lastStats = '';

  // The group line as last rendered, with '' standing for no group, for the
  // reason lastStats gives. The message is the whole group rather than what
  // changed, so one that repeats what this player already has would otherwise
  // print the same line again under whatever came between.
  private lastGroup = '';

  private closed = false;

  constructor(
    id: string,
    socket: Socket,
    host: ITransportHost,
    maxLineBytes: number,
    onClosed: (connection: TelnetConnection) => void,
  ) {
    this.id = id;
    this.socket = socket;
    this.host = host;
    this.maxLineBytes = maxLineBytes;
    this.onClosed = onClosed;

    socket.on('data', (chunk) => {
      // The listener is typed for a socket that has had setEncoding() called on
      // it, and this one never does, so what arrives is bytes. Converted rather
      // than asserted: the branch that cannot be taken costs nothing, and an
      // assertion would be this file claiming something about a library it does
      // not control.
      this.receive(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });

    // An unhandled 'error' on a node:net socket is an uncaught exception, which
    // would take the process down with every player in it — one broken pipe
    // ending everybody's game. Node destroys the socket itself and follows with
    // 'close', so there is nothing to do here but say what happened: the
    // teardown is already on its way.
    socket.on('error', (error) => {
      this.host.logger.debug('Telnet connection failed', {
        connection: this.id,
        error: error.message,
      });
    });

    // (1) The one call every death goes through. Node emits 'close' once per
    // socket whatever ended it — the client dropped, this side called end(), or
    // the socket errored — so hanging the host's disconnected() here is what
    // makes those three cases one path instead of three that have to agree.
    socket.on('close', () => {
      this.finish();
    });

    // There is no handshake to answer and no banner to negotiate, so the prompt
    // is the whole of the protocol's opening: a person who has just connected
    // has to be told what the first line is for.
    this.write('Connected. Type a name to join.');
  }

  send(message: ServerMessage): void {
    // (4) Nothing at all after close(). A write on an ended socket fails
    // asynchronously rather than throwing, so without this the failure would
    // surface as a log line about a connection that is gone.
    if (this.closed) {
      return;
    }

    // A case each, and never one line that formats `message.type` and
    // `message.data` generically. That line would typecheck for ever and print
    // something useless the day another message is added, which is precisely
    // what the closed union exists to prevent: written out, the compiler stops
    // here until this transport has been taught to carry it.
    //
    // It is also where the crudeness lives. Every case below is state flattened
    // into a line of text because a line of text is what this protocol can
    // carry, and none of them is the prose a terminal deserves.
    switch (message.type) {
      case 'game:welcome':
        this.write(message.data.message);
        this.write(renderRoom(message.data.room));
        return;

      case 'game:rejected': {
        // The name did not take, so this connection goes back to wanting one.
        // The session deliberately leaves it open to be tried again, and
        // without this the next line would arrive as a command from a
        // connection with no player behind it. Not a rule about the world: it
        // is this protocol's handshake, which is the transport's own.
        this.named = false;

        const rejection = message.data;
        this.write(
          rejection.reason === 'invalid-name'
            ? `${rejection.detail} Type another name.`
            : rejection.reason === 'not-ready'
              ? 'The world is still loading. Type your name again in a moment.'
              : rejection.reason === 'full'
                ? 'The game is full. Type your name again in a little while.'
                : `That name was refused (${rejection.reason}). Type another name.`,
        );
        return;
      }

      case 'game:output':
        // The output type is dropped, and dropping it is the loss this file
        // admits to: a client with a screen tells an error from a narration by
        // drawing them differently, and a stream of text would have to say so
        // in words a renderer chooses.
        this.write(
          message.data.from === undefined
            ? message.data.content
            : `${message.data.from}: ${message.data.content}`,
        );
        return;

      case 'room:chat':
        // The timestamp is left out. A client with a layout puts one in a
        // margin; here it would sit in front of the words, on every line.
        this.write(`${message.data.from}: ${message.data.message}`);
        return;

      case 'room:update':
        this.write(renderRoom(message.data));
        return;

      case 'inventory:update':
        // Printed, and the alternative was to say nothing at all. A client with
        // a screen answers this by redrawing a panel, and a panel is precisely
        // what a stream of text does not have — so the only two things this
        // transport can do with the message are print it or drop it. Dropped,
        // what a player carries would be reachable only through a world that
        // happened to write a command for asking. The world beside this file
        // does — `inventory` — but that is a file a creator is free to delete,
        // and a transport that renders nothing on its own would then be hiding
        // a player's own hands on the strength of somebody else's decision.
        // This message is the whole of what the *engine* says about an
        // inventory, and that is the part this file can rely on.
        //
        // What that costs is admitted rather than left to be discovered. It now
        // lands behind every welcome and after every take and drop, and a take
        // already reprints the whole room because room:update goes to the room
        // the taker is standing in — so this line arrives under a block the
        // player has just read. One line against a player who cannot see their
        // own hands, and the line is what a renderer would learn to trim first.
        this.write(renderInventory(message.data));
        return;

      case 'player:stats': {
        const rendered = renderStats(message.data);
        if (rendered === this.lastStats) {
          return;
        }

        // Remembered before the empty check, because a clear is a change too:
        // without it, the same stats published after a clear would match the line
        // from before it and never be printed again.
        this.lastStats = rendered;

        // Silent where an empty inventory is not. `Carrying: nothing` answers
        // something every player has, while the engine gives stats no meaning and
        // a world may never publish any, so a line here would be noise behind
        // every welcome in a world that has none.
        if (rendered !== '') {
          this.write(rendered);
        }
        return;
      }

      case 'character:stats':
        // Deliberately writes nothing. This can fire on every hit, and a stream
        // of text can only append, so printing it would flood the terminal with
        // what the world's own combat lines have already narrated.
        return;

      case 'room:playerJoined': {
        const origin = message.data.origin;
        this.write(
          origin === undefined
            ? `${message.data.player.username} arrives.`
            : `${message.data.player.username} arrives from ${origin}.`,
        );
        return;
      }

      case 'room:playerLeft': {
        const destination = message.data.destination;
        this.write(
          destination === undefined
            ? `${message.data.player.username} leaves.`
            : `${message.data.player.username} leaves for ${destination}.`,
        );
        return;
      }

      case 'group:update': {
        const rendered = renderGroup(message.data);
        if (rendered === this.lastGroup) {
          return;
        }

        const previous = this.lastGroup;
        this.lastGroup = rendered;

        if (rendered !== '') {
          this.write(rendered);
          return;
        }

        // Where an emptied stats list says nothing, a group that is gone says
        // so. Leaving changes who this player is with, and a stream of text
        // that only ever appends would otherwise leave the last member list on
        // screen as though it still held. Only after a line that named one, so
        // the null that follows every welcome prints nothing.
        if (previous !== '') {
          this.write('You are not in a group.');
        }
        return;
      }

      case 'game:ended':
        // Sent ahead of the close, so this is the last line written and (3) is
        // what gets it read.
        this.write('The session is over.');
        return;

      default: {
        // Unreachable while every member of ServerMessage has a case above:
        // `message` is never here, and the assignment is what turns the next
        // member added into a compile error in this file.
        const unsent: never = message;
        this.host.logger.error('Refused a message this transport cannot send', {
          connection: this.id,
          message: unsent,
        });
        return;
      }
    }
  }

  close(): void {
    // (6) Idempotent. The flag also stops every later write, and the host hears
    // nothing from here: disconnected() hangs on the socket's own 'close', so
    // there is no second one to produce.
    if (this.closed) {
      return;
    }

    this.closed = true;

    // (3) end(), never destroy(). destroy() throws away whatever is still
    // queued, and what is queued at a close is the goodbye — the engine writes
    // game:ended and closes on the next line, so a destroy here would cut off
    // the last thing the player was meant to read.
    //
    // The callback runs once this side has flushed, and only then is the socket
    // destroyed. end() on its own half-closes: a peer that never answers the
    // FIN would hold the readable side open for as long as it liked, and with
    // it the player's name, their session and this transport's stop(). Cutting
    // after the flush ends that wait without costing a byte.
    this.socket.end(() => {
      this.socket.destroy();
    });
  }

  // Bytes off the wire, in whatever chunks TCP felt like: one line can arrive
  // in three pieces and three lines in one, so nothing here may assume that a
  // chunk is a message.
  private receive(chunk: Buffer): void {
    if (this.closed) {
      // Bytes that crossed a close in flight. There is no session left to say
      // them to.
      return;
    }

    this.pending = discardNegotiation(Buffer.concat([this.pending, chunk]));

    // The condition is re-read every pass because delivering a line can end the
    // connection — `quit` is one line, and everything after it in the same
    // chunk belongs to a session that no longer exists.
    while (!this.closed) {
      const newline = this.pending.indexOf(LINE_FEED);
      if (newline === -1) {
        break;
      }

      const line = this.pending.subarray(0, newline);
      this.pending = this.pending.subarray(newline + 1);
      this.deliver(decodeLine(line));
    }

    // What is left is a line still arriving. Past the ceiling it is not a line
    // at all: it is a client that will never send a newline, and the only way
    // to stop it spending memory is to stop listening to it.
    if (!this.closed && this.pending.length > this.maxLineBytes) {
      this.host.logger.warn('Closing a connection whose line never ended', {
        connection: this.id,
        bytes: this.pending.length,
      });
      // Told before it goes: from the other end, a connection that simply
      // vanished looks exactly like a server that fell over.
      this.write('That line is too long. Closing.');
      this.close();
    }
  }

  // One complete line, and the only decision this transport makes about what a
  // player typed.
  private deliver(line: string): void {
    if (!this.named) {
      // Taken as the name whatever it says, including a blank line. What makes
      // a name acceptable is the session's to judge and it judges it — this
      // knows only that the protocol has nowhere else to put a first line.
      this.named = true;
      this.host.received(this, { type: 'player:join', username: line });
      return;
    }

    // Handed over as typed. Which commands exist, what a blank line means and
    // what to say about a word that matches none of them are all the engine's,
    // and a transport that answered any of them would be answering on the
    // world's behalf.
    this.host.received(this, { type: 'player:command', input: line });
  }

  private write(text: string): void {
    try {
      // The world's own prose arrives with bare line feeds inside it — a
      // multi-paragraph description is one GameOutput — and they go out as
      // CR LF like every ending this file writes itself, for the reason the
      // EOL constant gives: a bare LF staircases a terminal left in raw mode.
      //
      // Controls come out here because every line passes through this call, and
      // not all of it is the creator's: what one player says reaches another's
      // terminal, where an escape sequence would be obeyed.
      const printable = text.replace(TERMINAL_CONTROLS, '');
      this.socket.write(`${printable.replace(/\r?\n/g, EOL)}${EOL}`);
    } catch (error) {
      // (4) send() never throws, and a socket is somewhere a write genuinely
      // can fail — unlike an array append, this has a kernel and a peer under
      // it. Logged and absorbed, so a delivery that failed costs this one
      // connection and never the broadcast the engine was halfway through.
      this.host.logger.error('Could not deliver a line to a player', {
        connection: this.id,
        error: messageOf(error),
      });
    }
  }

  private finish(): void {
    this.closed = true;

    // Out of the transport's set first, so a stop() walking that set never
    // reaches a connection that is already on its way out.
    this.onClosed(this);

    // (1) Exactly once, because Node emits 'close' exactly once for the socket
    // it actually closed. The whole teardown of a session hangs off this call.
    this.host.disconnected(this);
  }
}

// A room as text, and the clearest place to see what this transport gives up.
// The state names everyone present and marks each of them with a kind; all this
// can do is list them, so the reader appears in their own room and a threat
// reads like a shopkeeper. Sorting that out is the renderer's work, and this
// transport has no renderer — which is the point it exists to make.
function renderRoom(room: IRoomState): string {
  const lines = [room.name];

  // detail is the full prose and description the brief line beside a name. A
  // terminal has room for the long one, and falls back where a room has none.
  const prose = room.detail ?? room.description;
  if (prose !== undefined) {
    lines.push(prose);
  }

  if (room.exits.length > 0) {
    lines.push(`Exits: ${room.exits.join(', ')}`);
  }

  const present = [
    ...room.players.map((player) => player.username),
    ...room.npcs.map((npc) => npc.name),
    ...room.enemies.map((enemy) => enemy.name),
  ];

  if (present.length > 0) {
    lines.push(`Here: ${present.join(', ')}`);
  }

  // Last, below the occupants, and the position is the decision. The two
  // messages that move an item both end on the line naming where it ended up: a
  // take fans out room:update and then sends the taker their inventory, so the
  // last line they read is `Carrying:`; a drop sends that inventory first and
  // the room second, so the last line they read is this one. Whichever way the
  // thing went, the bottom of what just printed says where it is now.
  //
  // Read at all because it was not: IRoomState has carried `items` since the
  // item contract landed and nothing here ever looked at the field, so the floor
  // was invisible on this transport and a take reprinted a room without the one
  // thing about it that had changed. Nothing failed, and that is the shape of
  // the hazard — the closed union stops this file compiling the day a message is
  // added to it, while a field added to a payload it already renders goes
  // unmissed.
  //
  // Names only, so two identical swords name the same thing twice, for the
  // reason renderInventory gives. Omitted while the list is empty, like the two
  // lines above it and unlike `Carrying: nothing`: the whole block is rewritten
  // on every room:update, so a line absent here leaves no stale one standing.
  if (room.items.length > 0) {
    // `Items:` rather than a word for a floor. The state says these things are
    // in the room and never where in it, and a label that put them underfoot
    // would be this transport describing a world it cannot see.
    lines.push(`Items: ${room.items.map((item) => item.name).join(', ')}`);
  }

  return lines.join(EOL);
}

// What a player carries, as one line, and labelled the way this file already
// labels the exits and the occupants of a room: the message is the whole
// inventory rather than what changed, so the line replaces whatever the last
// one said exactly as a redrawn panel would.
//
// The empty list is printed too, and that is the case worth stating. Skipped,
// the line naming the last item a player dropped would stay on their screen as
// the answer to a question the engine has since corrected — which is the one
// thing an authoritative message exists to prevent, and it is at its emptiest
// that it matters most.
//
// Names and nothing else. Two instances of one prototype read as the same name
// twice: protoId is on each of them so that a client can group interchangeable
// copies, and grouping them is a renderer's work this transport has none of.
function renderInventory(items: readonly IItemPublic[]): string {
  if (items.length === 0) {
    return 'Carrying: nothing';
  }

  return `Carrying: ${items.map((item) => item.name).join(', ')}`;
}

// A player's stats as one line, or '' for an empty list. No bar for a stat with
// a max, because drawing one is a renderer's work and the two numbers already
// say everything it would.
//
// The label is the one thing here a world wrote, and write() keeps a line break
// inside world text on purpose, since a description is allowed paragraphs. This
// message is promised as one line, so the break is flattened here rather than in
// write(), where it would flatten that prose too. Trimmed so a label ending in a
// newline does not leave a double space in front of its number.
function renderStats(stats: readonly IStat[]): string {
  return stats
    .map((stat) => {
      const label = stat.label.replace(LINE_BREAKS, ' ').trim();

      return stat.max === undefined
        ? `${label} ${stat.value}`
        : `${label} ${stat.value}/${stat.max}`;
    })
    .join(' | ');
}

// A group as one line, members in the order the engine lists them and the
// leader marked in place rather than moved to the front, or '' for no group.
// That order is the engine's and it is join order; re-sorting it here would be
// this transport deciding something about the group the state did not say.
//
// A username is the one thing on this line a player chose, and it is flattened
// for the reason renderStats flattens a label: the message is promised as one
// line, and write() keeps line breaks on purpose.
function renderGroup(group: IGroupPublic | null): string {
  if (group === null) {
    return '';
  }

  const names = group.members.map((member) => {
    const name = member.username.replace(LINE_BREAKS, ' ').trim();

    return member.id === group.leaderId ? `${name} (leader)` : name;
  });

  return `Group: ${names.join(', ')}`;
}

// A real telnet client opens by negotiating options — IAC, byte 255, and what
// follows it — and this transport speaks none of them. Discarded rather than
// ignored, because ignored means arriving as part of somebody's username.
//
// This takes the whole buffer rather than each chunk, so a command cut across
// two of them is left where it is and removed once the rest of it lands.
function discardNegotiation(data: Buffer): Buffer {
  if (!data.includes(IAC)) {
    return data;
  }

  const kept: Buffer[] = [];
  let cursor = 0;

  while (cursor < data.length) {
    const start = data.indexOf(IAC, cursor);
    if (start === -1) {
      kept.push(data.subarray(cursor));
      break;
    }

    kept.push(data.subarray(cursor, start));

    const end = negotiationEnd(data, start);
    if (end === -1) {
      // Still arriving. Kept whole, so the next chunk completes it instead of
      // leaving a stray option byte loose in the stream.
      kept.push(data.subarray(start));
      break;
    }

    cursor = end;
  }

  return Buffer.concat(kept);
}

// Where the command starting at `at` ends, or -1 while it is still arriving.
function negotiationEnd(data: Buffer, at: number): number {
  const command = data[at + 1];
  if (command === undefined) {
    return -1;
  }

  // A subnegotiation carries a payload and runs until IAC SE. An IAC inside it
  // that is not followed by SE is an escaped byte of that payload, so the scan
  // steps over both rather than reading it as the end.
  if (command === SB) {
    let cursor = at + 2;

    for (;;) {
      const next = data.indexOf(IAC, cursor);
      const follows = next === -1 ? undefined : data[next + 1];

      if (follows === undefined) {
        return -1;
      }

      if (follows === SE) {
        return next + 2;
      }

      cursor = next + 2;
    }
  }

  // WILL, WONT, DO and DONT each name an option in a third byte.
  if (command >= WILL && command <= DONT) {
    return at + 3 <= data.length ? at + 3 : -1;
  }

  // Everything else is two bytes, including IAC IAC — an escaped 255 in the
  // data. Dropping that one costs a byte no name typed at a terminal has.
  return at + 2;
}

// One line's bytes as text. The split happened on the line feed byte, which no
// multi-byte character can contain — every continuation byte in UTF-8 is above
// 0x7f — so decoding a whole line here can never cut one in half.
function decodeLine(line: Buffer): string {
  // CR LF is the protocol's line ending and the LF is already gone. An index of
  // -1 on an empty line reads as undefined, which is the answer that leaves it
  // alone.
  const end = line[line.length - 1] === CARRIAGE_RETURN ? line.length - 1 : line.length;

  return line.subarray(0, end).toString('utf8');
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
