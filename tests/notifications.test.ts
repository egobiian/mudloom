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
// Every engine in this file gets its own in-memory database: isolation with
// nothing on disk, no shared state between test files and no cleanup step, the
// same way port: 0 gets an isolated port. Nothing here ever reaches the
// project's own data/.
import { makeSqliteStores } from '../storage/src/index.ts';

// The transport both engines in this file open sockets through. Imported by
// its real .ts extension, the same reasoning as every relative import above:
// this file runs as authored, and tests/tsconfig.json allows the extension.
import { SocketIOTransport } from '../transports/socketio/index.ts';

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
    interactWith: () => ({ status: 'no-player' }),
    getInventory: () => undefined,
    takeItem: () => ({ status: 'no-player' }),
    dropItem: () => ({ status: 'no-player' }),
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

// How often a wait below re-reads the condition it is waiting on. Small
// against the short pulse rate the fixture engine further down is configured
// with, so a condition that becomes true on one particular pulse is noticed
// within a couple of milliseconds of it rather than however long a coarser
// poll would sit on top of it.
const POLL_INTERVAL_MS = 2;

// The point past which waitUntil below decides a condition will never come
// true rather than that it merely hasn't yet — comfortably under Vitest's own
// per-test timeout, so a broken deferral fails with this file's own message
// naming what it was waiting for, instead of a generic "test timed out"
// nobody can act on. Nowhere near long enough to make a passing run feel
// slow: every wait below resolves the instant its condition is true, which on
// this fixture's short pulse rate is a handful of pulses at most.
const WAIT_TIMEOUT_MS = 3_000;

// Waits on state the engine itself reports rather than on a duration guessed
// in advance: a move a hook orders now unfolds one pulse at a time, and
// nothing in this file may assume how long that takes in wall-clock terms
// beyond the short rate the fixture engine below is configured to beat at.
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
    toTrap: 'trap-room',
    toChainA: 'chain-a',
    toBounceA: 'bounce-a',
    toProbe: 'probe-room',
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
  exits: {
    toHub: 'hub',
  },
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

// The remaining rooms below exist for the guard on consecutive world-ordered
// moves alone: a hook that moves the player is a supported feature (a
// trapdoor, a current), and these are that feature exercised several ways —
// one hop, a chain of hops, two rooms that never stop handing the player
// back, and a hook that reports exactly what its own movePlayer call handed
// back before anything has actually happened — so the guard has something to
// bound without a single test standing in for every shape it has to tell
// apart from an infinite bounce.

// One hop: onEnter moves the player again itself, straight through to
// trap-end, which declares no hook of its own and is where the chain ends.
const TRAP_ROOM_SOURCE = `
export default {
  id: 'trap-room',
  name: 'Trap Room',
  exits: {
    toTrapEnd: 'trap-end',
  },
  onEnter(playerId, engine) {
    engine.movePlayer(playerId, 'toTrapEnd');
  },
};
`;

const TRAP_END_ROOM_SOURCE = `
export default {
  id: 'trap-end',
  name: 'Trap End',
  exits: {},
};
`;

// A chain of three: each of the first two hands the player straight to the
// next, and the third declares no hook, which is what makes it the end of the
// line rather than another link.
const CHAIN_A_ROOM_SOURCE = `
export default {
  id: 'chain-a',
  name: 'Chain A',
  exits: {
    toChainB: 'chain-b',
  },
  onEnter(playerId, engine) {
    engine.movePlayer(playerId, 'toChainB');
  },
};
`;

const CHAIN_B_ROOM_SOURCE = `
export default {
  id: 'chain-b',
  name: 'Chain B',
  exits: {
    toChainC: 'chain-c',
  },
  onEnter(playerId, engine) {
    engine.movePlayer(playerId, 'toChainC');
  },
};
`;

const CHAIN_C_ROOM_SOURCE = `
export default {
  id: 'chain-c',
  name: 'Chain C',
  exits: {},
};
`;

// Two rooms that hand the player straight back to each other — the case the
// guard on consecutive world-ordered moves exists for. Each also keeps a
// toHub exit of its own, untouched by either onEnter, so a test can walk the
// same player out again once the bounce has run its course, whichever of the
// two they were left standing in.
const BOUNCE_A_ROOM_SOURCE = `
export default {
  id: 'bounce-a',
  name: 'Bounce A',
  exits: {
    toBounceB: 'bounce-b',
    toHub: 'hub',
  },
  onEnter(playerId, engine) {
    engine.movePlayer(playerId, 'toBounceB');
  },
};
`;

const BOUNCE_B_ROOM_SOURCE = `
export default {
  id: 'bounce-b',
  name: 'Bounce B',
  exits: {
    toBounceA: 'bounce-a',
    toHub: 'hub',
  },
  onEnter(playerId, engine) {
    engine.movePlayer(playerId, 'toBounceA');
  },
};
`;

// A single hop whose hook reports exactly what its own movePlayer call
// handed back, and where the player was standing at that exact instant. It
// is the only way to look inside the moment between a hook asking for a move
// and the pulse that carries it out, since nothing else on this stack is
// watching. toHub rather than a dead-end room of its own, so the deferred
// hop this fires still lands the player somewhere every other fixture room
// already knows how to leave from.
const PROBE_ROOM_SOURCE = `
export default {
  id: 'probe-room',
  name: 'Probe Room',
  exits: {
    toHub: 'hub',
  },
  onEnter(playerId, engine) {
    const result = engine.movePlayer(playerId, 'toHub');
    const roomIdNow = engine.getPlayerRoomId(playerId);
    engine.sendTo(playerId, {
      type: 'info',
      content: 'PROBE status=' + result.status + ' roomIdNow=' + roomIdNow,
    });
  },
};
`;

type TestSocket = Socket;

// getPort() answers `number | undefined`, since the one way to be absent is
// that nothing is listening. Both engines in this file connect a client
// right after start(), and have nothing to do with that case but fail loudly
// at it: thrown here rather than asserted with a non-null assertion, so a
// transport that never bound a port fails at the line that proves it instead
// of three assertions later with a confusing message about a connection that
// never opened.
function requireBoundPort(transport: SocketIOTransport): number {
  const boundPort = transport.getPort();
  if (boundPort === undefined) {
    throw new Error('Transport has no bound port; did start() run?');
  }
  return boundPort;
}

describe('room lifecycle notifications', () => {
  let engine: GameEngine;
  let port: number;
  // Every socket opened by any test in this file, closed once at the very
  // end — the same reasoning tests/navigation.test.ts and
  // tests/multiplayer.test.ts give for their own lists: one engine per file
  // means the rooms persist across tests by design.
  const clients: TestSocket[] = [];

  beforeAll(async () => {
    const transport = new SocketIOTransport({ port: 0 });
    engine = new GameEngine({
      name: 'Notifications Test World',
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
    await writeFile(join(hooksDir, 'rooms', 'trap-room.ts'), TRAP_ROOM_SOURCE, 'utf8');
    await writeFile(join(hooksDir, 'rooms', 'trap-end.ts'), TRAP_END_ROOM_SOURCE, 'utf8');
    await writeFile(join(hooksDir, 'rooms', 'chain-a.ts'), CHAIN_A_ROOM_SOURCE, 'utf8');
    await writeFile(join(hooksDir, 'rooms', 'chain-b.ts'), CHAIN_B_ROOM_SOURCE, 'utf8');
    await writeFile(join(hooksDir, 'rooms', 'chain-c.ts'), CHAIN_C_ROOM_SOURCE, 'utf8');
    await writeFile(join(hooksDir, 'rooms', 'bounce-a.ts'), BOUNCE_A_ROOM_SOURCE, 'utf8');
    await writeFile(join(hooksDir, 'rooms', 'bounce-b.ts'), BOUNCE_B_ROOM_SOURCE, 'utf8');
    await writeFile(join(hooksDir, 'rooms', 'probe-room.ts'), PROBE_ROOM_SOURCE, 'utf8');

    // Recording rather than silent, because one test below reads the entity,
    // the id and the hook name a failure was logged with — a creator has to be
    // sent to the property in the file they wrote, and that is the only way to
    // check they would be.
    hooksLogger = createRecordingLogger();
    const hooksTransport = new SocketIOTransport({ port: 0 });
    hooksEngine = new GameEngine({
      name: 'Hooks Test World',
      gamePath: hooksDir,
      logger: hooksLogger,
      stores: makeSqliteStores({ dbPath: ':memory:', logger: silentLogger }),
      transports: [hooksTransport],
      // Short rather than the engine's own default: the guard on consecutive
      // world-ordered moves further down unfolds one hop per pulse, and this
      // is what keeps a chain of forty from making the suite itself slow —
      // waitUntil above still waits on the state those pulses produce rather
      // than on this number directly.
      pulseMs: 5,
    });
    await hooksEngine.loadWorld();
    await hooksEngine.start();
    hooksPort = requireBoundPort(hooksTransport);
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

  // A hook that moves the player is a supported feature — trap-room and
  // chain-a/b/c below are exactly that, used on purpose. A move a hook asks
  // for is carried out on the next pulse rather than nested inside the one
  // still running, so nothing here can ever grow a call stack the way it
  // once did; what survives the deferral is bounce-a and bounce-b handing a
  // player back and forth forever, one hop per pulse. GameEngine guards
  // against exactly that, by counting how many moves in a row the world has
  // ordered for a player who has not moved themselves, reset the instant
  // they do. Every case below keeps the line the old stack-depth guard once
  // kept — a chain that ends is left alone, and only the one that never
  // would is refused — and adds the two questions that only exist now that
  // the move itself waits a beat: what a hook's own movePlayer call answers
  // before that beat has passed, and whether the caller who made the
  // original call is ever handed a result that has since gone stale.
  describe('a bound on consecutive moves the world orders for a player who has not moved themselves', () => {
    // 'Hook failed' logs the raw id (entity-hooks.ts's runHook); the guard
    // below logs the connected player's username instead. A helper that
    // reads either is what lets "nothing is logged" mean it under both
    // conventions rather than one, without this file caring which a given
    // failure happens to use.
    function errorsForPlayer(playerId: string, username: string): LogCall[] {
      return hooksLogger.errorCalls.filter(
        (call) => call.data?.player === playerId || call.data?.player === username,
      );
    }

    const STUCK_CHAIN_MESSAGE = 'Stopped a chain of moves the world kept ordering for one player';

    function depthLimitFailures(playerId: string, username: string): LogCall[] {
      return errorsForPlayer(playerId, username).filter(
        (call) => call.message === STUCK_CHAIN_MESSAGE,
      );
    }

    // Every room:update a socket receives from the moment this is called,
    // with a stop() so a test that runs a second chain on the same socket can
    // close out the first tally before starting another rather than reading a
    // running total.
    function collectRoomUpdates(socket: TestSocket): {
      rooms: IRoomState[];
      stop: () => void;
    } {
      const rooms: IRoomState[] = [];
      const onUpdate = (room: IRoomState): void => {
        rooms.push(room);
      };
      socket.on('room:update', onUpdate);
      return { rooms, stop: () => socket.off('room:update', onUpdate) };
    }

    // data is Record<string, unknown> | undefined, so a field read off it is
    // unknown — this is what turns 'limit' back into a number a matcher can
    // compare, without a cast standing in for the check.
    function asNumber(value: unknown): number {
      if (typeof value !== 'number') {
        throw new Error(`Expected a number, got ${typeof value}`);
      }
      return value;
    }

    // hub's own toBounceA exit. Only the first hop happens on this call —
    // that hop is the player's own move, so it also clears whatever the
    // guard was counting against them before it starts — and every hop after
    // it is a pulse away, so the rest of the chain runs to exhaustion over
    // many pulses rather than inside this one call the way it would have
    // when a hook's move nested inside the move already running.
    function bounceFromHub(playerId: string): MoveResult {
      return hooksEngine.movePlayer(playerId, 'toBounceA');
    }

    it("a hook's own movePlayer answers 'scheduled', and the player has not moved yet at the instant it returns", async () => {
      const username = 'ProbeWalkerA';
      const socket = await openHookClient();
      const welcome = await joinHook(socket, username);

      const probeOutput = new Promise<GameOutput>((resolve) => {
        socket.on('game:output', function onOutput(output: GameOutput) {
          if (output.content.startsWith('PROBE')) {
            socket.off('game:output', onOutput);
            resolve(output);
          }
        });
      });

      hooksEngine.movePlayer(welcome.playerId, 'toProbe');
      const output = await probeOutput;

      // probe-room's own onEnter read both of these itself, inside the same
      // synchronous call that asked for the move: the status its own
      // movePlayer call was handed back, and where the engine says the
      // player is standing right then. 'scheduled' and 'probe-room' is the
      // only pair that says the deferral actually deferred rather than
      // moving the player before answering.
      expect(output.content).toContain('status=scheduled');
      expect(output.content).toContain('roomIdNow=probe-room');
    });

    it('a move into a room whose onEnter moves the player on returns a room that still matches where the player is, read right then', async () => {
      const username = 'FreshResultWalkerA';
      const socket = await openHookClient();
      const welcome = await joinHook(socket, username);

      const result = hooksEngine.movePlayer(welcome.playerId, 'toTrap');

      if (result.status !== 'moved') {
        throw new Error(`Expected the move into trap-room to succeed, got '${result.status}'.`);
      }

      // This is the defect the deferral exists to fix, asserted at the one
      // moment it used to fail: trap-room's onEnter already ran inside this
      // very call and asked to move the player again, and under the old
      // nested-move behaviour that second hop would have already happened by
      // the time this line runs — leaving a result naming trap-room while
      // the player had moved on to trap-end. Deferred to the next pulse
      // instead, the two still agree.
      expect(result.room.id).toBe('trap-room');
      expect(hooksEngine.getPlayerRoomId(welcome.playerId)).toBe(result.room.id);
    });

    it('a hook that moves the player once still delivers them there, a pulse later', async () => {
      const username = 'TrapWalkerA';
      const socket = await openHookClient();
      const welcome = await joinHook(socket, username);

      const { rooms, stop } = collectRoomUpdates(socket);
      const result = hooksEngine.movePlayer(welcome.playerId, 'toTrap');

      expect(result.status).toBe('moved');

      await waitUntil(
        () => hooksEngine.getPlayerRoomId(welcome.playerId) === 'trap-end',
        `${username} reaching trap-end`,
      );
      await flush(socket, welcome.playerId);
      stop();

      // What actually left the server: trap-room's own hop first, then the
      // one its onEnter fired a pulse later, in the order they happened.
      expect(rooms.map((room) => room.id)).toEqual(['trap-room', 'trap-end']);
      expect(errorsForPlayer(welcome.playerId, username)).toHaveLength(0);
    });

    it('a chain of three rooms still carries the player straight through to the end, one hop per pulse', async () => {
      const username = 'ChainWalkerA';
      const socket = await openHookClient();
      const welcome = await joinHook(socket, username);

      const { rooms, stop } = collectRoomUpdates(socket);
      hooksEngine.movePlayer(welcome.playerId, 'toChainA');

      await waitUntil(
        () => hooksEngine.getPlayerRoomId(welcome.playerId) === 'chain-c',
        `${username} reaching chain-c`,
      );
      await flush(socket, welcome.playerId);
      stop();

      expect(rooms.map((room) => room.id)).toEqual(['chain-a', 'chain-b', 'chain-c']);
      expect(errorsForPlayer(welcome.playerId, username)).toHaveLength(0);
    });

    it('after a hook throws, a later move runs immediately again rather than being treated as still inside one', async () => {
      const username = 'UnwindThrowWalkerA';
      const socket = await openHookClient();
      const welcome = await joinHook(socket, username);

      const intoThrowRoom = nextRoomUpdate(socket);
      hooksEngine.movePlayer(welcome.playerId, 'toThrow');
      await intoThrowRoom;

      expect(hooksEngine.getPlayerRoomId(welcome.playerId)).toBe('throw-room');

      const backToHub = nextRoomUpdate(socket);
      const result = hooksEngine.movePlayer(welcome.playerId, 'toHub');
      const room = await backToHub;

      // 'moved', arriving on this same call, and not 'scheduled': a hook
      // that threw still has to leave isHookRunning() reporting false once it
      // is done, or every ordinary move made afterwards would read as though
      // it were still running inside one and wait a pulse it never needed to.
      expect(result).toEqual({ status: 'moved', room });
      expect(room.id).toBe('hub');
      expect(depthLimitFailures(welcome.playerId, username)).toHaveLength(0);
    });

    it('a bounce between two rooms is refused after a bounded number of moves, instead of continuing forever', async () => {
      const username = 'BounceWalkerA';
      const socket = await openHookClient();
      const welcome = await joinHook(socket, username);

      const { rooms, stop } = collectRoomUpdates(socket);

      let caught: unknown;
      try {
        bounceFromHub(welcome.playerId);
      } catch (error) {
        caught = error;
      }

      await waitUntil(
        () => depthLimitFailures(welcome.playerId, username).length > 0,
        `${username}'s bounce being refused`,
      );
      await flush(socket, welcome.playerId);
      stop();

      expect(caught).toBeUndefined();

      const failure = depthLimitFailures(welcome.playerId, username)[0];
      const limit = asNumber(failure?.data?.limit);

      // One more than the limit the engine itself logged, rather than the
      // limit alone or a literal: the first of these room:update events is
      // the player's own step into bounce-a, which the guard never counts,
      // and only the limit's worth the world orders after it do. Tied to
      // what the engine logged, this stays true if that constant ever
      // legitimately moves — and still catches the defect this guards
      // against: an engine with no guard at all hands the player back and
      // forth between these two rooms forever.
      expect(rooms).toHaveLength(limit + 1);
      expect(limit).toBeGreaterThan(0);
      expect(limit).toBeLessThan(100);
    });

    it('the refusal is logged with the player, both rooms, the direction and the limit', async () => {
      const username = 'BounceWalkerB';
      const socket = await openHookClient();
      const welcome = await joinHook(socket, username);

      bounceFromHub(welcome.playerId);
      await waitUntil(
        () => depthLimitFailures(welcome.playerId, username).length > 0,
        `${username}'s bounce being refused`,
      );

      const failures = depthLimitFailures(welcome.playerId, username);
      // Exactly one line for the whole chain, not one per bounce the way an
      // unguarded engine would log nothing at all about until a creator
      // noticed the two rooms never stopped trading the player.
      expect(failures).toHaveLength(1);

      const failure = failures[0];
      expect(failure?.data?.player).toBe(username);
      // Whichever of the two rooms the player was standing in when the last
      // hop was refused, and the room on the other side of the exit that was
      // refused — the fixture bounces between exactly these two, so either
      // order is a correct answer, and a creator reading this line has both
      // files without having to open the room they were not standing in.
      expect(['bounce-a', 'bounce-b']).toContain(failure?.data?.room);
      expect(['bounce-a', 'bounce-b']).toContain(failure?.data?.target);
      expect(failure?.data?.target).not.toBe(failure?.data?.room);
      expect(['toBounceA', 'toBounceB']).toContain(failure?.data?.direction);
      expect(asNumber(failure?.data?.limit)).toBeGreaterThan(0);
    });

    it("the count resets when the player moves themselves, so an earlier bounce does not spend a later trapdoor's allowance", async () => {
      const username = 'ResetWalkerA';
      const socket = await openHookClient();
      const welcome = await joinHook(socket, username);

      bounceFromHub(welcome.playerId);
      await waitUntil(
        () => depthLimitFailures(welcome.playerId, username).length > 0,
        `${username}'s bounce being refused`,
      );

      const strandedIn = hooksEngine.getPlayerRoomId(welcome.playerId);
      expect(['bounce-a', 'bounce-b']).toContain(strandedIn);

      // The player moving themselves out — an ordinary call from outside any
      // hook, exactly like the one that stranded them here — which is what
      // the guard reads as "their own step" and clears the count kept
      // against them.
      const backToHub = hooksEngine.movePlayer(welcome.playerId, 'toHub');
      expect(backToHub.status).toBe('moved');
      if (backToHub.status === 'moved') {
        expect(backToHub.room.id).toBe('hub');
      }

      const trapped = hooksEngine.movePlayer(welcome.playerId, 'toTrap');
      expect(trapped.status).toBe('moved');

      await waitUntil(
        () => hooksEngine.getPlayerRoomId(welcome.playerId) === 'trap-end',
        `${username} reaching trap-end`,
      );

      // Still exactly the one failure the bounce produced. If the count had
      // not been cleared by the self-move back to hub, the trapdoor's single
      // deferred hop would have been the guard's next move past the limit,
      // refused and logged a second time instead of completing.
      expect(depthLimitFailures(welcome.playerId, username)).toHaveLength(1);
    });

    it("two players do not share the same count: one player's bounce leaves the other's ordinary move untouched and unlogged", async () => {
      const bouncerName = 'BudgetBouncerA';
      const ordinaryName = 'BudgetOrdinaryA';

      const bouncerSocket = await openHookClient();
      const bouncerWelcome = await joinHook(bouncerSocket, bouncerName);

      const ordinarySocket = await openHookClient();
      const ordinaryWelcome = await joinHook(ordinarySocket, ordinaryName);

      bounceFromHub(bouncerWelcome.playerId);
      await waitUntil(
        () => depthLimitFailures(bouncerWelcome.playerId, bouncerName).length > 0,
        `${bouncerName}'s bounce being refused`,
      );

      // Proof the two players actually competed for something: the bouncer
      // really did trip the guard, so the ordinary move below is a test of
      // isolation and not of two players who each moved once uneventfully.
      expect(depthLimitFailures(bouncerWelcome.playerId, bouncerName)).toHaveLength(1);

      const updated = nextRoomUpdate(ordinarySocket);
      const result = hooksEngine.movePlayer(ordinaryWelcome.playerId, 'toRecord');
      const room = await updated;

      expect(result).toEqual({ status: 'moved', room });
      expect(room.id).toBe('record-room');
      expect(errorsForPlayer(ordinaryWelcome.playerId, ordinaryName)).toHaveLength(0);
    });
  });
});
