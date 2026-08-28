import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { GameOutput, IRoomState, PlayerNotification, WelcomePayload } from '@mudloom/shared';
import { PROTOCOL_VERSION } from '@mudloom/shared';
import { io as ioClient } from 'socket.io-client';
import type { Socket } from 'socket.io-client';

// Not exported from @mudloom/server's public entry point on purpose, the same
// reasoning tests/navigation.test.ts and tests/multiplayer.test.ts give for
// their own imports: straight from source by relative .ts path, so this file
// never depends on packages/server having been built.
import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';

// Read-only, the same reasoning tests/navigation.test.ts gives for its own
// imports of game/rooms/*.ts: the two rooms this file's moves run between,
// named so the expected display names are read out of the real world rather
// than duplicated as string literals that could drift.
import tavernDef from '../game/rooms/tavern.ts';
import townSquareDef from '../game/rooms/town-square.ts';

// Injected so the suite never prints the engine's own output, the same
// reasoning tests/navigation.test.ts and tests/multiplayer.test.ts give.
const silentLogger: ILogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

// Anchored to the module, not the working directory, the same reasoning
// tests/navigation.test.ts gives for its own gamePath. Points at the
// repository's own game/, never a fixture copy: this suite has no world of
// its own to author, and the real one already has the town-square/tavern
// pair every scenario here moves a player between.
const gamePath = join(import.meta.dirname, '..', 'game');

type TestSocket = Socket;

describe('room lifecycle notifications', () => {
  let engine: GameEngine;
  let port: number;
  // Every socket opened by any test in this file, closed once at the very
  // end — the same reasoning tests/navigation.test.ts and
  // tests/multiplayer.test.ts give for their own lists: one engine per file
  // means the rooms persist across tests by design.
  const clients: TestSocket[] = [];

  beforeAll(async () => {
    engine = new GameEngine({
      name: 'Notifications Test World',
      port: 0,
      gamePath,
      logger: silentLogger,
    });
    await engine.loadWorld();
    await engine.start();
    port = engine.getPort();
  });

  afterAll(async () => {
    for (const client of clients) {
      client.close();
    }
    await engine.stop();
  });

  // Connects and resolves once socket.io has confirmed the connection, the
  // same reasoning and the same shape as the other two suites' own helper.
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

  // A join that is always expected to succeed: every test in this file is
  // about who is told what once players are already standing somewhere, not
  // about the join itself — tests/multiplayer.test.ts already owns that
  // surface, and its own join test already proves the no-origin case for a
  // fresh spawn.
  function joinAndAwaitWelcome(socket: TestSocket, username: string): Promise<WelcomePayload> {
    return new Promise((resolve) => {
      socket.once('game:welcome', (payload: WelcomePayload) => resolve(payload));
      socket.emit('player:join', { username, protocol: PROTOCOL_VERSION });
    });
  }

  function sendCommand(socket: TestSocket, input: string): void {
    socket.emit('player:command', { input });
  }

  function nextRoomUpdate(socket: TestSocket): Promise<IRoomState> {
    return new Promise((resolve) => {
      socket.once('room:update', (room: IRoomState) => resolve(room));
    });
  }

  // The flush this file reuses from tests/navigation.test.ts's "broadcast
  // groups follow the move" test: a message addressed to one player directly
  // travels the same connection as anything already headed their way on it,
  // so once it arrives, an event the move under test would have sent them has
  // either already arrived or never will. That is what turns "nothing
  // received so far" into "nothing received at all" without a timer.
  function flush(target: TestSocket, playerId: string): Promise<void> {
    return new Promise((resolve) => {
      // .on and not .once: a move's own announce narrative can reach this
      // same socket first (the mover's "Tavern" line, for instance), and a
      // .once here would consume that instead of the marker and never
      // resolve. Listening for every game:output until the marker itself
      // shows up is what tests/navigation.test.ts's own flush does, for the
      // same reason.
      target.on('game:output', (output: GameOutput) => {
        if (output.content === 'flush') {
          resolve();
        }
      });
      engine.sendTo(playerId, { type: 'info', content: 'flush' });
    });
  }

  // Puts three players in place for a move under test: the mover A and a
  // second occupant B together in town-square, and C already standing alone
  // in the tavern A is about to walk into. Every call uses a label to build
  // its own three usernames, so scenarios set up by different tests never
  // collide on a name in a world that persists across this file's tests.
  async function setUpTravelScenario(label: string): Promise<{
    a: TestSocket;
    aWelcome: WelcomePayload;
    b: TestSocket;
    bWelcome: WelcomePayload;
    c: TestSocket;
    cWelcome: WelcomePayload;
  }> {
    // C first and alone, so the room:playerJoined events its own arrival at
    // town-square and its own move to the tavern produce reach nobody this
    // scenario is watching yet.
    const c = await openClient();
    const cWelcome = await joinAndAwaitWelcome(c, `${label}C`);
    const cMoved = nextRoomUpdate(c);
    sendCommand(c, 'north');
    await cMoved;

    const b = await openClient();
    const bWelcome = await joinAndAwaitWelcome(b, `${label}B`);

    const a = await openClient();
    const aWelcome = await joinAndAwaitWelcome(a, `${label}A`);

    // A's own arrival is an ordinary spawn into a room B already occupies, so
    // it sends B the same room:playerJoined a fresh join always sends anyone
    // standing there — a fact tests/multiplayer.test.ts already covers, and
    // noise for every scenario here, which is about the move that follows,
    // not the setup that precedes it. Drained on both witnesses before
    // returning, so a test that attaches its own listener next counts only
    // what the move itself produces.
    await flush(b, bWelcome.playerId);
    await flush(c, cWelcome.playerId);

    return { a, aWelcome, b, bWelcome, c, cWelcome };
  }

  describe('a player walking from town-square to the tavern', () => {
    it("tells the room being left the destination's display name, not its id", async () => {
      const { a, b } = await setUpTravelScenario('Left');

      const playerLeft = new Promise<PlayerNotification>((resolve) => {
        b.once('room:playerLeft', resolve);
      });

      sendCommand(a, 'north');
      const notification = await playerLeft;

      expect(notification.destination).toBe(tavernDef.name);
      expect(notification.destination).not.toBe(tavernDef.id);
    });

    it("tells the room being entered the origin's display name, not its id", async () => {
      const { a, c } = await setUpTravelScenario('Joined');

      const playerJoined = new Promise<PlayerNotification>((resolve) => {
        c.once('room:playerJoined', resolve);
      });

      sendCommand(a, 'north');
      const notification = await playerJoined;

      expect(notification.origin).toBe(townSquareDef.name);
      expect(notification.origin).not.toBe(townSquareDef.id);
    });

    it('carries the full IPlayerPublic of the mover to both rooms, not just a username', async () => {
      const { a, aWelcome, b, c } = await setUpTravelScenario('FullPlayer');

      const playerLeft = new Promise<PlayerNotification>((resolve) => {
        b.once('room:playerLeft', resolve);
      });
      const playerJoined = new Promise<PlayerNotification>((resolve) => {
        c.once('room:playerJoined', resolve);
      });

      sendCommand(a, 'north');
      const [leftNotification, joinedNotification] = await Promise.all([
        playerLeft,
        playerJoined,
      ]);

      const expectedPlayer = { id: aWelcome.playerId, username: 'FullPlayerA' };
      expect(leftNotification.player).toEqual(expectedPlayer);
      expect(joinedNotification.player).toEqual(expectedPlayer);
    });

    it('sends the mover neither playerLeft nor playerJoined about their own move, only room:update', async () => {
      const { a, aWelcome } = await setUpTravelScenario('Mover');

      const leftOnMover: PlayerNotification[] = [];
      const joinedOnMover: PlayerNotification[] = [];
      a.on('room:playerLeft', (payload: PlayerNotification) => leftOnMover.push(payload));
      a.on('room:playerJoined', (payload: PlayerNotification) => joinedOnMover.push(payload));

      const updated = nextRoomUpdate(a);
      sendCommand(a, 'north');
      const room = await updated;

      // The move's own room:update already arrived on this socket, and
      // socket.to() structurally never sends a room's own broadcasts back to
      // the sender — but the flush is what makes the negative below a fact
      // about the whole exchange rather than a race won by asserting first.
      await flush(a, aWelcome.playerId);

      expect(room.id).toBe(tavernDef.id);
      expect(leftOnMover).toHaveLength(0);
      expect(joinedOnMover).toHaveLength(0);
    });

    it('tells the room being left nothing about who is arriving elsewhere', async () => {
      const { a, b, bWelcome } = await setUpTravelScenario('NoJoinForLeft');

      const joinedOnB: PlayerNotification[] = [];
      b.on('room:playerJoined', (payload: PlayerNotification) => joinedOnB.push(payload));

      const playerLeft = new Promise<void>((resolve) => {
        b.once('room:playerLeft', () => resolve());
      });
      sendCommand(a, 'north');
      await playerLeft;

      await flush(b, bWelcome.playerId);

      expect(joinedOnB).toHaveLength(0);
    });

    it('tells the room being entered nothing about who just left the other one', async () => {
      const { a, c, cWelcome } = await setUpTravelScenario('NoLeftForJoin');

      const leftOnC: PlayerNotification[] = [];
      c.on('room:playerLeft', (payload: PlayerNotification) => leftOnC.push(payload));

      const playerJoined = new Promise<void>((resolve) => {
        c.once('room:playerJoined', () => resolve());
      });
      sendCommand(a, 'north');
      await playerJoined;

      await flush(c, cWelcome.playerId);

      expect(leftOnC).toHaveLength(0);
    });
  });
});
