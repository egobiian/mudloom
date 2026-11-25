import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';

import type { ClientToServerEvents, JoinRejection, ServerToClientEvents } from '@mudloom/shared';
import { PROTOCOL_VERSION } from '@mudloom/shared';
import { Server as IOServer } from 'socket.io';
import type { Socket } from 'socket.io';

import type {
  ILogger,
  IPlayerConnection,
  ITransport,
  ITransportHost,
  ServerMessage,
} from '@mudloom/server';

// The extensions a client build actually ships. Everything else is handed over as
// a download rather than guessed at: a Content-Type invented for an unknown file
// is how a browser ends up treating an asset as something it is not.
const MIME: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

const FALLBACK_MIME = 'application/octet-stream';

// Answered by this class and never read from disk, which is what stops a file
// named `healthz` in a client build from impersonating the probe.
const HEALTH_PATH = '/healthz';

const INDEX_FILE = '/index.html';

// A bound on what one frame can make this server buffer and parse, refused by
// engine.io before socket.io decodes the packet or JSON.parse sees it, in place
// of a 1 MB default no client of this game has a use for. It is not the command
// limit: that stays in the session, so it holds for every transport. The size
// is set by it, though. A command at the session's 2048 UTF-16 code units, every
// one JSON-escaped as six-byte \uXXXX, is about 12 KiB plus the event envelope,
// so every command that length allows still arrives, to be run or refused there;
// a bigger frame is not a command any client sends.
//
// Over websocket, ws closes the connection with 1009 and engine.io closes the
// socket on that error, so `disconnect` fires as for any drop. Over polling the
// POST is answered 413 and its payload discarded, and engine.io does not end the
// session there: the client sees a failed post and drops it, or the ping
// timeout does.
const MAX_MESSAGE_BYTES = 16 * 1024;

// Listen events first, emit events second: reversed, the generics still
// typecheck and then reject every emit this file makes.
type GameSocket = Socket<ClientToServerEvents, ServerToClientEvents>;

// This transport's own configuration, and it stays out of @mudloom/shared: a
// port and a filesystem root are none of the client's business. No logger and no
// health provider — both belong to the engine and arrive with the host at
// start().
export interface SocketIOTransportOptions {
  // A port belongs to whoever has one, and this is the transport that has one.
  port: number;
  // Absent is a supported way to run rather than a mistake: in development Vite
  // serves the client on its own port and proxies /socket.io here, so nothing
  // asks this server for a file. A root that does not exist is the same case, and
  // it is discovered per request — a build directory can appear while the server
  // is already up.
  clientPath?: string;
}

// The transport that serves the web client: one node:http server with a static
// file handler of its own, and socket.io attached to it, so the game and the
// page it is played on share a port and an origin. Sharing the origin is why
// socket.io needs no CORS entry here.
//
// The port is this class's, taken as a construction option, because a port
// belongs to whoever opens one and the engine opens none — it is handed a
// transport and never learns what that transport listens on, or whether it
// listens at all.
//
// Everything the engine says arrives as a ServerMessage and leaves as an emit;
// everything a client says is read off the wire here and handed on as a
// ClientMessage.
export class SocketIOTransport implements ITransport {
  private readonly httpServer: HttpServer;
  private readonly io: IOServer<ClientToServerEvents, ServerToClientEvents>;
  private readonly port: number;
  // Resolved once, at construction: a root resolved per request against a working
  // directory that differs by launch mode would move the boundary with it.
  private readonly staticRoot?: string;
  // Held from start(), because the two things read outside it — the log line a
  // failed request writes and the numbers /healthz publishes — are the host's.
  // Absent before then, and nothing is listening before then either, so neither
  // question can be asked yet.
  private host: ITransportHost | undefined = undefined;

  constructor(options: SocketIOTransportOptions) {
    this.port = options.port;

    // exactOptionalPropertyTypes, the same shape Room's constructor uses.
    if (options.clientPath !== undefined) {
      this.staticRoot = resolve(options.clientPath);
    }

    this.httpServer = createServer((req, res) => {
      // The listener signature returns void, and void is bivariant as a return
      // type, so an async handler typechecks here and hands back a promise
      // anyway — one that would take the process down on rejection. The handler
      // is written not to reject; this makes that a property of the class.
      void this.handleRequest(req, res).catch((error: unknown) => {
        this.host?.logger.error('Request handler failed', {
          url: req.url ?? '',
          error: messageOf(error),
        });
        // A request that got no answer is worse than a wrong one: the client
        // waits out its own timeout. Both guards cover the case where the failure
        // happened after the response was already on its way out.
        if (!res.headersSent) {
          res.writeHead(500);
        }
        if (!res.writableEnded) {
          res.end();
        }
      });
    });

    this.io = new IOServer<ClientToServerEvents, ServerToClientEvents>(this.httpServer, {
      maxHttpBufferSize: MAX_MESSAGE_BYTES,
    });
  }

  // Resolves once the port is accepting connections, and rejects when binding
  // fails — EADDRINUSE being the case that matters. A caller holding a resolved
  // promise is entitled to assume there is something to connect to.
  //
  // The host is stored and the sockets are wired before anything listens, so the
  // first client to arrive finds a session waiting for it rather than hanging on
  // the login screen.
  async start(host: ITransportHost): Promise<void> {
    this.host = host;

    this.io.on('connection', (socket) => {
      // One wrapper per socket, made here and handed over on every message: the
      // session indexes by this object, so a second wrapper for the same socket
      // would be a second connection as far as it is concerned.
      const connection = new SocketConnection(socket, host.logger);

      // Typed as unknown against the event map on purpose. The map says what a
      // well-behaved client sends; this is the side of the wire where a client
      // sends whatever it likes, and the parsing below is what turns the one
      // into the other.
      socket.on('player:join', (data: unknown) => {
        receiveJoin(host, connection, data);
      });

      socket.on('player:command', (data: unknown) => {
        receiveCommand(host, connection, data);
      });

      // socket.io fires this for a close asked for on this side exactly as it
      // does for a client that dropped, which is what gives obligation (1) for
      // free: every connection that dies reaches the host here, once, whatever
      // ended it. The whole teardown of a session hangs off that.
      socket.on('disconnect', () => {
        host.disconnected(connection);
      });
    });

    await new Promise<void>((settle, reject) => {
      const onListening = (): void => {
        this.httpServer.removeListener('error', onError);
        settle();
      };

      // Each removes the other: a listener left behind would catch an error
      // belonging to some later part of the server's life and settle a promise
      // that had already settled.
      const onError = (error: Error): void => {
        this.httpServer.removeListener('listening', onListening);
        reject(error);
      };

      this.httpServer.once('listening', onListening);
      this.httpServer.once('error', onError);
      this.httpServer.listen(this.port);
    });

    // debug, not info: announcing the server is whoever started it.
    host.logger.debug('HTTP server listening', { port: this.getPort() ?? this.port });
  }

  // Safe to call on a transport that never started, so a startup that failed
  // halfway unwinds through the same shutdown path as a running one.
  async stop(): Promise<void> {
    await new Promise<void>((settle) => {
      // io.close() disconnects socket.io's clients and then closes the HTTP
      // server it was attached to, whose callback waits for the last connection.
      this.io.close(() => settle());

      // And a plain keep-alive HTTP connection is one socket.io knows nothing
      // about: a browser that fetched /healthz and kept its socket would leave
      // that callback pending and the process alive.
      this.httpServer.closeAllConnections();
    });

    // Normally already false, since io.close() closed it. The guard is the point:
    // an unconditional second close would be a double close.
    if (this.httpServer.listening) {
      await new Promise<void>((settle) => {
        this.httpServer.close(() => settle());
      });
    }

    // So a transport started again does not end up with two listeners wrapping
    // one socket, the older of them holding a host that has been torn down.
    // Without this, a join after a restart is processed once per run the
    // transport has had: one welcome, then name-taken for the same player.
    this.io.removeAllListeners('connection');
  }

  // The port actually bound, which is what makes asking the OS for a free one by
  // passing 0 usable. Nullable rather than a union: there is one way to be
  // absent, and it is that nothing is listening.
  getPort(): number | undefined {
    const address = this.httpServer.address();

    // A string address is a Unix socket path, which has no port at all.
    return typeof address === 'object' && address !== null ? address.port : undefined;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const pathname = pathnameOf(req.url);

    // Checked first, so the route exists whether or not there is a client build
    // behind it. The method is deliberately not part of the match: a POST that
    // fell through to the static handler would put a file named `healthz` back
    // within reach, which is the impersonation this ordering prevents.
    if (pathname === HEALTH_PATH) {
      this.serveHealth(res);
      return;
    }

    await this.serveStatic(pathname, res);
  }

  private serveHealth(res: ServerResponse): void {
    // No host means start() has not run, and nothing is listening before it
    // does, so this cannot be reached. The fallback is the answer it would
    // deserve anyway: a server with no engine behind it takes no players.
    const snapshot = this.host?.health() ?? { ready: false, players: 0, rooms: 0 };

    // 503 while the world is still loading is the whole reason a readiness probe
    // asks: a process whose port accepts but whose world is not loaded cannot
    // take players yet, and a TCP check cannot tell the two apart.
    const body = JSON.stringify({
      status: snapshot.ready ? 'ok' : 'loading',
      // Whole seconds: a probe reads this to notice a restart, and the fractional
      // part is noise at that resolution.
      uptime: Math.floor(process.uptime()),
      players: snapshot.players,
      rooms: snapshot.rooms,
    });

    send(res, snapshot.ready ? 200 : 503, 'application/json', Buffer.from(body));
  }

  private async serveStatic(pathname: string, res: ServerResponse): Promise<void> {
    const root = this.staticRoot;
    if (root === undefined) {
      notFound(res);
      return;
    }

    let decoded: string;
    try {
      // Decoded before the containment check below, never after: `%2e%2e%2f` is a
      // `../` in disguise, and a check that ran first would wave it through and
      // then resolve it on the way to the filesystem.
      decoded = decodeURIComponent(pathname);
    } catch {
      // decodeURIComponent throws URIError on a malformed escape such as /%zz.
      // The input is attacker-controlled, so it is a 404 like any other bad path
      // rather than a throw out of a request that would then go unanswered.
      notFound(res);
      return;
    }

    const filePath = join(root, decoded === '/' ? INDEX_FILE : decoded);

    // join() is what normalises the `..` segments, so containment is verified
    // after it and never inferred from the shape of what arrived. The trailing
    // separator matters: a sibling directory whose name merely starts with the
    // root would pass a bare startsWith. No SPA fallback and no directory
    // listing — both are decisions, and neither is this server's to take unasked.
    if (!filePath.startsWith(root + sep)) {
      notFound(res);
      return;
    }

    try {
      const data = await readFile(filePath);
      // Case-folded for the same reason a filesystem is: on a case-insensitive
      // one, LOGO.PNG and logo.png are the same file and deserve the same type.
      const mime = MIME[extname(filePath).toLowerCase()] ?? FALLBACK_MIME;
      send(res, 200, mime, data);
    } catch {
      // Every read failure is the same answer. A body that told an ENOENT from an
      // EACCES would map the filesystem for whoever kept asking.
      notFound(res);
    }
  }
}

// One socket as an IPlayerConnection, which is the whole of what the engine sees
// of this transport: somewhere to send, and a way to end it.
class SocketConnection implements IPlayerConnection {
  // socket.io's own, so a line in the engine's log and a line in socket.io's
  // name the same connection. For logs and nothing else — the session keys by
  // this object.
  readonly id: string;
  private readonly socket: GameSocket;
  private readonly logger: ILogger;
  private closed = false;

  constructor(socket: GameSocket, logger: ILogger) {
    this.socket = socket;
    this.id = socket.id;
    this.logger = logger;
  }

  send(message: ServerMessage): void {
    // (4) Nothing at all after close(), and nothing once the socket has left
    // either. A client can leave the namespace and keep the wire open, and an
    // emit on that socket still writes to the wire, where a later session may
    // be listening. socket.io clears `connected` before it fires `disconnect`,
    // so a leave hook running inside that event is refused here too.
    if (this.closed || !this.socket.connected) {
      return;
    }

    try {
      // A case each, and not one emit(message.type, message.data). That line
      // would typecheck for ever and carry nothing the day another message is
      // added, which is precisely the failure the closed union exists to
      // prevent: written out, the compiler stops here until this file has been
      // taught to carry it.
      switch (message.type) {
        case 'game:welcome':
          this.socket.emit('game:welcome', message.data);
          return;

        case 'game:rejected':
          this.socket.emit('game:rejected', message.data);
          return;

        case 'game:output':
          this.socket.emit('game:output', message.data);
          return;

        case 'room:chat':
          this.socket.emit('room:chat', message.data);
          return;

        case 'room:update':
          this.socket.emit('room:update', message.data);
          return;

        case 'inventory:update':
          this.socket.emit('inventory:update', message.data);
          return;

        case 'player:stats':
          this.socket.emit('player:stats', message.data);
          return;

        case 'character:stats':
          this.socket.emit('character:stats', message.data);
          return;

        case 'room:playerJoined':
          this.socket.emit('room:playerJoined', message.data);
          return;

        case 'room:playerLeft':
          this.socket.emit('room:playerLeft', message.data);
          return;

        case 'group:update':
          this.socket.emit('group:update', message.data);
          return;

        case 'game:ended':
          // Emitted bare, like the event's own signature: there is nothing on
          // this message to carry over.
          this.socket.emit('game:ended');
          return;

        default: {
          // Unreachable while every member of ServerMessage has a case above:
          // `message` is never here, and the assignment is what turns the next
          // member added into a compile error in this file.
          const unsent: never = message;
          this.logger.error('Refused a message this transport cannot send', {
            connection: this.id,
            message: unsent,
          });
          return;
        }
      }
    } catch (error) {
      // (4) send() never throws. A delivery that fails costs this one
      // connection, never the caller and never the broadcast the caller was
      // halfway through.
      this.logger.error('Could not deliver a message to a player', {
        connection: this.id,
        message: message.type,
        error: messageOf(error),
      });
    }
  }

  close(): void {
    // (6) Idempotent, and in particular no second disconnected(): socket.io
    // fires its disconnect event once for the socket it actually closed.
    if (this.closed) {
      return;
    }

    this.closed = true;

    // (3) Flushes before it cuts: engine.io waits for a non-empty write buffer
    // to drain before it shuts the transport down, which is what makes a
    // goodbye followed by a close a goodbye the player actually reads. `true`
    // closes the underlying connection rather than only leaving the namespace.
    this.socket.disconnect(true);
  }
}

// Everything a raw player:join has to survive before there is a session to hand
// it to. The event map says what a well-behaved client sends and this is the
// side of the wire where that is a hope, so each thing the type asserts is
// checked here (§13.3) — which is exactly the work a transport owes the host:
// by the time a ClientMessage exists, its fields are what they claim to be.
function receiveJoin(host: ITransportHost, connection: IPlayerConnection, data: unknown): void {
  if (typeof data !== 'object' || data === null) {
    rejectJoin(host, connection, { reason: 'invalid-name', detail: 'A join carries a username.' });
    return;
  }

  // Before the name, and before anything else about the join is considered: a
  // client that does not agree on the protocol is one whose fields cannot be
  // trusted to mean what they say. A client that sends no protocol at all fails
  // here too, which is right: it predates the handshake.
  //
  // Here rather than in the session, because this answers one failure — a
  // cached browser bundle outliving the deploy that changed the contract — and
  // that is a fact about how a page is delivered rather than about a session.
  const protocol = 'protocol' in data ? data.protocol : undefined;
  if (protocol !== PROTOCOL_VERSION) {
    rejectJoin(host, connection, { reason: 'stale-client', expected: PROTOCOL_VERSION });
    return;
  }

  const username = 'username' in data ? data.username : undefined;
  if (typeof username !== 'string') {
    rejectJoin(host, connection, { reason: 'invalid-name', detail: 'A username has to be text.' });
    return;
  }

  // What makes a name acceptable is the session's to judge and is judged there:
  // all this says is that the field is text. A resumeId that is anything but
  // text is no answer about the name being claimed, so it is left out entirely
  // and the session reads a plain join — one of two literals rather than one
  // with an undefined in it, because under exactOptionalPropertyTypes an absent
  // property and one holding undefined are different things.
  const resumeId = 'resumeId' in data ? data.resumeId : undefined;

  host.received(
    connection,
    typeof resumeId === 'string'
      ? { type: 'player:join', username, resumeId }
      : { type: 'player:join', username },
  );
}

// The same work for a command, and the answer differs because the sender does:
// whoever sent this may already be in the world with a log to print into.
function receiveCommand(host: ITransportHost, connection: IPlayerConnection, data: unknown): void {
  // Two ways one payload is malformed — not an object at all, or an `input`
  // that is not a string — and one answer for both, because there is nothing
  // the player could do differently about either.
  const input =
    typeof data === 'object' && data !== null && 'input' in data ? data.input : undefined;

  if (typeof input !== 'string') {
    // Answered rather than dropped: whoever typed this is waiting on it, and in
    // silence it would look exactly like a command that ran and did nothing, so
    // they would type it again and again. The line names the client rather than
    // the input, because a malformed payload is a client bug and no word they
    // could pick instead would fix it.
    connection.send({
      type: 'game:output',
      data: { type: 'error', content: 'Your client sent a command this server could not read.' },
    });
    host.logger.warn('Ignoring a malformed command payload', { connection: connection.id });
    return;
  }

  host.received(connection, { type: 'player:command', input });
}

function rejectJoin(
  host: ITransportHost,
  connection: IPlayerConnection,
  rejection: JoinRejection,
): void {
  // Answered, never dropped: the client is on the login screen with no log to
  // print into, so a join that fails in silence cannot be told from one that
  // hung (§13.3). The connection stays open, so the player can try again
  // without reconnecting.
  connection.send({ type: 'game:rejected', data: rejection });
  host.logger.debug('Join rejected', { connection: connection.id, reason: rejection.reason });
}

function pathnameOf(url: string | undefined): string {
  // The query string is not part of the path. Left on, a cache-busting `?v=2`
  // becomes part of a filename and 404s a file sitting right there, and
  // /healthz?probe=1 misses the route the probe meant to reach.
  return (url ?? '/').split('?')[0] || '/';
}

// Every response carries its length. Without one Node frames the body as chunked,
// which is legal and which no cache, proxy or progress bar can do anything with.
function send(res: ServerResponse, status: number, mime: string, body: Buffer): void {
  res.writeHead(status, { 'Content-Type': mime, 'Content-Length': body.byteLength });
  res.end(body);
}

function notFound(res: ServerResponse): void {
  send(res, 404, 'text/plain', Buffer.from('Not found'));
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
