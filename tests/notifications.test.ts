import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type {
  GameOutput,
  IEngineAPI,
  IRoomState,
  MoveResult,
  PlayerNotification,
  WelcomePayload,
} from '@mudloom/shared';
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
// imports of game/rooms/*.ts: the three rooms this file's moves run between or
// quotes a hook's own output from, named so the expected display names and
// prose are read out of the real world rather than duplicated as string
// literals that could drift.
import darkCaveDef from '../game/rooms/dark-cave.ts';
import tavernDef from '../game/rooms/tavern.ts';
import townSquareDef from '../game/rooms/town-square.ts';

// This suite assumes game/rooms/dark-cave.ts declares an onEnter hook — the
// same reasoning tests/navigation.test.ts gives for narrowing tavernDef's own
// optional fields: real today, and a fixture that stopped declaring one
// should fail this suite loudly rather than let it skip past in silence.
if (darkCaveDef.onEnter === undefined) {
  throw new Error('This suite assumes game/rooms/dark-cave.ts declares an onEnter hook.');
}
const darkCaveOnEnter = darkCaveDef.onEnter;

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

// A minimal IEngineAPI whose only live method is sendTo, used once below to
// invoke darkCaveDef.onEnter directly and capture the exact GameOutput it
// produces — the same reasoning tests/commands.test.ts's createFakeEngine
// gives for its own stand-in: reading a real hook's output instead of
// duplicating its prose as a string literal that could drift.
function captureHookOutput(
  hook: (playerId: string, engine: IEngineAPI) => void,
  playerId: string,
): GameOutput | undefined {
  let captured: GameOutput | undefined;
  const stub: IEngineAPI = {
    sendTo: (_playerId, output) => {
      captured = output;
    },
    broadcastToRoom: () => {},
    getPlayer: () => undefined,
    getPlayerRoomId: () => undefined,
    getRoom: () => undefined,
    broadcastChat: () => {},
    movePlayer: () => ({ status: 'no-player' }),
    getCommands: () => [],
  };

  hook(playerId, stub);
  return captured;
}

// Duplicated from tests/commands.test.ts's own createRecordingLogger rather
// than imported: each suite in this repository builds its own doubles, and
// this file's log-content case only ever needs the one level — a creator
// wants the room and the hook a failure came from, not a sentence about it.
interface LogCall {
  message: string;
  data: Record<string, unknown> | undefined;
}

interface RecordingLogger extends ILogger {
  readonly errorCalls: LogCall[];
}

function createRecordingLogger(): RecordingLogger {
  const errorCalls: LogCall[] = [];

  return {
    debug: () => {},
    info: () => {},
    warn: () => {},
    errorCalls,
    error: (message, data) => errorCalls.push({ message, data }),
  };
}

// The fixture world for the misbehaving-hook cases further down, written to a
// temporary directory outside the repository — the same reasoning
// tests/navigation.test.ts gives for its own 'broken-world' fixture. The
// shipped world's one hook behaves; these four rooms exist because a throwing
// hook and a rejecting one need a world of their own, and because onLeave and
// onEnter both have to report what they saw in order to prove the timing
// §8.1 describes.
const HUB_ROOM_SOURCE = `
export default {
  id: 'hub',
  name: 'Hub',
  start: true,
  exits: {
    toRecord: 'record-room',
    toThrow: 'throw-room',
    toReject: 'reject-room',
    toGhost: 'ghost-room',
  },
  onLeave(playerId, engine) {
    const hub = engine.getRoom('hub');
    const record = engine.getRoom('record-room');
    const inHub = hub !== undefined && hub.players.some((player) => player.id === playerId);
    const inRecord = record !== undefined && record.players.some((player) => player.id === playerId);
    engine.broadcastToRoom('hub', {
      type: 'info',
      content:
        'HOOK onLeave hub player=' + playerId +
        ' roomIdNow=' + engine.getPlayerRoomId(playerId) +
        ' inHub=' + inHub +
        ' inRecord=' + inRecord,
    });
  },
};
`;

const RECORD_ROOM_SOURCE = `
export default {
  id: 'record-room',
  name: 'Record Room',
  exits: {},
  onEnter(playerId, engine) {
    const hub = engine.getRoom('hub');
    const record = engine.getRoom('record-room');
    const inHub = hub !== undefined && hub.players.some((player) => player.id === playerId);
    const inRecord = record !== undefined && record.players.some((player) => player.id === playerId);
    engine.sendTo(playerId, {
      type: 'info',
      content:
        'HOOK onEnter record-room player=' + playerId +
        ' roomIdNow=' + engine.getPlayerRoomId(playerId) +
        ' inHub=' + inHub +
        ' inRecord=' + inRecord,
    });
  },
};
`;

const THROW_ROOM_SOURCE = `
export default {
  id: 'throw-room',
  name: 'Throw Room',
  exits: {},
  onEnter() {
    throw new Error('deliberate synchronous failure from throw-room onEnter');
  },
};
`;

const REJECT_ROOM_SOURCE = `
export default {
  id: 'reject-room',
  name: 'Reject Room',
  exits: {},
  async onEnter() {
    throw new Error('deliberate asynchronous rejection from reject-room onEnter');
  },
};
`;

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

  function nextOutput(socket: TestSocket): Promise<GameOutput> {
    return new Promise((resolve) => {
      socket.once('game:output', (output: GameOutput) => resolve(output));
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

  describe("the shipped world's dark-cave onEnter hook", () => {
    it('runs on arrival and delivers its own output to the player entering the room', async () => {
      const expected = captureHookOutput(darkCaveOnEnter, 'probe-player');
      if (expected === undefined) {
        throw new Error('Expected game/rooms/dark-cave.ts onEnter to call sendTo.');
      }

      const socket = await openClient();
      const welcome = await joinAndAwaitWelcome(socket, 'CaveWalkerA');

      const toForest = nextRoomUpdate(socket);
      engine.movePlayer(welcome.playerId, 'east');
      await toForest;

      const hookOutput = nextOutput(socket);
      engine.movePlayer(welcome.playerId, 'northeast');
      const output = await hookOutput;

      expect(output).toEqual(expected);
    });

    it("delivers the destination's announced name before the hook's own output", async () => {
      const socket = await openClient();
      const welcome = await joinAndAwaitWelcome(socket, 'CaveWalkerB');

      const toForest = nextRoomUpdate(socket);
      engine.movePlayer(welcome.playerId, 'east');
      await toForest;

      const outputs: GameOutput[] = [];
      socket.on('game:output', (output: GameOutput) => outputs.push(output));

      engine.movePlayer(welcome.playerId, 'northeast', { announce: true });
      await flush(socket, welcome.playerId);

      const real = outputs.filter((output) => output.content !== 'flush');
      expect(real).toHaveLength(2);
      expect(real[0]?.content).toBe(darkCaveDef.name);
      expect(real[1]?.content).not.toBe(darkCaveDef.name);
    });
  });
});

// A world of this suite's own, because the shipped world's one hook behaves —
// throwing and rejecting hooks, and hooks that report what they saw, need
// rooms written for the purpose. Built in a temporary directory outside the
// repository, the same reasoning tests/navigation.test.ts gives for its own
// 'broken-world' fixture, and torn down the same way.
describe('lifecycle hooks: containment and timing on a fixture world', () => {
  let hooksEngine: GameEngine;
  let hooksPort: number;
  let hooksDir: string;
  let hooksLogger: RecordingLogger;
  const hookClients: TestSocket[] = [];

  beforeAll(async () => {
    hooksDir = await mkdtemp(join(tmpdir(), 'mudloom-hooks-'));
    await mkdir(join(hooksDir, 'rooms'));
    // Empty rather than absent, the same reasoning tests/navigation.test.ts
    // gives for its own broken-world fixture: CommandLoader only fails on a
    // missing directory, and every move below goes through engine.movePlayer
    // directly, so no command is ever typed.
    await mkdir(join(hooksDir, 'commands'));
    await writeFile(join(hooksDir, 'rooms', 'hub.ts'), HUB_ROOM_SOURCE, 'utf8');
    await writeFile(join(hooksDir, 'rooms', 'record-room.ts'), RECORD_ROOM_SOURCE, 'utf8');
    await writeFile(join(hooksDir, 'rooms', 'throw-room.ts'), THROW_ROOM_SOURCE, 'utf8');
    await writeFile(join(hooksDir, 'rooms', 'reject-room.ts'), REJECT_ROOM_SOURCE, 'utf8');

    // Recording rather than silent, because one test below reads the entity,
    // the id and the hook name a failure was logged with — a creator has to be
    // sent to the property in the file they wrote, and that is the only way to
    // check they would be.
    hooksLogger = createRecordingLogger();
    hooksEngine = new GameEngine({
      name: 'Hooks Test World',
      port: 0,
      gamePath: hooksDir,
      logger: hooksLogger,
    });
    await hooksEngine.loadWorld();
    await hooksEngine.start();
    hooksPort = hooksEngine.getPort();
  });

  afterAll(async () => {
    for (const client of hookClients) {
      client.close();
    }
    await hooksEngine.stop();
    await rm(hooksDir, { recursive: true, force: true });
  });

  function openHookClient(): Promise<TestSocket> {
    return new Promise((resolve, reject) => {
      const socket: TestSocket = ioClient(`http://localhost:${hooksPort}`, {
        reconnection: false,
        transports: ['websocket'],
      });
      hookClients.push(socket);
      socket.once('connect', () => resolve(socket));
      socket.once('connect_error', (error: Error) => reject(error));
    });
  }

  // resumeId is a separate parameter rather than folded into one payload
  // object the caller assembles, because exactOptionalPropertyTypes rejects
  // an explicit `resumeId: undefined` — the plain join below has to omit the
  // key entirely rather than set it to nothing.
  function joinHook(
    socket: TestSocket,
    username: string,
    resumeId?: string,
  ): Promise<WelcomePayload> {
    return new Promise((resolve) => {
      socket.once('game:welcome', (payload: WelcomePayload) => resolve(payload));
      if (resumeId === undefined) {
        socket.emit('player:join', { username, protocol: PROTOCOL_VERSION });
      } else {
        socket.emit('player:join', { username, protocol: PROTOCOL_VERSION, resumeId });
      }
    });
  }

  function nextRoomUpdate(socket: TestSocket): Promise<IRoomState> {
    return new Promise((resolve) => {
      socket.once('room:update', (room: IRoomState) => resolve(room));
    });
  }

  // The same deterministic flush the suite above reuses from
  // tests/navigation.test.ts: a message sent straight to this player travels
  // the one connection they hold, arriving after anything already on its way
  // to them, so its arrival is what turns "nothing yet" into "nothing at
  // all" without a timer.
  function flush(socket: TestSocket, playerId: string): Promise<void> {
    return new Promise((resolve) => {
      socket.on('game:output', (output: GameOutput) => {
        if (output.content === 'flush') {
          resolve();
        }
      });
      hooksEngine.sendTo(playerId, { type: 'info', content: 'flush' });
    });
  }

  describe('onEnter throws synchronously', () => {
    it('does not crash the engine, and the move it fired inside still completes', async () => {
      const socket = await openHookClient();
      const welcome = await joinHook(socket, 'ThrowWalkerA');

      const updated = nextRoomUpdate(socket);
      let result: MoveResult | undefined;
      expect(() => {
        result = hooksEngine.movePlayer(welcome.playerId, 'toThrow');
      }).not.toThrow();
      const room = await updated;

      expect(result).toEqual({ status: 'moved', room });
      expect(room.id).toBe('throw-room');

      const destination = hooksEngine.getRoom('throw-room');
      const origin = hooksEngine.getRoom('hub');
      expect(destination?.players.some((player) => player.id === welcome.playerId)).toBe(true);
      expect(origin?.players.some((player) => player.id === welcome.playerId)).toBe(false);
    });

    it('logs the failure naming the room and the hook, not just that one failed', async () => {
      const socket = await openHookClient();
      const welcome = await joinHook(socket, 'ThrowWalkerB');

      const updated = nextRoomUpdate(socket);
      hooksEngine.movePlayer(welcome.playerId, 'toThrow');
      await updated;

      const failure = hooksLogger.errorCalls.find((call) => call.data?.player === welcome.playerId);
      expect(failure?.message).toBe('Hook failed');
      expect(failure?.data?.entity).toBe('Room');
      expect(failure?.data?.id).toBe('throw-room');
      expect(failure?.data?.hook).toBe('onEnter');
    });
  });

  describe('onEnter is async and rejects', () => {
    it('does not crash the engine — the rejection is actually awaited, not outrun', async () => {
      const socket = await openHookClient();
      const welcome = await joinHook(socket, 'RejectWalkerA');

      // Armed before the move: an unhandled rejection surfaces on a later
      // turn of the microtask queue, so a check made only afterwards could
      // pass while the process was already scheduled to crash — the same
      // reasoning tests/commands.test.ts gives for its own async containment
      // test.
      let unhandled: unknown;
      const onUnhandledRejection = (reason: unknown): void => {
        unhandled = reason;
      };
      process.once('unhandledRejection', onUnhandledRejection);

      const updated = nextRoomUpdate(socket);
      let result: MoveResult | undefined;
      expect(() => {
        result = hooksEngine.movePlayer(welcome.playerId, 'toReject');
      }).not.toThrow();
      const room = await updated;

      // runHook attaches .catch() synchronously, but the rejection it handles
      // is only delivered on a later turn of the microtask queue — this is
      // the turn the containment has to have run by, and the turn an
      // unhandled rejection would fire on if nothing had caught it.
      await new Promise((resolve) => setImmediate(resolve));

      process.off('unhandledRejection', onUnhandledRejection);

      expect(unhandled).toBeUndefined();
      expect(result).toEqual({ status: 'moved', room });
      const destination = hooksEngine.getRoom('reject-room');
      expect(destination?.players.some((player) => player.id === welcome.playerId)).toBe(true);
    });
  });

  describe('a move between two well-behaved rooms', () => {
    it('has onLeave see the origin and onEnter see the destination — never both, never neither', async () => {
      const socket = await openHookClient();
      const welcome = await joinHook(socket, 'RecordWalkerA');

      const leaveSeen = new Promise<GameOutput>((resolve) => {
        socket.on('game:output', function onOutput(output: GameOutput) {
          if (output.content.startsWith('HOOK onLeave hub')) {
            socket.off('game:output', onOutput);
            resolve(output);
          }
        });
      });
      const enterSeen = new Promise<GameOutput>((resolve) => {
        socket.on('game:output', function onOutput(output: GameOutput) {
          if (output.content.startsWith('HOOK onEnter record-room')) {
            socket.off('game:output', onOutput);
            resolve(output);
          }
        });
      });

      hooksEngine.movePlayer(welcome.playerId, 'toRecord');

      const [leaveOutput, enterOutput] = await Promise.all([leaveSeen, enterSeen]);

      expect(leaveOutput.content).toContain('roomIdNow=hub');
      expect(leaveOutput.content).toContain('inHub=true');
      expect(leaveOutput.content).toContain('inRecord=false');

      expect(enterOutput.content).toContain('roomIdNow=record-room');
      expect(enterOutput.content).toContain('inHub=false');
      expect(enterOutput.content).toContain('inRecord=true');
    });
  });

  describe('a move that fails', () => {
    it('fires neither hook when there is no such exit', async () => {
      const socket = await openHookClient();
      const welcome = await joinHook(socket, 'FailedMoveWalkerA');

      const outputs: GameOutput[] = [];
      socket.on('game:output', (output: GameOutput) => outputs.push(output));

      const result = hooksEngine.movePlayer(welcome.playerId, 'nonexistent-direction');
      await flush(socket, welcome.playerId);

      expect(result.status).toBe('no-exit');
      expect(outputs.some((output) => output.content.startsWith('HOOK'))).toBe(false);
    });

    it('fires neither hook when an exit names a room the world does not declare', async () => {
      const socket = await openHookClient();
      const welcome = await joinHook(socket, 'FailedMoveWalkerB');

      const outputs: GameOutput[] = [];
      socket.on('game:output', (output: GameOutput) => outputs.push(output));

      const result = hooksEngine.movePlayer(welcome.playerId, 'toGhost');
      await flush(socket, welcome.playerId);

      expect(result.status).toBe('broken-world');
      expect(outputs.some((output) => output.content.startsWith('HOOK'))).toBe(false);
    });
  });

  describe('a session takeover', () => {
    it('fires neither hook, because a reconnecting player never left', async () => {
      const original = await openHookClient();
      const originalWelcome = await joinHook(original, 'TakeoverWalkerA');

      // Moved into a room that declares onEnter before the takeover, so a
      // hook mistakenly re-run by the reconnect has something to leak: hub
      // declares no onEnter at all, and a takeover while still standing
      // there could never tell the two apart.
      const movedIn = nextRoomUpdate(original);
      hooksEngine.movePlayer(originalWelcome.playerId, 'toRecord');
      await movedIn;
      await flush(original, originalWelcome.playerId);

      const resumer = await openHookClient();
      const outputs: GameOutput[] = [];
      resumer.on('game:output', (output: GameOutput) => outputs.push(output));

      const resumeWelcome = await joinHook(resumer, 'TakeoverWalkerA', originalWelcome.playerId);
      await flush(resumer, resumeWelcome.playerId);

      expect(resumeWelcome.playerId).toBe(originalWelcome.playerId);
      expect(outputs.some((output) => output.content.startsWith('HOOK'))).toBe(false);
    });
  });

  describe('a disconnect', () => {
    it('runs onLeave while the departing player is still listed in the room', async () => {
      const witness = await openHookClient();
      await joinHook(witness, 'HubWitnessA');

      const leaver = await openHookClient();
      const leaverWelcome = await joinHook(leaver, 'HubLeaverA');

      const observed = new Promise<GameOutput>((resolve) => {
        witness.on('game:output', function onOutput(output: GameOutput) {
          if (output.content.includes(`player=${leaverWelcome.playerId}`)) {
            witness.off('game:output', onOutput);
            resolve(output);
          }
        });
      });

      leaver.close();
      const output = await observed;

      expect(output.content).toContain('HOOK onLeave hub');
      expect(output.content).toContain('inHub=true');
    });
  });
});
