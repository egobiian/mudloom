import { join } from 'node:path';

import { clientPath } from '@mudloom/client';
import { consoleLogger, GameEngine } from '@mudloom/server';
import type { CommandLimit } from '@mudloom/server';
import { makeSqliteStores } from '@mudloom/storage-sqlite';
import { SocketIOTransport } from '@mudloom/transport-socketio';

// Anchored to the module, not the working directory: the latter changes with
// the launch mode. This file runs as authored in every mode, so its own
// location never moves.
const root = join(import.meta.dirname, '..');

// An environment variable is a string, so `??` alone is the wrong fallback: it
// fires on `undefined` and nothing else, while an empty variable is just as
// unset and reads as `''` — or, through `Number()`, as `0`, which is a real
// port meaning "ask the OS for a free one". Both readers below treat absent
// and empty as the same thing and fall back quietly, because neither asked for
// anything. A value that was written but cannot be honoured is reported first:
// an operator who put `PORT=abc` in a `.env` file wants to hear about it, not
// to discover later that the engine has been serving somewhere else.

function envText(name: string, fallback: string): string {
  const value = process.env[name]?.trim();
  if (!value) return fallback;
  return value;
}

function envPort(name: string, fallback: number): number {
  const value = process.env[name]?.trim();
  if (!value) return fallback;
  // A TCP port is an integer from 0 to 65535. Matching the digits rather than
  // asking `Number()` keeps it from widening `1e3` or `0x10` into a port the
  // operator never typed.
  if (!/^\d+$/.test(value) || Number(value) > 65535) {
    console.warn(`${name}="${value}" is not a port number (0-65535); using ${fallback}`);
    return fallback;
  }
  return Number(value);
}

function envCount(name: string, fallback: number): number {
  const value = process.env[name]?.trim();
  if (!value) return fallback;
  // A count of players is a whole number from 1 up. Matching the digits, as
  // envPort does, keeps `1e3` or `0x10` from becoming a number the operator
  // never typed, and a zero is refused with them: a game that lets nobody in is
  // a mistake rather than a setting.
  if (!/^\d+$/.test(value) || Number(value) < 1 || !Number.isSafeInteger(Number(value))) {
    console.warn(`${name}="${value}" is not a whole number of at least 1; using ${fallback}`);
    return fallback;
  }
  return Number(value);
}

// One logger for the process, chosen here and handed to both the libraries that
// have something to say. Neither the engine nor the store implementation picks
// its own stream — a library that writes to stdout has taken a decision that was
// not its to take — so the decision is made once, in the file that runs.
const logger = consoleLogger;

// SQLite's own name for a database with no file behind it, gone when the
// process ends.
const IN_MEMORY = ':memory:';

// Where players are kept. Left unset, that is a SQLite file under data/, which
// .gitignore already ignores: players are stored there and resume where they
// left off, across reconnections and restarts. The default is anchored to this
// module like every other path here; a path given in the variable is read
// verbatim, so a relative one is relative to the working directory, and a
// deployment that keeps its data on a mounted volume points it there with no
// edit to source.
//
// Set to ':memory:', the game keeps nothing instead: no file is created, and
// each player is forgotten the moment their session ends — their character,
// items and values with them — so a public demo carries nobody's progress,
// grows with nobody who has left, and leaves no character behind for someone
// else to claim by typing its name.
const DB_PATH = envText('MUD_DB_PATH', join(root, 'data', 'mudloom.db'));
const KEEP_PLAYERS = DB_PATH !== IN_MEMORY;

// How many pulses a session is held after its connection drops. At the
// engine's default rate of four a second, 120 is thirty seconds: long enough to
// survive a page reload or a network change, and short enough that a character
// nobody came back for does not linger. Because it is counted in pulses, it
// scales if the rate changes. Not the GRACE_MS further down, which is how long
// the process gets to shut down and has nothing to do with a player's session.
//
// Only when players are kept. A game that forgets them on leave has nothing to
// hold a session for: a dropped connection is the end of that character.
const RECONNECT_GRACE_PULSES = KEEP_PLAYERS ? 120 : 0;

// How many commands a session may send per window of pulses. At the engine's
// default rate of four pulses a second, 8 is two seconds, so 20 per window is
// ten commands a second sustained: generous for fast typing and for the
// click-driven client, which sends one command per click on an exit, an item or
// a character, while a script flooding the server is cut off within a window.
// Counted in pulses like the grace above, so it scales if the rate changes.
const COMMAND_LIMIT: CommandLimit = { commands: 20, perPulses: 8 };

// How many players the game holds at once; a join past it is told the game is
// full. A hundred is far more than this world's seven rooms were written for
// and far fewer than would trouble the process, so nobody playing meets it,
// while a script opening sessions without end against a server strangers can
// reach is stopped at a number. A deployment that wants another sets
// MUD_MAX_PLAYERS, with no edit to source.
const MAX_PLAYERS = envCount('MUD_MAX_PLAYERS', 100);

// The one file in the repository that names both the engine and a protocol, and
// now the engine and a database as well. That is the arrangement rather than an
// accident: the engine is handed the transports it runs on and the stores it
// writes to, and never learns what either is made of, so choosing them is the
// entry point's job.
const engine = new GameEngine({
  name: envText('MUD_NAME', 'Mudloom'),
  gamePath: join(root, 'game'),
  logger,
  reconnectGracePulses: RECONNECT_GRACE_PULSES,
  commandLimit: COMMAND_LIMIT,
  maxPlayers: MAX_PLAYERS,
  forgetPlayersOnLeave: !KEEP_PLAYERS,
  // Built here and handed over already open and already migrated, which is what
  // lets loadWorld() read it below. The path is handed on as it was resolved
  // above, ':memory:' included: that name is the store's own to understand.
  stores: makeSqliteStores({
    dbPath: DB_PATH,
    logger,
  }),
  transports: [
    new SocketIOTransport({
      // Read one layer out from where it used to be, and otherwise unchanged: a
      // port belongs to whoever opens one, and that is this transport.
      port: envPort('PORT', 3000),
      // The web client, already built: @mudloom/client knows where its own page
      // is, so this file names the package rather than a directory, and the
      // engine, which serves nothing, never learns either.
      clientPath,
    }),
  ],
});

// How long the teardown gets before the process leaves anyway: enough for open
// sockets to close, for the engine's write queue to drain and for the database
// to close behind it, and inside the 10 seconds Docker and Kubernetes both wait
// before sending SIGKILL.
const GRACE_MS = 5000;

// Wired here and not inside the engine: which signals a process answers, and
// with what exit code, is the entry point's decision to make.
let stopping = false;

function shutdown(signal: string): void {
  // An orchestrator that sends SIGTERM and then loses patience sends another. The
  // first signal owns the shutdown and the rest are noted and dropped: a second
  // teardown would close what the first is still closing.
  if (stopping) {
    console.warn(`Received ${signal} while already shutting down; ignoring`);
    return;
  }
  stopping = true;

  console.info(`Received ${signal}; shutting down`);

  // Deliberately not unref()'d: its whole job is to still be there when nothing
  // else is holding the loop open. A shutdown that hangs is worse than one that
  // loses something, because the next step is somebody else's SIGKILL.
  const grace = setTimeout(() => {
    console.error(`Shutdown did not finish within ${GRACE_MS}ms; exiting anyway`);
    process.exit(1);
  }, GRACE_MS);

  void engine
    .stop()
    .then(() => {
      // Cleared first, so the clean path is not overtaken by the timer that
      // would report it as a hang.
      clearTimeout(grace);
      process.exit(0);
    })
    .catch((error: unknown) => {
      clearTimeout(grace);
      // Reported and non-zero rather than left hanging: whoever sent the signal
      // is owed an answer, and a teardown that failed is not a clean exit.
      console.error('Shutdown failed', error);
      process.exit(1);
    });
}

// Registered before the world loads, because a signal can arrive during it:
// stop() is safe on an engine that never started.
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

await engine.loadWorld();
await engine.start();
