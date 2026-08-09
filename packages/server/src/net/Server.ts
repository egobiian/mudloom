import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';

import type { ClientToServerEvents, ServerToClientEvents } from '@mudloom/shared';
import { Server as IOServer } from 'socket.io';

import type { ILogger } from '../logging/logger.js';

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

// What /healthz reports, read per request rather than held: readiness flips when
// the world finishes loading and the counts change with every join. Counts and
// nothing else — no names, no paths, no configuration — because the probe is
// unauthenticated by design.
export interface IHealthSnapshot {
  ready: boolean;
  players: number;
  rooms: number;
}

// Server-owned configuration, so it stays out of @mudloom/shared: a filesystem
// root, a logger and a health provider are none of the client's business.
export interface ServerOptions {
  // Absent is a supported way to run rather than a mistake: in development Vite
  // serves the client on its own port and proxies /socket.io here, so nothing
  // asks this server for a file. A root that does not exist is the same case, and
  // it is discovered per request — a build directory can appear while the server
  // is already up.
  clientPath?: string;
  // Required rather than defaulted, because whoever constructs this already holds
  // the engine's logger: a transport that picked its own would write to a stream
  // the caller had deliberately silenced.
  logger: ILogger;
  // A provider and not a value, because the answer changes while the process
  // runs. Injected, which is what makes this class testable on its own.
  health: () => IHealthSnapshot;
}

// The transport: one node:http server with a static file handler of its own, and
// socket.io attached to it so the game and the page it is played on share a port
// and an origin. Sharing the origin is why socket.io needs no CORS entry here.
//
// Internal to the package like Room and WorldManager. What the client sees of
// this is the socket, and the socket speaks the shared contract.
export class Server {
  private readonly httpServer: HttpServer;
  private readonly io: IOServer<ClientToServerEvents, ServerToClientEvents>;
  // Resolved once, at construction: a root resolved per request against a working
  // directory that differs by launch mode would move the boundary with it.
  private readonly staticRoot?: string;
  private readonly logger: ILogger;
  private readonly health: () => IHealthSnapshot;

  constructor(options: ServerOptions) {
    this.logger = options.logger;
    this.health = options.health;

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
        this.logger.error('Request handler failed', {
          url: req.url ?? '',
          error: error instanceof Error ? error.message : String(error),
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

    this.io = new IOServer<ClientToServerEvents, ServerToClientEvents>(this.httpServer);
  }

  // Resolves once the port is accepting connections, and rejects when binding
  // fails — EADDRINUSE being the case that matters. A caller holding a resolved
  // promise is entitled to assume there is something to connect to.
  async listen(port: number): Promise<void> {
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
      this.httpServer.listen(port);
    });

    // debug, not info: announcing the server is whoever started it.
    this.logger.debug('HTTP server listening', { port: this.getPort() ?? port });
  }

  // Safe to call on a Server that never listened, so a startup that failed
  // halfway unwinds through the same shutdown path as a running one.
  async close(): Promise<void> {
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
  }

  // The typed instance, for whoever wires the connection handling onto it.
  getIO(): IOServer<ClientToServerEvents, ServerToClientEvents> {
    return this.io;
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
    const snapshot = this.health();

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
