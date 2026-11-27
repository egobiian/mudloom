import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { GameOutput, WelcomePayload } from '@mudloom/shared';
import { PROTOCOL_VERSION } from '@mudloom/shared';
import { io as ioClient } from 'socket.io-client';
import type { Socket } from 'socket.io-client';

// Not exported from @mudloom/server's public entry point on purpose, the same
// reasoning every other suite in this repository gives for its own imports:
// straight from source by relative .ts path, so this file never depends on
// packages/server having been built.
import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type { ITransport } from '../packages/server/src/net/transport.ts';
import type { IPlayerStore } from '../packages/server/src/persistence/stores.ts';
import { WorldManager } from '../packages/server/src/world/WorldManager.ts';
// The stores every engine below is handed. Nothing here ever reaches the
// project's own data/.
import { makeSqliteStores } from '../packages/storage-sqlite/src/index.ts';
// The transport the one describe block below that opens a socket needs.
// Imported by its real .ts extension, the same reasoning as every relative
// import above: this file runs as authored, and tests/tsconfig.json allows
// the extension.
import { MemoryTransport } from '../packages/transport-memory/src/index.ts';
import { SocketIOTransport } from '../packages/transport-socketio/src/index.ts';

// This file owns the engine's heartbeat: pulseMs, the loop start() runs and
// stop() tears down, getPulseCount(), and what a room's onPulse hook is and
// is not handed. What a move does, and who a room tells about it, are
// tests/navigation.test.ts's and tests/notifications.test.ts's own subjects —
// this file's fixture rooms never declare an exit that leads anywhere, on
// purpose, so a move is never once the thing under test here.

// The intervals the engine holds right now, as GameEngine itself created and
// cleared them. GameEngine imports setInterval and clearInterval by name from
// node:timers, and Vitest's own machinery uses the globals, so wrapping just
// those two named exports sees every timer the engine registers and none of
// the runner's. The wrappers delegate to the real functions: the pulse still
// beats on real time, and every other test in this file runs exactly as it
// would without the mock.
const engineIntervals = vi.hoisted(() => {
  const live = new Set<unknown>();
  return {
    live,
    track(handle: unknown): void {
      live.add(handle);
    },
    untrack(handle: unknown): void {
      live.delete(handle);
    },
  };
});

vi.mock('node:timers', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:timers')>();
  return {
    ...original,
    setInterval: ((...args: Parameters<typeof original.setInterval>) => {
      const handle = original.setInterval(...args);
      engineIntervals.track(handle);
      return handle;
    }) as typeof original.setInterval,
    // clearInterval(undefined) stays harmless: stop() on an engine that never
    // started reaches it, and Set.delete of an unknown value does nothing.
    clearInterval: ((handle: Parameters<typeof original.clearInterval>[0]) => {
      engineIntervals.untrack(handle);
      original.clearInterval(handle);
    }) as typeof original.clearInterval,
  };
});

const silentLogger: ILogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

// Duplicated rather than imported, the same reasoning tests/notifications.test.ts
// gives for its own copy: each suite in this repository builds its own
// doubles, and this file's log-content cases only ever need the one level.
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

type TestSocket = Socket;

// Connects and resolves once socket.io has confirmed the connection, the same
// reasoning and the same shape as tests/navigation.test.ts's own helper.
function openClientOn(port: number, clients: TestSocket[]): Promise<TestSocket> {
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

function joinAndAwaitWelcome(socket: TestSocket, username: string): Promise<WelcomePayload> {
  return new Promise((resolve) => {
    socket.once('game:welcome', (payload: WelcomePayload) => resolve(payload));
    socket.emit('player:join', { username, protocol: PROTOCOL_VERSION });
  });
}

// How often a wait below re-reads the condition it is waiting on, and the
// point past which it decides a condition will never come true rather than
// that it merely hasn't yet — the same two numbers and the same reasoning
// tests/notifications.test.ts gives for its own waitUntil: small against the
// short pulse rates this file configures its fixture engines with, and
// comfortably under Vitest's own per-test timeout.
const POLL_INTERVAL_MS = 2;
const WAIT_TIMEOUT_MS = 3_000;

// Waits on state an engine or a recording logger itself reports, never on a
// duration guessed in advance. Resolves the instant predicate() is true;
// rejects, naming what it was waiting for, if it never is within
// WAIT_TIMEOUT_MS.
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

// The same wait, specialised to the one condition most of this file is
// really waiting on, and returning how long it took: a claim about a rate is
// only checkable against the real time an observable count took to arrive,
// never against a duration this file chose in advance.
function waitForPulseCount(engine: GameEngine, target: number, description: string): Promise<number> {
  const startedAt = Date.now();
  return waitUntil(() => engine.getPulseCount() >= target, description).then(() => Date.now() - startedAt);
}

// How many intervals GameEngine has registered and not yet cleared: the one
// in-process signal a timer stop() failed to clear would actually leave
// behind. clearInterval removes its handle from the set the instant it runs,
// synchronously, with nothing to await, so a before/after reading of this
// figure is a structural proof that nothing the engine registered remains able
// to call the pulse body again, rather than a guess bought by sleeping and
// hoping nothing happened meanwhile. It counts only what the engine itself
// registered, on purpose: process.getActiveResourcesInfo() lists every live
// Timeout in the process, Vitest's own among them, and those come and go
// between two readings, which made a before/after comparison of that list
// fail with the engine behaving correctly.
function countEngineIntervals(): number {
  return engineIntervals.live.size;
}

// The ceiling a Node timer's delay holds — a signed 32-bit integer of
// milliseconds — restated here rather than imported: GameEngine.ts's own
// MAX_PULSE_MS is not exported, on purpose, since nothing outside that module
// needs the exact figure to use the engine. This suite needs it once, to
// prove the one number the engine actually enforces is this one and not some
// other, so it is written out with the same reasoning GameEngine.ts gives for
// picking it in the first place.
const NODE_TIMER_MS_CEILING = 2_147_483_647;

// A minimal, single-room world with no onPulse anywhere in it — what every
// test about the loop's own mechanics needs and nothing about a room's own
// hook should. A fresh temporary directory each call, since several describe
// blocks below each want their own copy to remove independently rather than
// sharing one whose lifetime would have to span all of them.
const MINIMAL_START_ROOM_SOURCE = `
export default {
  id: 'start-room',
  name: 'Start Room',
  start: true,
  exits: {},
};
`;

async function makeMinimalWorldDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'mudloom-pulse-'));
  await mkdir(join(dir, 'rooms'));
  // Empty rather than absent, the same reasoning tests/navigation.test.ts
  // gives for its own broken-world fixture: CommandLoader only fails on a
  // missing directory, and nothing in this file ever types a command.
  await mkdir(join(dir, 'commands'));
  await writeFile(join(dir, 'rooms', 'start-room.ts'), MINIMAL_START_ROOM_SOURCE, 'utf8');
  return dir;
}

// Builds an engine the same way almost every test below wants one: this
// file's own silent-by-default logger, no transport at all unless a caller
// hands one over, and pulseMs only when a test actually wants one other than
// the built-in default. Every describe block below but "a room's onPulse
// hook" drives the engine directly — movePlayer, getPulseCount — and never
// opens a socket, so an empty transports list is what makes that honest
// rather than a transport nothing ever connects to. A conditional spread
// would read the same but violate exactOptionalPropertyTypes the instant a
// caller wanted the default — GameEngineConfig.pulseMs rejects an explicit
// undefined where leaving the key out entirely is what asking for the
// default means.
function makeEngine(
  name: string,
  gamePath: string,
  logger: ILogger,
  pulseMs?: number,
  transports: readonly ITransport[] = [],
): GameEngine {
  // Its own in-memory database, like every engine in this suite: isolation with
  // nothing on disk, no shared state between test files and no cleanup step, the
  // same way port: 0 gets an isolated port.
  const stores = makeSqliteStores({ dbPath: ':memory:', logger });

  if (pulseMs === undefined) {
    return new GameEngine({ name, gamePath, logger, stores, transports });
  }
  return new GameEngine({ name, gamePath, logger, pulseMs, stores, transports });
}

// getPort() answers `number | undefined`, since the one way to be absent is
// that nothing is listening. The one describe block below that connects a
// client has nothing to do with that case but fail loudly at it: thrown here
// rather than asserted with a non-null assertion, so a transport that never
// bound a port fails at the line that proves it instead of three assertions
// later with a confusing message about a connection that never opened.
function requireBoundPort(transport: SocketIOTransport): number {
  const boundPort = transport.getPort();
  if (boundPort === undefined) {
    throw new Error('Transport has no bound port; did start() run?');
  }
  return boundPort;
}

function constructWithPulseMs(pulseMs: number): () => GameEngine {
  return () => makeEngine('Pulse Validation', '/unused/pulse-validation-gamepath', silentLogger, pulseMs);
}

// A rate resolvePulseMs refuses is refused with a message naming the value a
// creator wrote and the range that would have been accepted — checked here
// rather than only that it throws, because "it threw" and "it threw
// something a creator can act on" are different claims.
function expectRefusedPulseMs(pulseMs: number): void {
  let caught: unknown;
  try {
    constructWithPulseMs(pulseMs)();
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(Error);
  const message = caught instanceof Error ? caught.message : '';
  expect(message).toContain(`pulseMs of ${pulseMs}`);
  expect(message).toContain('is not a rate it can beat at');
  expect(message).toContain(`between 1 and ${NODE_TIMER_MS_CEILING}`);
}

describe('resolving pulseMs at construction', () => {
  // No loadWorld() and no start() anywhere below: resolvePulseMs runs
  // synchronously in the constructor, before either would do anything, so a
  // bad rate is refused before a single file is read or a port is touched.

  it('refuses zero', () => {
    expectRefusedPulseMs(0);
  });

  it('refuses a negative rate', () => {
    expectRefusedPulseMs(-5);
  });

  it('refuses NaN', () => {
    expectRefusedPulseMs(NaN);
  });

  it('refuses Infinity', () => {
    expectRefusedPulseMs(Infinity);
  });

  it("refuses a rate past the ceiling Node's own timers hold", () => {
    expectRefusedPulseMs(NODE_TIMER_MS_CEILING + 1);
  });

  it.each([0.999, 0.5, Number.MIN_VALUE])(
    'refuses %d, a fraction below one millisecond',
    (rate) => {
      expectRefusedPulseMs(rate);
    },
  );

  it('still accepts a fraction above one millisecond', () => {
    expect(constructWithPulseMs(1.5)).not.toThrow();
  });

  it('accepts the smallest positive rate, one millisecond', () => {
    expect(constructWithPulseMs(1)).not.toThrow();
  });

  it("accepts the largest rate Node's own timers hold", () => {
    expect(constructWithPulseMs(NODE_TIMER_MS_CEILING)).not.toThrow();
  });
});

describe("the pulse loop's lifecycle", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await makeMinimalWorldDir();
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('advances its pulse count while it is running', async () => {
    const engine = makeEngine('Beats While Running', dir, silentLogger, 20);
    await engine.loadWorld();
    await engine.start();
    try {
      await waitForPulseCount(engine, 1, "the engine's first pulse");
      expect(engine.getPulseCount()).toBeGreaterThanOrEqual(1);
    } finally {
      await engine.stop();
    }
  });

  it('advances its pulse count by exactly one pulse per beat, never by two', async () => {
    const pulseMs = 30;
    const engine = makeEngine('One At A Time', dir, silentLogger, pulseMs);
    await engine.loadWorld();
    await engine.start();
    try {
      const elapsedMs = await waitForPulseCount(engine, 6, "the engine's pulse count reaching six");
      // Six pulses at pulseMs apart take at least five full intervals. A
      // loop duplicated onto itself — two intervals both firing at this
      // rate — would reach the same count in about half that real time; a
      // rate silently falling back to some other one would take
      // conspicuously longer. The window below absorbs ordinary scheduling
      // jitter and excludes both wrong answers.
      expect(elapsedMs).toBeGreaterThanOrEqual(5 * pulseMs - 15);
      expect(elapsedMs).toBeLessThan(6 * pulseMs * 5);
    } finally {
      await engine.stop();
    }
  });

  it('refuses a second start() on an engine already running, rather than layering a second loop onto it', async () => {
    const pulseMs = 30;
    const engine = makeEngine('No Second Loop', dir, silentLogger, pulseMs);
    await engine.loadWorld();
    await engine.start();
    try {
      await expect(engine.start()).rejects.toThrow(/already started/);
      // The refusal alone proves no second transport was bound; this proves
      // the loop it would have brought with it was not either, the same way
      // and for the same reason as the case above.
      const elapsedMs = await waitForPulseCount(engine, 6, 'the pulse count reaching six after the refused restart');
      expect(elapsedMs).toBeGreaterThanOrEqual(5 * pulseMs - 15);
      expect(elapsedMs).toBeLessThan(6 * pulseMs * 5);
    } finally {
      await engine.stop();
    }
  });

  it('freezes its pulse count the instant it is stopped, with no timer left registered to move it', async () => {
    const before = countEngineIntervals();
    const engine = makeEngine('Freezes On Stop', dir, silentLogger, 20);
    await engine.loadWorld();
    await engine.start();
    await waitForPulseCount(engine, 2, "the engine's second pulse");
    // The running engine really does hold its two live timers, the pulse and
    // the value autosave — otherwise the count below would be meaningless.
    expect(countEngineIntervals()).toBe(before + 2);

    await engine.stop();
    const stoppedAt = engine.getPulseCount();

    expect(countEngineIntervals()).toBe(before);
    // Nothing remains that could ever call the pulse body again, so this
    // reading is the count for the rest of this engine's life, not merely
    // the count observed at this instant — a structural fact rather than one
    // this test would have to wait to become confident of.
    expect(engine.getPulseCount()).toBe(stoppedAt);
  });
});

describe('the pulse rate', () => {
  let dir: string;

  beforeAll(async () => {
    dir = await makeMinimalWorldDir();
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('beats at the rate pulseMs configures, distinctly faster than a slower configured rate', async () => {
    const fast = makeEngine('Fast Rate', dir, silentLogger, 15);
    const slow = makeEngine('Slow Rate', dir, silentLogger, 90);
    await Promise.all([fast.loadWorld(), slow.loadWorld()]);
    await Promise.all([fast.start(), slow.start()]);
    try {
      await waitForPulseCount(fast, 10, "the fast engine's tenth pulse");
      // Read at the same instant: at six times the fast engine's rate, the
      // slow one cannot have beaten more than about a sixth as often in the
      // same stretch of real time, whatever that stretch turned out to be.
      // A relative bound rather than an absolute one, so ordinary scheduling
      // jitter — which stretches both engines' real time equally, since
      // both are read at once — never has to be guessed at in advance.
      const fastCount = fast.getPulseCount();
      const slowCount = slow.getPulseCount();
      expect(slowCount).toBeLessThanOrEqual(fastCount / 2);
    } finally {
      await Promise.all([fast.stop(), slow.stop()]);
    }
  });

  it('still beats when pulseMs is left out of the configuration entirely', async () => {
    const engine = makeEngine('Default Rate', dir, silentLogger);
    await engine.loadWorld();
    await engine.start();
    try {
      await waitForPulseCount(engine, 1, "the default-rate engine's first pulse");
      expect(engine.getPulseCount()).toBeGreaterThanOrEqual(1);
    } finally {
      await engine.stop();
    }
  });
});

// A world of this suite's own, written straight to a temporary directory
// outside the repository — the same reasoning every fixture-owning suite in
// this repository gives for its own. Room-level unit tests on the shipped
// world would leave nothing to check: game/rooms/*.ts declares no onPulse
// hook today, and if it ever does, that hook belongs to a rule the world
// defines for itself rather than to the engine's own contract.
const QUIET_ROOM_SOURCE = `
export default {
  id: 'quiet-room',
  name: 'Quiet Room',
  exits: {},
};
`;

const BEATING_ROOM_SOURCE = `
export default {
  id: 'beating-room',
  name: 'Beating Room',
  exits: {},
  onPulse(pulse, engine) {},
};
`;

describe('a room with no onPulse hook', () => {
  it('is structurally excluded from the rooms the engine pulses, not merely a hook that happens never to fire', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mudloom-pulse-worldmanager-'));
    try {
      await writeFile(join(dir, 'quiet-room.ts'), QUIET_ROOM_SOURCE, 'utf8');
      await writeFile(join(dir, 'beating-room.ts'), BEATING_ROOM_SOURCE, 'utf8');

      const world = new WorldManager();
      await world.loadRooms(dir);

      expect(world.getRoom('quiet-room')?.hasPulseHook()).toBe(false);
      expect(world.getRoom('beating-room')?.hasPulseHook()).toBe(true);
      // The world's own answer to "which rooms pulse", read the way the
      // engine's loop reads it — a list, not a re-derived guess — so the
      // quiet room's absence is checked exactly where the loop would look.
      expect(world.getPulsingRooms().map((room) => room.id)).toEqual(['beating-room']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// What a report broadcast to the witness below actually carries: JSON,
// because the alternative — a hand-built string like other fixtures in this
// repository use — cannot carry a room's own name safely, and this file's
// case for a usable engine reads one back.
interface ReportA {
  report: 'A';
  pulse: number;
  playersHere: number;
  moveStatus: string;
  hubName: string | undefined;
}

interface ReportB {
  report: 'B';
  pulse: number;
}

function parseReportA(parsed: object, content: string): ReportA {
  if (!('pulse' in parsed) || typeof parsed.pulse !== 'number') {
    throw new Error(`Expected a report-A payload with a numeric pulse, got: ${content}`);
  }
  if (!('playersHere' in parsed) || typeof parsed.playersHere !== 'number') {
    throw new Error(`Expected a report-A payload with a numeric playersHere, got: ${content}`);
  }
  if (!('moveStatus' in parsed) || typeof parsed.moveStatus !== 'string') {
    throw new Error(`Expected a report-A payload with a moveStatus, got: ${content}`);
  }
  const hubName = 'hubName' in parsed && typeof parsed.hubName === 'string' ? parsed.hubName : undefined;

  return {
    report: 'A',
    pulse: parsed.pulse,
    playersHere: parsed.playersHere,
    moveStatus: parsed.moveStatus,
    hubName,
  };
}

function parseReportB(parsed: object, content: string): ReportB {
  if (!('pulse' in parsed) || typeof parsed.pulse !== 'number') {
    throw new Error(`Expected a report-B payload with a numeric pulse, got: ${content}`);
  }
  return { report: 'B', pulse: parsed.pulse };
}

// undefined for anything that is not one of this file's own reports —
// socket.io delivers every 'game:output' this engine ever sends to the
// witness below on the one room it stands in, and this is the filter that
// keeps a test reading only the reports it asked a fixture room to send.
function tryParseReport(content: string): ReportA | ReportB | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return undefined;
  }

  if (typeof parsed !== 'object' || parsed === null || !('report' in parsed)) {
    return undefined;
  }
  if (parsed.report === 'A') {
    return parseReportA(parsed, content);
  }
  if (parsed.report === 'B') {
    return parseReportB(parsed, content);
  }
  return undefined;
}

// The room a witness player stands in for the whole of the describe block
// below, and the only one among this fixture's rooms that is ever entered —
// every pulsing room stays empty for its entire life, which is the point.
const HUB_SOURCE = `
export default {
  id: 'hub',
  name: 'Pulse Hub',
  start: true,
  exits: {},
};
`;

// Reports the pulse number it was handed, that its own room is empty, and
// that the engine it was handed can actually be used — not merely named —
// by asking it something with a real answer: whether reporter-a's own room
// holds anyone, the hub's real display name, and what movePlayer says about
// a call made from inside a hook. That last one comes back 'scheduled' and
// not 'no-player': isHookRunning() is true for the whole body of an onPulse
// exactly as it is for an onEnter, so a move ordered from either is deferred
// the same way — proof this engine's hook-context detection reaches an
// onPulse and not only the two hooks it was designed for first.
const REPORTER_A_SOURCE = `
export default {
  id: 'reporter-a',
  name: 'Reporter A',
  exits: {},
  onPulse(pulse, engine) {
    const self = engine.getRoom('reporter-a');
    const hub = engine.getRoom('hub');
    const moveResult = engine.movePlayer('nobody-is-standing-here', 'north');
    engine.broadcastToRoom('hub', {
      type: 'info',
      content: JSON.stringify({
        report: 'A',
        pulse: pulse,
        playersHere: self === undefined ? -1 : self.players.length,
        hubName: hub === undefined ? null : hub.name,
        moveStatus: moveResult.status,
      }),
    });
  },
};
`;

// Fails synchronously on every single pulse, for the whole life of the
// engine below — not once, the way a thrown onEnter is exercised elsewhere
// in this repository, but continuously, since nothing gates an onPulse.
const THROWER_SOURCE = `
export default {
  id: 'thrower',
  name: 'Thrower',
  exits: {},
  onPulse() {
    throw new Error('deliberate synchronous failure from thrower onPulse');
  },
};
`;

// The asynchronous half of the same idea: rejects on every pulse, for the
// whole life of the engine, so containment is proven under sustained
// pressure rather than for one occurrence a test happened to catch.
const REJECTER_SOURCE = `
export default {
  id: 'rejecter',
  name: 'Rejecter',
  exits: {},
  async onPulse() {
    throw new Error('deliberate asynchronous rejection from rejecter onPulse');
  },
};
`;

// Loads after both failing rooms — content-files sorts by filename, and this
// file is named to land after 2-thrower.ts and 3-rejecter.ts in the loop's
// own iteration order — so a report from this room on a given pulse is
// itself the proof that the two failures ahead of it on that same pulse cost
// only themselves.
const REPORTER_B_SOURCE = `
export default {
  id: 'reporter-b',
  name: 'Reporter B',
  exits: {},
  onPulse(pulse, engine) {
    engine.broadcastToRoom('hub', {
      type: 'info',
      content: JSON.stringify({ report: 'B', pulse: pulse }),
    });
  },
};
`;

describe("a room's onPulse hook", () => {
  let engine: GameEngine;
  let dir: string;
  let logger: RecordingLogger;
  const clients: TestSocket[] = [];
  const reportsA: ReportA[] = [];
  const reportsB: ReportB[] = [];

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mudloom-pulse-hooks-'));
    await mkdir(join(dir, 'rooms'));
    await mkdir(join(dir, 'commands'));
    await writeFile(join(dir, 'rooms', 'hub.ts'), HUB_SOURCE, 'utf8');
    // Filenames chosen for the sort order the comment above
    // REPORTER_B_SOURCE explains: reporter-a, then the two failures, then
    // reporter-b, on every single pulse.
    await writeFile(join(dir, 'rooms', '1-reporter-a.ts'), REPORTER_A_SOURCE, 'utf8');
    await writeFile(join(dir, 'rooms', '2-thrower.ts'), THROWER_SOURCE, 'utf8');
    await writeFile(join(dir, 'rooms', '3-rejecter.ts'), REJECTER_SOURCE, 'utf8');
    await writeFile(join(dir, 'rooms', '4-reporter-b.ts'), REPORTER_B_SOURCE, 'utf8');

    // Recording rather than silent: several tests below read the entity,
    // the id and the hook name a pulse failure was logged with, and the one
    // way to check a creator would be sent to the right file is to read
    // exactly what they would be shown.
    logger = createRecordingLogger();
    const transport = new SocketIOTransport({ port: 0 });
    engine = makeEngine('Pulse Hooks World', dir, logger, 15, [transport]);
    await engine.loadWorld();
    await engine.start();

    const witness = await openClientOn(requireBoundPort(transport), clients);
    // Listening before the join, not after its welcome. The pulse is already
    // running at 15 ms, and both reporters run in one synchronous pass, so the
    // witness hears either both reports of a pulse or neither — unless the
    // listener is attached in between, which records one room's report of that
    // pulse and not the other's and shifts every index pairing below by one.
    witness.on('game:output', (output: GameOutput) => {
      const report = tryParseReport(output.content);
      if (report === undefined) {
        return;
      }
      if (report.report === 'A') {
        reportsA.push(report);
      } else {
        reportsB.push(report);
      }
    });
    await joinAndAwaitWelcome(witness, 'PulseWitness');
  });

  afterAll(async () => {
    for (const client of clients) {
      client.close();
    }
    await engine.stop();
    await rm(dir, { recursive: true, force: true });
  });

  it('runs with the room empty and hands the hook a usable engine and the pulse number', async () => {
    await waitUntil(() => reportsA.length > 0, 'at least one report from reporter-a');

    const first = reportsA[0];
    if (first === undefined) {
      throw new Error('unreachable: the wait above only resolves once reportsA is non-empty');
    }

    expect(Number.isInteger(first.pulse)).toBe(true);
    expect(first.pulse).toBeGreaterThan(0);
    expect(first.hubName).toBe('Pulse Hub');
    expect(first.moveStatus).toBe('scheduled');

    // Not only the first: reporter-a's own room is never entered for the
    // whole life of this engine, so it is empty on every pulse, not merely
    // on the one this test happened to read first.
    expect(reportsA.every((report) => report.playersHere === 0)).toBe(true);
  });

  it('shares one pulse count across every room declaring the hook, pulse for pulse', async () => {
    await waitUntil(
      () => reportsA.length >= 5 && reportsB.length >= 5,
      'at least five pulses reported by both reporter-a and reporter-b',
    );

    const pairs = Math.min(reportsA.length, reportsB.length);
    for (let i = 0; i < pairs; i += 1) {
      expect(reportsB[i]?.pulse).toBe(reportsA[i]?.pulse);
    }
  });

  it('contains a synchronous throw, logs it naming the room and the hook, and keeps running the room after it on the same pulse', async () => {
    const failuresBefore = logger.errorCalls.filter((call) => call.data?.id === 'thrower').length;
    const reportsBBefore = reportsB.length;

    await waitUntil(
      () => logger.errorCalls.filter((call) => call.data?.id === 'thrower').length >= failuresBefore + 3,
      'three more thrower failures to be logged',
    );

    const failure = logger.errorCalls.find((call) => call.data?.id === 'thrower');
    expect(failure?.message).toBe('Hook failed');
    expect(failure?.data?.entity).toBe('Room');
    expect(failure?.data?.hook).toBe('onPulse');

    // reporter-b loads after thrower and runs after it in the loop's own
    // order on every pulse, so it kept reporting while the throws piled up —
    // waited for separately, rather than read back immediately, because its
    // report has to cross the socket to this test, a delay the synchronous
    // log line above never has even though both happen on the same pulse.
    await waitUntil(
      () => reportsB.length >= reportsBBefore + 3,
      'reporter-b to report at least three more times after the thrower failures',
    );
    expect(reportsB.length).toBeGreaterThanOrEqual(reportsBBefore + 3);
  });

  it('contains an async rejection the same way, and the rejection is actually awaited rather than outrun', async () => {
    const failuresBefore = logger.errorCalls.filter((call) => call.data?.id === 'rejecter').length;

    // Armed before waiting for the next occurrence: an unhandled rejection
    // surfaces on a later turn of the microtask queue than the throw that
    // caused it, so a check made only after the fact could pass while the
    // process was already scheduled to crash on a turn this test never gave
    // it a chance to reach.
    let unhandled: unknown;
    const onUnhandledRejection = (reason: unknown): void => {
      unhandled = reason;
    };
    process.once('unhandledRejection', onUnhandledRejection);

    await waitUntil(
      () => logger.errorCalls.filter((call) => call.data?.id === 'rejecter').length > failuresBefore,
      'a new rejecter failure to be logged',
    );

    // runHook attaches .catch() synchronously, but the rejection it handles
    // is only delivered on a later turn of the microtask queue — this is the
    // turn the containment has to have run by, and the turn an unhandled
    // rejection would fire on if nothing had caught it.
    await new Promise((resolve) => setImmediate(resolve));

    process.off('unhandledRejection', onUnhandledRejection);

    expect(unhandled).toBeUndefined();

    const failure = logger.errorCalls.find((call) => call.data?.id === 'rejecter');
    expect(failure?.message).toBe('Hook failed');
    expect(failure?.data?.entity).toBe('Room');
    expect(failure?.data?.hook).toBe('onPulse');
  });

  it('logs a pulse failure with no player field at all, because a pulse never had one to name', () => {
    const failure = logger.errorCalls.find(
      (call) => call.data?.id === 'thrower' || call.data?.id === 'rejecter',
    );
    expect(failure).toBeDefined();
    expect(failure?.data !== undefined && 'player' in failure.data).toBe(false);
  });
});

describe('an engine that has been stopped', () => {
  // The failure this test exists to catch is not a red assertion but
  // `npm test` never returning, so what it asserts is the one thing that
  // would cause that: an interval the engine registered and never cleared.
  // It is honest about what it does and does not prove. It proves that
  // stopping this engine, through two full start/stop cycles so a leak that
  // only a second start() would reveal gets the chance to, leaves the set of
  // intervals GameEngine registered through node:timers exactly as it found
  // it. It does not prove the process itself would exit: it never looks at a
  // handle the engine did not create through that import, and it does not
  // spawn a bare Node process that does nothing but construct, start and stop
  // one GameEngine and assert from outside it that the process exits on its
  // own within a timeout, without calling process.exit(). That check needs
  // the engine running from compiled output: raw Node does not resolve this
  // repository's `.js`-suffixed relative imports back to the `.ts` files
  // tests/ runs against without a build, and depending on packages/server/dist
  // is exactly what this suite's own conventions exist to avoid. It belongs
  // next to the build pipeline, as a post-build smoke test, rather than
  // inside tests/.
  it('leaves nothing registered that could call its pulse body again, cycle after cycle', async () => {
    const dir = await makeMinimalWorldDir();
    try {
      const baseline = countEngineIntervals();
      const engine = makeEngine('Nothing Left Open', dir, silentLogger, 10);
      await engine.loadWorld();

      for (let cycle = 0; cycle < 2; cycle += 1) {
        await engine.start();
        await waitForPulseCount(engine, 1, `cycle ${cycle}'s first pulse`);
        // The pulse and the value autosave.
        expect(countEngineIntervals()).toBe(baseline + 2);

        await engine.stop();
        expect(countEngineIntervals()).toBe(baseline);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('the pulse hooks while the world is still loading', () => {
  interface Probe {
    world: number[];
    rooms: number[];
    // Set by the world hook the first time it runs, for the one connected player.
    sets: number;
  }

  interface Gate {
    entered: boolean;
    release(): void;
    // Release with a rejection instead of an answer.
    fail(): void;
  }

  const directories: string[] = [];
  const cleanups: (() => Promise<void>)[] = [];
  let counter = 0;

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) {
      await cleanup();
    }
    for (const dir of directories.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeWorld(): Promise<{ dir: string; probe: Probe }> {
    counter += 1;
    const key = `__mudloomPulseLoad_${process.pid}_${counter}`;
    const probe: Probe = { world: [], rooms: [], sets: 0 };
    Reflect.set(globalThis, key, probe);
    cleanups.push(async () => {
      Reflect.deleteProperty(globalThis, key);
    });
    const dir = await mkdtemp(join(tmpdir(), 'mudloom-pulse-load-'));
    directories.push(dir);
    await mkdir(join(dir, 'rooms'));
    await mkdir(join(dir, 'commands'));
    await writeFile(
      join(dir, 'rooms', 'hub.ts'),
      `export default {
  id: 'hub', name: 'Hub', start: true, exits: {},
  onPulse(pulse) { globalThis['${key}'].rooms.push(pulse); },
};
`,
      'utf8',
    );
    await writeFile(
      join(dir, 'world.ts'),
      `export default {
  onPulse(pulse, engine) {
    const probe = globalThis['${key}'];
    probe.world.push(pulse);
    const player = engine.getPlayers()[0];
    if (player !== undefined && probe.sets === 0) {
      probe.sets += 1;
      engine.setPlayerValue(player.id, 'k', 'from-pulse');
    }
  },
};
`,
      'utf8',
    );
    return { dir, probe };
  }

  // An engine whose store parks listValues, the last read of a load, until the
  // test lets it go. start() is called by the test, before or after loadWorld().
  function makeGatedEngine(dir: string): { engine: GameEngine; gate: Gate; transport: MemoryTransport } {
    const raw = makeSqliteStores({ dbPath: ':memory:', logger: silentLogger });
    let release: () => void = () => {};
    let fail: () => void = () => {};
    let failing = false;
    const parked = new Promise<void>((resolve, reject) => {
      release = resolve;
      fail = () => {
        failing = true;
        reject(new Error('the store failed on purpose'));
      };
    });
    // Never left unhandled if a test finishes without releasing it.
    parked.catch(() => {});
    const gate: Gate = {
      entered: false,
      release: () => release(),
      fail: () => fail(),
    };
    const players: IPlayerStore = {
      listAll: () => raw.players.listAll(),
      findByUsername: (username) => raw.players.findByUsername(username),
      create: (player) => raw.players.create(player),
      setRoom: (playerId, roomId) => raw.players.setRoom(playerId, roomId),
      touch: (playerId) => raw.players.touch(playerId),
      async listValues() {
        gate.entered = true;
        await parked;
        if (failing) {
          throw new Error('unreachable');
        }
        return raw.players.listValues();
      },
      setValue: (playerId, key, value) => raw.players.setValue(playerId, key, value),
      delete: (playerId) => raw.players.delete(playerId),
    };
    const transport = new MemoryTransport();
    const engine = new GameEngine({
      name: 'Pulse Load World',
      gamePath: dir,
      logger: silentLogger,
      pulseMs: 5,
      stores: { ...raw, players },
      transports: [transport],
    });
    cleanups.push(async () => {
      gate.release();
      await engine.stop();
    });
    return { engine, gate, transport };
  }

  it('runs neither the world nor a room onPulse while the load is parked, though the pulse keeps counting', async () => {
    const { dir, probe } = await makeWorld();
    const { engine, gate } = makeGatedEngine(dir);
    await engine.start();
    const loading = engine.loadWorld();
    await waitUntil(() => gate.entered, 'the load to reach the store');

    await waitForPulseCount(engine, engine.getPulseCount() + 5, 'five more pulses');
    const during = { world: [...probe.world], rooms: [...probe.rooms] };

    gate.release();
    await loading;

    expect(during).toEqual({ world: [], rooms: [] });
  });

  // A join that lands during the load used to be seated, and the load still
  // running could then clear what the world set for that player. It is now
  // refused until the load is over, and the same connection joins afterwards.
  it('refuses a join during the load as not-ready, then seats it once the load is over and keeps what a world onPulse sets', async () => {
    const { dir, probe } = await makeWorld();
    const { engine, gate, transport } = makeGatedEngine(dir);
    await engine.start();
    const loading = engine.loadWorld();
    await waitUntil(() => gate.entered, 'the load to reach the store');

    const client = transport.connect();
    cleanups.push(async () => {
      client.close();
    });
    client.send({ type: 'player:join', username: 'Ada' });
    await waitUntil(() => client.received.some((m) => m.type === 'game:rejected'), 'the refusal');
    expect(client.received).toEqual([{ type: 'game:rejected', data: { reason: 'not-ready' } }]);

    await waitForPulseCount(engine, engine.getPulseCount() + 5, 'five more pulses');
    const setsWhileParked = probe.sets;

    gate.release();
    await loading;

    client.send({ type: 'player:join', username: 'Ada' });
    await waitUntil(() => client.received.some((m) => m.type === 'game:welcome'), 'the welcome');
    const welcome = client.received.find((m) => m.type === 'game:welcome');
    if (welcome === undefined || welcome.type !== 'game:welcome') {
      throw new Error('Expected a game:welcome.');
    }
    const id = welcome.data.playerId;

    await waitUntil(() => probe.sets > 0, 'the world hook to run after the load');
    await waitForPulseCount(engine, engine.getPulseCount() + 3, 'three more pulses');

    expect(setsWhileParked).toBe(0);
    expect(engine.getPlayerValue(id, 'k')).toBe('from-pulse');
  });

  it('rejects the load and never runs either onPulse when the load fails after the world was read', async () => {
    const { dir, probe } = await makeWorld();
    const { engine, gate } = makeGatedEngine(dir);
    await engine.start();
    const loading = engine.loadWorld();
    const outcome = loading.then(
      () => 'resolved',
      () => 'rejected',
    );
    await waitUntil(() => gate.entered, 'the load to reach the store');
    await waitForPulseCount(engine, engine.getPulseCount() + 3, 'three more pulses');

    gate.fail();
    expect(await outcome).toBe('rejected');
    await waitForPulseCount(engine, engine.getPulseCount() + 5, 'five more pulses');

    expect(probe).toEqual({ world: [], rooms: [], sets: 0 });
  });

  it('runs both hooks on later pulses once a load that began after start() has finished', async () => {
    const { dir, probe } = await makeWorld();
    const { engine, gate } = makeGatedEngine(dir);
    await engine.start();
    const loading = engine.loadWorld();
    await waitUntil(() => gate.entered, 'the load to reach the store');

    gate.release();
    await loading;
    await waitUntil(() => probe.world.length >= 3 && probe.rooms.length >= 3, 'both hooks to run');

    expect(probe.world.length).toBeGreaterThanOrEqual(3);
    expect(probe.rooms.length).toBeGreaterThanOrEqual(3);
  });

  it('runs both hooks from the first pulse, numbered as the count says, when the world loads before start()', async () => {
    const { dir, probe } = await makeWorld();
    const { engine, gate } = makeGatedEngine(dir);
    gate.release();
    await engine.loadWorld();
    await engine.start();
    await waitUntil(() => probe.world.length >= 3 && probe.rooms.length >= 3, 'three pulses of both hooks');

    expect(probe.world.slice(0, 3)).toEqual([1, 2, 3]);
    expect(probe.rooms.slice(0, 3)).toEqual([1, 2, 3]);
  });
});
