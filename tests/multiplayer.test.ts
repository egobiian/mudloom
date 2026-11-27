import { createConnection } from 'node:net';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { JoinRejection, PlayerNotification, WelcomePayload } from '@mudloom/shared';
import { PROTOCOL_VERSION } from '@mudloom/shared';
import { io as ioClient } from 'socket.io-client';
import type { Socket } from 'socket.io-client';

// Not exported from @mudloom/server's public entry point on purpose — Server
// and ConnectionHandler are internal, the way Room and WorldManager are in
// room.test.ts and world-manager.test.ts. GameEngine happens to be exported,
// but it is imported the same way as its collaborators here for one reason:
// so this file never depends on packages/server having been built. Imported
// straight from source by relative path, same as the other two suites.
import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
// Every engine in this file gets its own in-memory database: isolation with
// nothing on disk, no shared state between test files and no cleanup step, the
// same way port: 0 gets an isolated port. Nothing here ever reaches the
// project's own data/.
import { makeSqliteStores } from '../packages/storage-sqlite/src/index.ts';

// The transport this suite actually opens sockets through. Imported by its
// real .ts extension, the same reasoning as every relative import above: this
// file runs as authored, and tests/tsconfig.json allows the extension.
import { SocketIOTransport } from '../packages/transport-socketio/src/index.ts';

// Injected so the suite never prints the engine's own output — that the
// engine can be silenced this way is itself part of the contract under test.
const silentLogger: ILogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

// Anchored to the module, not the working directory, the same reasoning
// app/main.ts uses for gamePath: cwd differs by how the suite is launched,
// this file's own location never does. Points at the repository's own
// game/, never a fixture copy — this suite has no world of its own to
// author, and the real one already has exactly one room marked start: true.
const gamePath = join(import.meta.dirname, '..', 'game');

// This monorepo's own client build, resolved the same way gamePath above is:
// anchored to this file's own location rather than the working directory. The
// path traversal suite below needs a real static root to climb out of, since
// escaping towards a root that does not exist would 404 whether or not the
// guard being tested exists at all.
const clientPath = join(import.meta.dirname, '..', 'packages', 'client', 'dist');

// A socket.io-client Socket typed against the same event maps the server
// speaks, so a correctly-shaped test reads normally. Several tests below
// still need to send a payload that shape would reject at compile time — a
// missing protocol, a numeric username — because that is exactly what the
// server has to defend against from a client it does not control; those
// calls go through emitUntyped() instead of socket.emit().
type TestSocket = Socket;

// getPort() answers `number | undefined`, since the one way to be absent is
// that nothing is listening. A suite that is about to connect a client has
// nothing to do with that case but fail loudly at it: thrown here rather than
// asserted with a non-null assertion, so a transport that never bound a port
// fails at the line that proves it instead of three assertions later with a
// confusing message about a connection that never opened.
function requireBoundPort(transport: SocketIOTransport): number {
  const boundPort = transport.getPort();
  if (boundPort === undefined) {
    throw new Error('Transport has no bound port; did start() run?');
  }
  return boundPort;
}

describe('multiplayer', () => {
  let engine: GameEngine;
  let port: number;
  // Every socket opened by any test in this file, closed once at the very
  // end. Not cleared between tests: one engine per file means the room and
  // its indexes persist across tests by design, so a socket a test does not
  // explicitly close simply keeps sitting in the room — which is why tests
  // that assert on the occupant list below check that it contains the
  // players they placed there rather than that it holds only those players.
  const clients: TestSocket[] = [];

  // Held so start() can be asked which port it actually bound: a port
  // belongs to the transport that opened it, not to the engine handed one.
  let transport: SocketIOTransport;

  beforeAll(async () => {
    transport = new SocketIOTransport({ port: 0, clientPath });
    engine = new GameEngine({
      name: 'Multiplayer Test World',
      gamePath,
      logger: silentLogger,
      stores: makeSqliteStores({ dbPath: ':memory:', logger: silentLogger }),
      transports: [transport],
    });
    await engine.loadWorld();
    await engine.start();
    port = requireBoundPort(transport);
  });

  afterAll(async () => {
    // Includes sockets a test expected the server to have already closed —
    // closing an already-closed socket.io-client connection is a no-op, and
    // the point of the sweep is to never trust that expectation blindly.
    for (const client of clients) {
      client.close();
    }
    await engine.stop();
  });

  // Connects and resolves once socket.io has confirmed the connection, so
  // every test starts from a socket it knows is live rather than one still
  // mid-handshake. reconnection: false is what lets the suite exit on its
  // own: without it, closing the server at the end leaves reconnection
  // timers running past the last test. transports: ['websocket'] is what
  // makes a connection one round trip rather than a polling handshake that
  // upgrades.
  function openClient(): Promise<TestSocket> {
    return new Promise((resolve, reject) => {
      const socket: TestSocket = ioClient(`http://localhost:${port}`, {
        reconnection: false,
        transports: ['websocket'],
      });
      clients.push(socket);
      socket.once('connect', () => resolve(socket));
      socket.once('connect_error', (error: Error) => reject(error));
    });
  }

  // The untyped escape hatch player:join tests for invalid input need: the
  // real ClientToServerEvents shape requires a string username and a
  // numeric protocol, which is exactly what a client sending garbage would
  // not have. Server-side validation is the only thing standing between
  // that payload and a crash, so the test has to be able to send it.
  function emitUntyped(socket: TestSocket, event: string, data: unknown): void {
    (socket as unknown as { emit: (event: string, data: unknown) => void }).emit(event, data);
  }

  type JoinOutcome =
    | { event: 'game:welcome'; payload: WelcomePayload }
    | { event: 'game:rejected'; payload: JoinRejection };

  // Resolves with whichever of game:welcome or game:rejected the server
  // sends back first. A helper that waited only for the one a test expects
  // would turn a wrong outcome into a timeout, which reports as "slow"
  // rather than "wrong" — this is what lets a test assert on the outcome
  // it actually got.
  function join(socket: TestSocket, data: Record<string, unknown>): Promise<JoinOutcome> {
    return new Promise((resolve) => {
      const onWelcome = (payload: WelcomePayload): void => {
        socket.off('game:rejected', onRejected);
        resolve({ event: 'game:welcome', payload });
      };
      const onRejected = (payload: JoinRejection): void => {
        socket.off('game:welcome', onWelcome);
        resolve({ event: 'game:rejected', payload });
      };
      socket.once('game:welcome', onWelcome);
      socket.once('game:rejected', onRejected);
      emitUntyped(socket, 'player:join', data);
    });
  }

  // A join that is expected to succeed. Most tests only care about the
  // welcome that comes back, and asserting `event === 'game:welcome'` by
  // hand at every call site would bury the one line that actually differs
  // between them.
  async function joinAndExpectWelcome(
    socket: TestSocket,
    data: Record<string, unknown>,
  ): Promise<WelcomePayload> {
    const outcome = await join(socket, data);
    expect(outcome.event).toBe('game:welcome');
    return outcome.payload as WelcomePayload;
  }

  async function joinAndExpectRejection(
    socket: TestSocket,
    data: Record<string, unknown>,
  ): Promise<JoinRejection> {
    const outcome = await join(socket, data);
    expect(outcome.event).toBe('game:rejected');
    return outcome.payload as JoinRejection;
  }

  describe('joining the world', () => {
    it('both clients that join receive game:welcome, each carrying the room state', async () => {
      const amara = await openClient();
      const boris = await openClient();

      const amaraWelcome = await joinAndExpectWelcome(amara, {
        username: 'Amara',
        protocol: PROTOCOL_VERSION,
      });
      const borisWelcome = await joinAndExpectWelcome(boris, {
        username: 'Boris',
        protocol: PROTOCOL_VERSION,
      });

      expect(amaraWelcome.room.id).toBe('town-square');
      expect(borisWelcome.room.id).toBe('town-square');
      expect(Array.isArray(amaraWelcome.room.exits)).toBe(true);
      expect(Array.isArray(borisWelcome.room.exits)).toBe(true);
    });

    it("puts the second occupant in the first client's room:playerJoined, with the full IPlayerPublic and no origin key", async () => {
      const cara = await openClient();
      await joinAndExpectWelcome(cara, { username: 'Cara', protocol: PROTOCOL_VERSION });

      const notified = new Promise<PlayerNotification>((resolve) => {
        cara.once('room:playerJoined', resolve);
      });

      const drew = await openClient();
      const drewWelcome = await joinAndExpectWelcome(drew, {
        username: 'Drew',
        protocol: PROTOCOL_VERSION,
      });

      const notification = await notified;

      expect(notification.player).toEqual({ id: drewWelcome.playerId, username: 'Drew' });
      // A player spawning into the world walked in from nowhere, so origin is
      // absent rather than set to undefined — `in` is what tells the two
      // apart; toBeUndefined() would pass for both.
      expect('origin' in notification).toBe(false);
    });

    it("lists both occupants in the second client's own welcome", async () => {
      const elle = await openClient();
      const elleWelcome = await joinAndExpectWelcome(elle, {
        username: 'Elle',
        protocol: PROTOCOL_VERSION,
      });

      const finn = await openClient();
      const finnWelcome = await joinAndExpectWelcome(finn, {
        username: 'Finn',
        protocol: PROTOCOL_VERSION,
      });

      expect(finnWelcome.room.players).toEqual(
        expect.arrayContaining([
          { id: elleWelcome.playerId, username: 'Elle' },
          { id: finnWelcome.playerId, username: 'Finn' },
        ]),
      );
    });

    it('a joiner receives no room:playerJoined about itself', async () => {
      const first = await openClient();
      await joinAndExpectWelcome(first, { username: 'SelfCheckA', protocol: PROTOCOL_VERSION });

      const second = await openClient();
      const secondNotifications: PlayerNotification[] = [];
      second.on('room:playerJoined', (payload: PlayerNotification) => {
        secondNotifications.push(payload);
      });

      await joinAndExpectWelcome(second, { username: 'SelfCheckB', protocol: PROTOCOL_VERSION });

      // A third join is the flush: once `second` has seen an event naming
      // this player, any event about its own join — which the server would
      // have sent first, being on the same connection — has already
      // arrived or never will. That is what turns "no event so far" into a
      // fact rather than a guess about timing.
      const sawThird = new Promise<void>((resolve) => {
        second.on('room:playerJoined', (payload: PlayerNotification) => {
          if (payload.player.username === 'SelfCheckC') {
            resolve();
          }
        });
      });
      const third = await openClient();
      await joinAndExpectWelcome(third, { username: 'SelfCheckC', protocol: PROTOCOL_VERSION });
      await sawThird;

      expect(secondNotifications).toHaveLength(1);
      expect(secondNotifications[0]?.player.username).toBe('SelfCheckC');
    });
  });

  describe('disconnecting', () => {
    it('broadcasts room:playerLeft to whoever is left, with no destination key', async () => {
      const stayer = await openClient();
      await joinAndExpectWelcome(stayer, { username: 'Stayer', protocol: PROTOCOL_VERSION });

      const leaver = await openClient();
      const leaverWelcome = await joinAndExpectWelcome(leaver, {
        username: 'Leaver',
        protocol: PROTOCOL_VERSION,
      });

      const playerLeft = new Promise<PlayerNotification>((resolve) => {
        stayer.once('room:playerLeft', resolve);
      });

      leaver.close();
      const notification = await playerLeft;

      expect(notification.player).toEqual({ id: leaverWelcome.playerId, username: 'Leaver' });
      // Absent exactly when a player disconnects rather than walking out
      // through an exit, the same distinction room:playerJoined makes with
      // origin — `in` and not toBeUndefined() for the same reason.
      expect('destination' in notification).toBe(false);
    });
  });

  describe('invalid usernames', () => {
    it('rejects an empty username with invalid-name', async () => {
      const socket = await openClient();
      const rejection = await joinAndExpectRejection(socket, {
        username: '',
        protocol: PROTOCOL_VERSION,
      });

      expect(rejection.reason).toBe('invalid-name');
    });

    it('rejects a whitespace-only username with invalid-name', async () => {
      const socket = await openClient();
      const rejection = await joinAndExpectRejection(socket, {
        username: '    ',
        protocol: PROTOCOL_VERSION,
      });

      expect(rejection.reason).toBe('invalid-name');
    });

    it('rejects a username over 20 characters with invalid-name', async () => {
      const socket = await openClient();
      const rejection = await joinAndExpectRejection(socket, {
        username: 'a'.repeat(21),
        protocol: PROTOCOL_VERSION,
      });

      expect(rejection.reason).toBe('invalid-name');
    });

    it('rejects a username containing a control character with invalid-name', async () => {
      // Built with String.fromCharCode rather than typed as a literal escape,
      // so the source itself carries no raw control byte.
      const bell = String.fromCharCode(7);
      const socket = await openClient();
      const rejection = await joinAndExpectRejection(socket, {
        username: `Bad${bell}Name`,
        protocol: PROTOCOL_VERSION,
      });

      expect(rejection.reason).toBe('invalid-name');
    });

    // Every character outside A-Z, a-z and 0-9 is refused, and these are the
    // ones the rule exists for: each lets one name pass for another on screen.
    // Built from code points rather than typed, so the source carries no
    // invisible or look-alike character of its own.
    it.each([
      ['a space', 'Pell Marsh'],
      ['a zero-width space', `Ana${String.fromCodePoint(0x200b)}`],
      ['a right-to-left override', `${String.fromCodePoint(0x202e)}anA`],
      ['a Cyrillic letter drawn like a Latin one', `${String.fromCodePoint(0x0410)}na`],
      ['an accented letter', `In${String.fromCodePoint(0x00ed)}go`],
      ['punctuation', 'O_Brien'],
    ])('rejects a username containing %s with invalid-name, naming the rule', async (_label, username) => {
      const socket = await openClient();
      const rejection = await joinAndExpectRejection(socket, { username, protocol: PROTOCOL_VERSION });

      expect(rejection).toEqual({
        reason: 'invalid-name',
        detail: 'A username can only use the letters A to Z and the digits 0 to 9, with no spaces.',
      });
    });

    it('accepts ASCII letters and digits, trimming the space around them', async () => {
      const socket = await openClient();
      const welcome = await joinAndExpectWelcome(socket, { username: '  Ada42  ', protocol: PROTOCOL_VERSION });

      expect(welcome.room.players.map((player) => player.username)).toContain('Ada42');
    });

    it('rejects a username that is not a string at all with invalid-name', async () => {
      const socket = await openClient();
      const rejection = await joinAndExpectRejection(socket, {
        username: 12345,
        protocol: PROTOCOL_VERSION,
      });

      expect(rejection.reason).toBe('invalid-name');
    });
  });

  describe('name collisions', () => {
    it('rejects User1, user1 and USER1 alike with name-taken while User1 is connected', async () => {
      const holder = await openClient();
      await joinAndExpectWelcome(holder, { username: 'User1', protocol: PROTOCOL_VERSION });

      for (const attempt of ['User1', 'user1', 'USER1']) {
        const socket = await openClient();
        const rejection = await joinAndExpectRejection(socket, {
          username: attempt,
          protocol: PROTOCOL_VERSION,
        });

        expect(rejection.reason).toBe('name-taken');
      }
    });

    it('frees the name once its holder disconnects, and the next session resumes that same player', async () => {
      const witness = await openClient();
      await joinAndExpectWelcome(witness, { username: 'Witness', protocol: PROTOCOL_VERSION });

      const first = await openClient();
      const firstWelcome = await joinAndExpectWelcome(first, {
        username: 'Freeable',
        protocol: PROTOCOL_VERSION,
      });

      // Waiting for the witness's own room:playerLeft is what proves the
      // server has already cleared its name index: ConnectionHandler.leave
      // removes the player from that index in the same synchronous call
      // that emits this broadcast, so seeing the broadcast means the
      // cleanup already happened.
      const left = new Promise<void>((resolve) => {
        witness.once('room:playerLeft', () => resolve());
      });
      first.close();
      await left;

      const second = await openClient();
      const secondWelcome = await joinAndExpectWelcome(second, {
        username: 'Freeable',
        protocol: PROTOCOL_VERSION,
      });

      // Welcomed rather than refused, which is the half of this the name
      // index answers: the disconnect released the name, so the second join
      // is not told the player is already playing.
      //
      // And the same id, which is the half the store answers. It is the
      // assertion this case used to make in reverse, and the reversal is the
      // change rather than a weakening of it: a player id was minted per
      // connection and is now read off the row the username claimed, so
      // typing that name again is the same person coming back rather than a
      // stranger who happens to be called the same thing.
      expect(secondWelcome.playerId).toBe(firstWelcome.playerId);
    });
  });

  describe('session takeover', () => {
    it('answers name-taken to a join for a live name, even one carrying the holder\'s player id, and leaves the session undisturbed', async () => {
      const original = await openClient();
      const originalWelcome = await joinAndExpectWelcome(original, {
        username: 'Holder',
        protocol: PROTOCOL_VERSION,
      });

      const bystander = await openClient();
      await joinAndExpectWelcome(bystander, {
        username: 'Bystander',
        protocol: PROTOCOL_VERSION,
      });

      // Recorded rather than asserted against a single expected count,
      // because the room already holds occupants from earlier tests in
      // this file: what matters is that a refused join adds nothing to it.
      const bystanderEvents: string[] = [];
      bystander.on('room:playerJoined', () => bystanderEvents.push('room:playerJoined'));
      bystander.on('room:playerLeft', () => bystanderEvents.push('room:playerLeft'));

      let originalDisconnected = false;
      original.once('disconnect', () => {
        originalDisconnected = true;
      });
      const originalOutputs: string[] = [];
      original.on('game:output', (payload: { content: string }) => originalOutputs.push(payload.content));

      // An extra field the contract no longer has: the id is public, and it
      // must buy nothing. The transport drops it, and the name is simply taken.
      const impostor = await openClient();
      const rejection = await joinAndExpectRejection(impostor, {
        username: 'Holder',
        protocol: PROTOCOL_VERSION,
        resumeId: originalWelcome.playerId,
      });
      expect(rejection.reason).toBe('name-taken');

      // The flush: once the bystander has seen the event this join must
      // produce, any event the refused join itself should have produced — and
      // did not — has already failed to arrive.
      const sawFlush = new Promise<void>((resolve) => {
        bystander.on('room:playerJoined', (payload: PlayerNotification) => {
          if (payload.player.username === 'RefusalFlush') {
            resolve();
          }
        });
      });
      const flusher = await openClient();
      await joinAndExpectWelcome(flusher, {
        username: 'RefusalFlush',
        protocol: PROTOCOL_VERSION,
      });
      await sawFlush;

      expect(bystanderEvents).toEqual(['room:playerJoined']);
      expect(original.connected).toBe(true);
      expect(originalDisconnected).toBe(false);

      // The same socket still reaches its player.
      const heard = new Promise<void>((resolve) => {
        original.on('game:output', () => resolve());
      });
      original.emit('player:command', { input: 'look' });
      await heard;
      expect(originalOutputs.length).toBeGreaterThan(0);
    });
  });

  describe('protocol handshake', () => {
    it('rejects a mismatched protocol with stale-client, carrying the expected version', async () => {
      const socket = await openClient();
      const rejection = await joinAndExpectRejection(socket, {
        username: 'StaleClientA',
        protocol: PROTOCOL_VERSION + 1,
      });

      expect(rejection).toEqual({ reason: 'stale-client', expected: PROTOCOL_VERSION });
    });

    it('rejects a join with no protocol field at all, carrying the expected version', async () => {
      const socket = await openClient();
      const rejection = await joinAndExpectRejection(socket, { username: 'StaleClientB' });

      expect(rejection).toEqual({ reason: 'stale-client', expected: PROTOCOL_VERSION });
    });
  });

  describe('GET /healthz', () => {
    it('answers 200 with status, uptime, players and rooms, and players reflects a real join', async () => {
      const before = await fetch(`http://localhost:${port}/healthz`);
      expect(before.status).toBe(200);
      const beforeBody = (await before.json()) as {
        status: string;
        uptime: number;
        players: number;
        rooms: number;
      };
      expect(beforeBody.status).toBe('ok');
      expect(typeof beforeBody.uptime).toBe('number');
      expect(beforeBody.rooms).toBeGreaterThan(0);

      const socket = await openClient();
      await joinAndExpectWelcome(socket, { username: 'HealthCheck', protocol: PROTOCOL_VERSION });

      const after = await fetch(`http://localhost:${port}/healthz`);
      const afterBody = (await after.json()) as { players: number; rooms: number };

      expect(afterBody.players).toBe(beforeBody.players + 1);
      expect(afterBody.rooms).toBe(beforeBody.rooms);
    });
  });

  describe('path traversal guard', () => {
    // A raw TCP write, deliberately not fetch: every HTTP client normalises
    // `..` out of a request target before the request ever reaches the
    // wire, so a fetch-based test would prove the client's own URL handling
    // rather than the server's containment check. This sends the literal
    // request line the guard has to defend against.
    function rawGet(requestTarget: string): Promise<{ status: number }> {
      return new Promise((resolve, reject) => {
        const socket = createConnection({ port, host: '127.0.0.1' }, () => {
          socket.write(
            `GET ${requestTarget} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`,
          );
        });

        let raw = '';
        socket.on('data', (chunk: Buffer) => {
          raw += chunk.toString('utf8');
        });
        socket.on('error', reject);
        socket.on('end', () => {
          socket.destroy();
          const statusLine = raw.split('\r\n')[0] ?? '';
          const match = /^HTTP\/1\.\d (\d{3})/.exec(statusLine);
          if (match === null) {
            reject(new Error(`No status line in response: ${JSON.stringify(statusLine)}`));
            return;
          }
          resolve({ status: Number(match[1]) });
        });
      });
    }

    it('answers 404 to a literal ../ path traversal request', async () => {
      const response = await rawGet('/../../etc/passwd');
      expect(response.status).toBe(404);
    });

    it('answers 404 to a percent-encoded path traversal request', async () => {
      const response = await rawGet('/%2e%2e/%2e%2e/etc/passwd');
      expect(response.status).toBe(404);
    });

    // The two above would pass without a guard at all: they escape towards
    // paths that do not exist, so readFile fails and the answer is 404
    // either way. This one climbs to a file that is certainly there — the
    // repository's own package.json, three levels above the default static
    // root of packages/client/dist — so a 200 here is the guard being
    // absent rather than the filesystem being lucky.
    it('answers 404 when the escaped path names a file that really exists', async () => {
      const response = await rawGet('/../../../package.json');
      expect(response.status).toBe(404);
    });

    it('answers 404 to the percent-encoded form of that same real file', async () => {
      const response = await rawGet('/%2e%2e/%2e%2e/%2e%2e/package.json');
      expect(response.status).toBe(404);
    });
  });
});
