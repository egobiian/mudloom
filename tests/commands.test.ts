import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type {
  ChatMessage,
  GameOutput,
  ICommandDef,
  IEngineAPI,
  WelcomePayload,
} from '@mudloom/shared';
import { PROTOCOL_VERSION } from '@mudloom/shared';
import { io as ioClient } from 'socket.io-client';
import type { Socket } from 'socket.io-client';

// Not exported from @mudloom/server's public entry point on purpose, the same
// reasoning as tests/room.test.ts and tests/world-manager.test.ts: imported by
// relative .ts path straight from source, so this file never depends on
// packages/server having been built.
import { CommandLoader } from '../packages/server/src/commands/CommandLoader.ts';
import { CommandParser } from '../packages/server/src/commands/CommandParser.ts';
import type { ParseResult } from '../packages/server/src/commands/CommandParser.ts';
import { CommandRegistry } from '../packages/server/src/commands/CommandRegistry.ts';
import { createHelp } from '../packages/server/src/commands/session/help.ts';
import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
// Every engine in this file gets its own in-memory database: isolation with
// nothing on disk, no shared state between test files and no cleanup step, the
// same way port: 0 gets an isolated port. Nothing here ever reaches the
// project's own data/.
import { makeSqliteStores } from '../packages/storage-sqlite/src/index.ts';

// The transport this suite's "say over the wire" block opens sockets
// through. Imported by its real .ts extension, the same reasoning as every
// relative import above: this file runs as authored, and tests/tsconfig.json
// allows the extension.
import { SocketIOTransport } from '../packages/transport-socketio/src/index.ts';

// Read-only: this file imports the world's own `look` the same way it would
// import any other module, because that command is the one piece of shipped
// world content this suite asserts on by name. It is never written to — every
// load-failure case below builds its own throwaway world in a temp directory
// instead.
import look from '../game/commands/look.ts';

import { createStubEngine } from './engine-stub.ts';

// ── Test doubles ──────────────────────────────────────

interface SentOutput {
  playerId: string;
  output: GameOutput;
}

interface BroadcastToRoomCall {
  roomId: string;
  output: GameOutput;
}

interface BroadcastChatCall {
  roomId: string;
  chat: ChatMessage;
}

interface FakeEngine extends IEngineAPI {
  readonly sentTo: SentOutput[];
  readonly broadcastToRoomCalls: BroadcastToRoomCall[];
  readonly broadcastChatCalls: BroadcastChatCall[];
}

// A minimal IEngineAPI that records what a command sent rather than routing it
// anywhere real. What is under test in this file is the parser, the registry
// and the loader — a fake collaborator is what keeps a test about them instead
// of about a socket; tests/multiplayer.test.ts already owns that surface.
function createFakeEngine(overrides: Partial<IEngineAPI> = {}): FakeEngine {
  const sentTo: SentOutput[] = [];
  const broadcastToRoomCalls: BroadcastToRoomCall[] = [];
  const broadcastChatCalls: BroadcastChatCall[] = [];

  // Only the three methods this fake records are written out; everything else
  // is the stub's answer for an engine with no world and nobody in it, and a
  // test that cares what an operation did passes its own through `overrides`.
  return {
    ...createStubEngine({
      sendTo(playerId, output) {
        sentTo.push({ playerId, output });
      },
      broadcastToRoom(roomId, output) {
        broadcastToRoomCalls.push({ roomId, output });
      },
      broadcastChat(roomId, chat) {
        broadcastChatCalls.push({ roomId, chat });
      },
      ...overrides,
    }),
    sentTo,
    broadcastToRoomCalls,
    broadcastChatCalls,
  };
}

interface LogCall {
  message: string;
  // Not `data?:`. A logger call with no data is a call whose argument was
  // never passed, not one that received `undefined` — the same distinction
  // room.test.ts draws with `in` on IRoomState. A plain union field records
  // what actually arrived without exactOptionalPropertyTypes rejecting it.
  data: Record<string, unknown> | undefined;
}

interface RecordingLogger extends ILogger {
  readonly debugCalls: LogCall[];
  readonly infoCalls: LogCall[];
  readonly warnCalls: LogCall[];
  readonly errorCalls: LogCall[];
}

function createRecordingLogger(): RecordingLogger {
  const debugCalls: LogCall[] = [];
  const infoCalls: LogCall[] = [];
  const warnCalls: LogCall[] = [];
  const errorCalls: LogCall[] = [];

  return {
    debugCalls,
    infoCalls,
    warnCalls,
    errorCalls,
    debug: (message, data) => debugCalls.push({ message, data }),
    info: (message, data) => infoCalls.push({ message, data }),
    warn: (message, data) => warnCalls.push({ message, data }),
    error: (message, data) => errorCalls.push({ message, data }),
  };
}

function makeCommand(name: string, overrides: Partial<ICommandDef> = {}): ICommandDef {
  return {
    name,
    description: `Test command '${name}'.`,
    usage: name,
    execute: () => {},
    ...overrides,
  };
}

// Narrows ParseResult for the 'ok' cases below, so a test can read
// result.command and result.args without every call site repeating the
// discriminant check the union exists for.
function expectOk(result: ParseResult): asserts result is Extract<ParseResult, { status: 'ok' }> {
  expect(result.status).toBe('ok');
}

// ── Temp-directory helpers, for the loader's own tests ─

// Every world built here lives under the OS temp directory and is removed once
// the test that built it is done — never under the project's own game/, the
// same reasoning tests/world-manager.test.ts gives for its own withTempDir.
async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'mudloom-commands-'));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function writeCommandFile(dir: string, filename: string, content: string): Promise<void> {
  return writeFile(join(dir, filename), content, 'utf8');
}

// Plain JS text, not JSON.stringify(def) the way world-manager.test.ts writes
// a room: a command definition carries an execute function, which JSON cannot
// represent. No TypeScript syntax in it on purpose — Node type-strips game/,
// but these throwaway files only need to run, not to exercise that stripping.
function commandSource(name: string, aliases?: string[]): string {
  const aliasLine = aliases === undefined ? '' : `  aliases: ${JSON.stringify(aliases)},\n`;
  return (
    'export default {\n' +
    `  name: ${JSON.stringify(name)},\n` +
    aliasLine +
    "  description: 'A throwaway test command.',\n" +
    "  usage: 'test',\n" +
    '  execute(playerId, args, engine) {\n' +
    "    engine.sendTo(playerId, { type: 'info', content: 'ok' });\n" +
    '  },\n' +
    '};\n'
  );
}

// A helper rather than .rejects.toThrow(): several tests below assert on the
// exact words and file paths a message names, which needs the Error object in
// hand rather than a pattern match against it. Mirrors world-manager.test.ts's
// own captureError.
async function captureError(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) {
      return error;
    }
    throw error;
  }
  throw new Error('Expected the promise to reject, but it resolved.');
}

// ── CommandParser: parsing ─────────────────────────────

describe('CommandParser', () => {
  it('parses "say hello" to the say command with exactly one argument, "hello"', () => {
    const registry = new CommandRegistry();
    const say = makeCommand('say');
    registry.register(say);
    const parser = new CommandParser(registry, createRecordingLogger());

    const result = parser.parse('say hello');

    expectOk(result);
    expect(result.command).toBe(say);
    expect(result.args).toEqual(['hello']);
  });

  it('parses empty input to the empty status, not an unknown-command error', () => {
    const registry = new CommandRegistry();
    const parser = new CommandParser(registry, createRecordingLogger());

    expect(parser.parse('')).toEqual({ status: 'empty' });
  });

  it('parses whitespace-only input to the empty status too', () => {
    const registry = new CommandRegistry();
    const parser = new CommandParser(registry, createRecordingLogger());

    expect(parser.parse('   ')).toEqual({ status: 'empty' });
  });

  it('answers a nonexistent command, "xxx", with an error that names it', () => {
    const registry = new CommandRegistry();
    const engine = createFakeEngine();
    const parser = new CommandParser(registry, createRecordingLogger());

    parser.execute('player-1', 'xxx', engine);

    expect(engine.sentTo).toHaveLength(1);
    expect(engine.sentTo[0]?.output.type).toBe('error');
    // The word as typed, not the whole sentence: a copy edit to the rest of
    // the message must not break this test.
    expect(engine.sentTo[0]?.output.content).toContain('xxx');
  });

  it('resolves the declared alias "exit" to the quit command', () => {
    const registry = new CommandRegistry();
    const quit = makeCommand('quit', { aliases: ['exit', 'logout'] });
    registry.register(quit);
    const parser = new CommandParser(registry, createRecordingLogger());

    const result = parser.parse('exit');

    expectOk(result);
    expect(result.command).toBe(quit);
  });

  it('resolves the declared alias "l" to the look command', () => {
    const registry = new CommandRegistry();
    const lookCommand = makeCommand('look', { aliases: ['l'] });
    registry.register(lookCommand);
    const parser = new CommandParser(registry, createRecordingLogger());

    const result = parser.parse('l');

    expectOk(result);
    expect(result.command).toBe(lookCommand);
  });

  it('produces no output at all for empty input', () => {
    const registry = new CommandRegistry();
    const engine = createFakeEngine();
    const parser = new CommandParser(registry, createRecordingLogger());

    parser.execute('player-1', '', engine);

    expect(engine.sentTo).toEqual([]);
  });

  it('produces no output at all for whitespace-only input', () => {
    const registry = new CommandRegistry();
    const engine = createFakeEngine();
    const parser = new CommandParser(registry, createRecordingLogger());

    parser.execute('player-1', '   ', engine);

    expect(engine.sentTo).toEqual([]);
  });

  // This is the most important assertion in the file. There is no prefix and
  // no chat fallback (§ CommandParser's own doc comment): input matching no
  // command is always an error, never speech, even though `say` exists in the
  // vocabulary and could plausibly have swallowed it. A `say`-like command is
  // registered here specifically so a regression that added a fallback would
  // have somewhere to route "hello" to — and this asserts it never does.
  it('treats input matching no command as an error, never as chat', () => {
    const registry = new CommandRegistry();
    const say = makeCommand('say', {
      execute(playerId, args, engine) {
        engine.broadcastChat('a-room', {
          from: 'someone',
          message: args.join(' '),
          timestamp: 0,
        });
      },
    });
    registry.register(say);
    const engine = createFakeEngine();
    const parser = new CommandParser(registry, createRecordingLogger());

    parser.execute('player-1', 'hello', engine);

    expect(engine.broadcastChatCalls).toEqual([]);
    expect(engine.sentTo).toHaveLength(1);
    expect(engine.sentTo[0]?.output.type).toBe('error');
    expect(engine.sentTo[0]?.output.content).toContain('hello');
  });
});

// ── The containment (§8.1 in the engine's own terms) ───

describe('containment', () => {
  it('answers the player and logs the command and input when execute throws synchronously', () => {
    const registry = new CommandRegistry();
    registry.register(
      makeCommand('boom', {
        execute: () => {
          throw new Error('kaboom');
        },
      }),
    );
    const engine = createFakeEngine();
    const logger = createRecordingLogger();
    const parser = new CommandParser(registry, logger);

    expect(() => parser.execute('player-1', 'boom now', engine)).not.toThrow();

    expect(engine.sentTo).toHaveLength(1);
    expect(engine.sentTo[0]?.output.type).toBe('error');
    expect(engine.sentTo[0]?.output.content).toContain('boom');

    expect(logger.errorCalls).toHaveLength(1);
    expect(logger.errorCalls[0]?.data?.command).toBe('boom');
    expect(logger.errorCalls[0]?.data?.input).toBe('boom now');
  });

  it('answers the player and logs when an async execute rejects, with no unhandled rejection', async () => {
    const registry = new CommandRegistry();
    registry.register(
      makeCommand('boom', {
        execute: async () => {
          throw new Error('async kaboom');
        },
      }),
    );
    const engine = createFakeEngine();
    const logger = createRecordingLogger();
    const parser = new CommandParser(registry, logger);

    // Armed before the call: an unhandled rejection is asynchronous, so a test
    // that only checked the engine and the logger afterwards could pass while
    // the process was already scheduled to crash.
    let unhandled: unknown;
    const onUnhandledRejection = (reason: unknown): void => {
      unhandled = reason;
    };
    process.once('unhandledRejection', onUnhandledRejection);

    parser.execute('player-1', 'boom now', engine);

    // runCommand attaches .catch() synchronously, but the rejection it handles
    // is only delivered on a later turn of the microtask queue — this is the
    // turn the containment has to have run by, and the turn an unhandled
    // rejection would fire on if nothing had caught it.
    await new Promise((resolve) => setImmediate(resolve));

    process.off('unhandledRejection', onUnhandledRejection);

    expect(unhandled).toBeUndefined();
    expect(engine.sentTo).toHaveLength(1);
    expect(engine.sentTo[0]?.output.type).toBe('error');
    expect(engine.sentTo[0]?.output.content).toContain('boom');

    expect(logger.errorCalls).toHaveLength(1);
    expect(logger.errorCalls[0]?.data?.command).toBe('boom');
    expect(logger.errorCalls[0]?.data?.input).toBe('boom now');
  });
});

// ── CommandRegistry: collisions and replacement ────────

describe('CommandRegistry', () => {
  it('throws when two engine-registered commands claim the same name', () => {
    const registry = new CommandRegistry();
    registry.registerDefaults(makeCommand('ping'));

    expect(() => registry.registerDefaults(makeCommand('ping'))).toThrow();
  });

  it("hands back a commands array the caller can't mutate", () => {
    const registry = new CommandRegistry();
    registry.registerDefaults(makeCommand('help'));

    const commands = registry.getAll();

    expect(() => {
      (commands as ICommandDef[]).push(makeCommand('sneaky'));
    }).toThrow();
    expect(registry.getAll()).toHaveLength(1);
  });

  it('lets a world command replace an engine default, leaving one entry in the listing', () => {
    const registry = new CommandRegistry();
    registry.registerDefaults(makeCommand('help', { aliases: ['h'] }));

    const worldHelp = makeCommand('help', { description: 'The world’s own help.' });
    registry.register(worldHelp);

    const helpEntries = registry.getAll().filter((command) => command.name === 'help');
    expect(helpEntries).toEqual([worldHelp]);
    expect(registry.getSession()).toEqual([]);
    expect(registry.getWorld()).toEqual([worldHelp]);
  });

  it("stops the replaced command's aliases from resolving once a world command replaces it", () => {
    const registry = new CommandRegistry();
    registry.registerDefaults(makeCommand('quit', { aliases: ['exit', 'logout'] }));

    const worldQuit = makeCommand('quit');
    registry.register(worldQuit);

    expect(registry.resolve('quit')).toBe(worldQuit);
    expect(registry.resolve('exit')).toBeUndefined();
    expect(registry.resolve('logout')).toBeUndefined();
  });

  it('throws when two world commands claim the same name', () => {
    const registry = new CommandRegistry();
    registry.register(makeCommand('foo'));

    expect(() => registry.register(makeCommand('foo'))).toThrow();
  });

  it('throws when two world commands claim the same alias', () => {
    const registry = new CommandRegistry();
    registry.register(makeCommand('foo', { aliases: ['f'] }));

    expect(() => registry.register(makeCommand('bar', { aliases: ['f'] }))).toThrow();
  });
});

// ── CommandLoader: startup failures ────────────────────

describe('CommandLoader', () => {
  it('fails to load from a missing commands directory, naming the path it looked for', async () => {
    await withTempDir(async (dir) => {
      const missing = join(dir, 'does-not-exist');
      const registry = new CommandRegistry();
      const loader = new CommandLoader(registry);

      const error = await captureError(loader.loadCommands(missing));

      expect(error.message).toContain(missing);
    });
  });

  it('fails to load a file with no default export, naming the file', async () => {
    await withTempDir(async (dir) => {
      await writeCommandFile(dir, 'broken.ts', 'export const notACommand = 42;\n');
      const registry = new CommandRegistry();
      const loader = new CommandLoader(registry);

      const error = await captureError(loader.loadCommands(dir));

      expect(error.message).toContain(join(dir, 'broken.ts'));
      expect(error.message).toContain('default export');
    });
  });

  it('fails to load a definition with no execute function, naming the command', async () => {
    await withTempDir(async (dir) => {
      await writeCommandFile(
        dir,
        'noexec.ts',
        "export default { name: 'noexec', description: 'No execute.', usage: 'noexec' };\n",
      );
      const registry = new CommandRegistry();
      const loader = new CommandLoader(registry);

      const error = await captureError(loader.loadCommands(dir));

      expect(error.message).toContain('noexec');
      expect(error.message).toContain('execute');
    });
  });

  it('fails to load when two files claim the same word, naming both files', async () => {
    await withTempDir(async (dir) => {
      await writeCommandFile(dir, 'a.ts', commandSource('ping'));
      await writeCommandFile(dir, 'b.ts', commandSource('ping'));
      const registry = new CommandRegistry();
      const loader = new CommandLoader(registry);

      const error = await captureError(loader.loadCommands(dir));

      expect(error.message).toContain('ping');
      expect(error.message).toContain(join(dir, 'a.ts'));
      expect(error.message).toContain(join(dir, 'b.ts'));
    });
  });

  // A name with a space in it would otherwise register, print in help and
  // never match anything the parser produces: the parser reads the first word
  // of a line as the verb, so `go north` as a name is untypeable as itself.
  it('rejects a command name with whitespace in it at load, naming the file', async () => {
    await withTempDir(async (dir) => {
      await writeCommandFile(dir, 'go.ts', commandSource('go north'));
      const registry = new CommandRegistry();
      const loader = new CommandLoader(registry);

      const error = await captureError(loader.loadCommands(dir));

      expect(error.message).toContain(join(dir, 'go.ts'));
      expect(error.message).toContain('go north');
    });
  });

  it('rejects an alias with whitespace in it at load, naming the file', async () => {
    await withTempDir(async (dir) => {
      await writeCommandFile(dir, 'foo.ts', commandSource('foo', ['go north']));
      const registry = new CommandRegistry();
      const loader = new CommandLoader(registry);

      const error = await captureError(loader.loadCommands(dir));

      expect(error.message).toContain(join(dir, 'foo.ts'));
      expect(error.message).toContain('foo');
    });
  });

  // help groups by this exact value and prints it as a heading, so a blank one
  // would otherwise load and print as rows under a heading of nothing.
  it.each([
    ['an empty', "''"],
    ['a whitespace-only', "'   '"],
    ['a non-string', '7'],
  ])('rejects %s category at load, naming the file and the command', async (_label, literal) => {
    await withTempDir(async (dir) => {
      await writeCommandFile(
        dir,
        'wave.ts',
        'export default {\n' +
          "  name: 'wave',\n" +
          "  description: 'Wave.',\n" +
          "  usage: 'wave',\n" +
          `  category: ${literal},\n` +
          '  execute() {},\n' +
          '};\n',
      );
      const registry = new CommandRegistry();
      const loader = new CommandLoader(registry);

      const error = await captureError(loader.loadCommands(dir));

      expect(error.message).toContain(join(dir, 'wave.ts'));
      expect(error.message).toContain('wave');
      expect(error.message).toContain('category');
      expect(registry.resolve('wave')).toBeUndefined();
    });
  });

  it('loads a command that declares a non-empty category, keeping it as written', async () => {
    await withTempDir(async (dir) => {
      await writeCommandFile(
        dir,
        'wave.ts',
        "export default { name: 'wave', description: 'Wave.', usage: 'wave', " +
          "category: 'Social & such', execute() {} };\n",
      );
      const registry = new CommandRegistry();
      const loader = new CommandLoader(registry);

      await loader.loadCommands(dir);

      expect(registry.resolve('wave')?.category).toBe('Social & such');
    });
  });
});

// ── help (engine command): the categorised listing ─────

// The listing exactly as a player receives it: help run against a real
// registry, with the engine's three registered first the way the GameEngine
// constructor does it, and the world's afterwards.
function listingFor(world: readonly ICommandDef[]): string {
  const registry = new CommandRegistry();
  const help = createHelp(registry);
  registry.registerDefaults(
    help,
    makeCommand('who', { description: 'List everyone connected.' }),
    makeCommand('quit', { description: 'Leave.' }),
  );
  registry.register(...world);

  const engine = createFakeEngine();
  help.execute('player-1', [], engine);

  expect(engine.sentTo).toHaveLength(1);
  expect(engine.sentTo[0]?.output.type).toBe('info');
  return engine.sentTo[0]?.output.content ?? '';
}

const RULE_LINE = /^\u2500+$/;

// A heading is the line directly above a rule, which is the one thing that
// tells it apart from a row or the footer.
function headingsOf(listing: string): string[] {
  const lines = listing.split('\n');
  return lines.filter((_line, index) => RULE_LINE.test(lines[index + 1] ?? ''));
}

// The command names under one heading occurrence, read back out of the rows.
// `occurrence` picks between two sections that share a heading.
function sectionRows(listing: string, heading: string, occurrence = 0): string[] {
  const lines = listing.split('\n');
  const starts = lines.flatMap((line, index) =>
    line === heading && RULE_LINE.test(lines[index + 1] ?? '') ? [index + 2] : [],
  );
  const start = starts[occurrence];
  if (start === undefined) {
    throw new Error(`No section '${heading}' (occurrence ${occurrence}) in:\n${listing}`);
  }
  const rows: string[] = [];
  for (let index = start; index < lines.length && (lines[index] ?? '') !== ''; index += 1) {
    rows.push(lines[index] ?? '');
  }
  return rows;
}

describe('help listing', () => {
  it('prints session first, then world categories by first appearance, then Other', () => {
    const listing = listingFor([
      makeCommand('alpha', { category: 'Movement' }),
      makeCommand('bravo'),
      makeCommand('charlie', { category: 'Combat & items' }),
      makeCommand('delta', { category: 'Movement' }),
      makeCommand('echo', { category: 'Session' }),
    ]);

    expect(headingsOf(listing)).toEqual(['SESSION', 'MOVEMENT', 'COMBAT & ITEMS', 'SESSION', 'OTHER']);
    // A later command joins the section its category first opened, in
    // registration order, rather than opening a second one.
    expect(sectionRows(listing, 'MOVEMENT').map((row) => row.trim().split(/\s+/)[0])).toEqual([
      'alpha',
      'delta',
    ]);
  });

  it('keeps the engine commands alone in the first section, even beside a world category named Session', () => {
    const listing = listingFor([makeCommand('echo', { category: 'Session' })]);

    const engineRows = sectionRows(listing, 'SESSION', 0).map((row) => row.trim().split(/\s+/)[0]);
    const worldRows = sectionRows(listing, 'SESSION', 1).map((row) => row.trim().split(/\s+/)[0]);

    expect(headingsOf(listing)[0]).toBe('SESSION');
    expect(engineRows).toEqual(['help', 'who', 'quit']);
    expect(worldRows).toEqual(['echo']);
  });

  it('lists uncategorised world commands under Other, last', () => {
    const listing = listingFor([
      makeCommand('alpha'),
      makeCommand('bravo', { category: 'Movement' }),
      makeCommand('charlie'),
    ]);

    expect(headingsOf(listing).at(-1)).toBe('OTHER');
    expect(sectionRows(listing, 'OTHER').map((row) => row.trim().split(/\s+/)[0])).toEqual([
      'alpha',
      'charlie',
    ]);
  });

  it('prints no Other section when every world command is categorised', () => {
    const listing = listingFor([
      makeCommand('alpha', { category: 'Movement' }),
      makeCommand('bravo', { category: 'Social' }),
    ]);

    expect(headingsOf(listing)).toEqual(['SESSION', 'MOVEMENT', 'SOCIAL']);
    expect(listing).not.toMatch(/^OTHER$/m);
  });

  it('starts every description in the same column, across every section', () => {
    const world = [
      makeCommand('go', { usage: 'go <direction>', category: 'Movement' }),
      makeCommand('n', { usage: 'n', category: 'Movement' }),
      makeCommand('tell', { usage: 'tell <name> <message>', category: 'Social' }),
      makeCommand('dance', { usage: 'dance' }),
    ];
    const listing = listingFor(world);
    const lines = listing.split('\n');
    const widestUsage = 'tell <name> <message>'.length;

    // Every row in the listing, session ones included: a usage is single-spaced
    // words, so the first run of two or more spaces is the gap before the
    // description, wherever it falls.
    const rows = lines.filter((line) => line.startsWith('  '));
    const columns = rows.map((row) => /^ {2}\S+(?: \S+)* {2,}/.exec(row)?.[0].length);

    expect(rows).toHaveLength(3 + world.length);
    for (const command of world) {
      expect(rows.some((row) => row.startsWith(`  ${command.usage} `))).toBe(true);
    }
    expect(new Set(columns)).toEqual(new Set([2 + widestUsage + 2]));
  });

  it('prints the whole table in the stated shape', () => {
    const listing = listingFor([
      makeCommand('go', { usage: 'go <direction>', description: 'Walk.', category: 'World & movement' }),
      makeCommand('dance', { description: 'Dance.' }),
    ]);

    // The widest line is the help row: two spaces, 14 columns of usage, two
    // spaces, 43 of description.
    const rule = '\u2500'.repeat(61);
    expect(listing).toBe(
      [
        'SESSION',
        rule,
        '  help [command]  List every command, or explain one of them.',
        '  who             List everyone connected.',
        '  quit            Leave.',
        '',
        'WORLD & MOVEMENT',
        rule,
        '  go <direction>  Walk.',
        '',
        'OTHER',
        rule,
        '  dance           Dance.',
        '',
        'Type help <command> for the detail of one.',
      ].join('\n'),
    );
  });

  // The shipped world, read the way the engine reads it: every command it
  // authors carries a heading, so a player never meets a demo verb filed under
  // Other, and the headings come out in the order their first files sort in.
  it('files every demo command under a category', async () => {
    const registry = new CommandRegistry();
    const help = createHelp(registry);
    registry.registerDefaults(help);
    await new CommandLoader(registry).loadCommands(join(import.meta.dirname, '..', 'game', 'commands'));
    const engine = createFakeEngine();

    help.execute('player-1', [], engine);

    expect(registry.getWorld().filter((command) => command.category === undefined)).toEqual([]);
    expect(headingsOf(engine.sentTo[0]?.output.content ?? '')).toEqual([
      'SESSION',
      'PARTY',
      'COMBAT & ITEMS',
      'CHARACTER & TRADE',
      'WORLD & MOVEMENT',
      'SOCIAL',
    ]);
  });
});

// ── look (world command): the detail/description fallback ─

describe('look', () => {
  it('falls back from detail to description for a room that declares only the short line', () => {
    const engine = createFakeEngine({
      getPlayerRoomId: () => 'cave',
      getRoom: (roomId) =>
        roomId === 'cave'
          ? {
              id: 'cave',
              name: 'Cave',
              exits: [],
              players: [],
              npcs: [],
              enemies: [],
              items: [],
              description: 'A damp, dark cave.',
            }
          : undefined,
    });

    look.execute('player-1', [], engine);

    expect(engine.sentTo).toHaveLength(1);
    expect(engine.sentTo[0]?.output.content).toContain('A damp, dark cave.');
  });
});

// ── say, over the wire: the one criterion that earns a real engine ────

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

// Not a fake IEngineAPI here on purpose: "two clients see the same say" is a
// claim about broadcast reaching two sockets, which only a real engine and
// real connections can prove. tests/multiplayer.test.ts already owns the
// over-the-wire surface; this is the one command test that has to join it.
describe('say over the wire', () => {
  const silentLogger: ILogger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  };

  // The repository's own game/, never a fixture: this suite authors no world
  // of its own, and the real one already ships `say` and exactly one room
  // marked start: true. Anchored to the module, not the working directory,
  // the same reasoning tests/multiplayer.test.ts gives for its own gamePath.
  const gamePath = join(import.meta.dirname, '..', 'game');

  let engine: GameEngine;
  let port: number;
  // Held so start() can be asked which port it actually bound: a port
  // belongs to the transport that opened it, not to the engine handed one.
  let transport: SocketIOTransport;
  const sockets: Socket[] = [];

  beforeAll(async () => {
    transport = new SocketIOTransport({ port: 0 });
    engine = new GameEngine({
      name: 'Commands Test World',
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
    for (const socket of sockets) {
      socket.close();
    }
    await engine.stop();
  });

  // reconnection: false is what lets the suite exit on its own, the same
  // reasoning tests/multiplayer.test.ts gives: without it, closing the server
  // at the end leaves reconnection timers running past the last test.
  function openClient(): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const socket: Socket = ioClient(`http://localhost:${port}`, {
        reconnection: false,
        transports: ['websocket'],
      });
      sockets.push(socket);
      socket.once('connect', () => resolve(socket));
      socket.once('connect_error', (error: Error) => reject(error));
    });
  }

  function loginAs(socket: Socket, username: string): Promise<string> {
    return new Promise((resolve) => {
      socket.once('game:welcome', (payload: WelcomePayload) => resolve(payload.playerId));
      socket.emit('player:join', { username, protocol: PROTOCOL_VERSION });
    });
  }

  it('reaches both clients standing in the same room', async () => {
    const alice = await openClient();
    const bob = await openClient();

    await loginAs(alice, 'CmdAlice');
    await loginAs(bob, 'CmdBob');

    const aliceHeard = new Promise<ChatMessage>((resolve) => {
      alice.once('room:chat', resolve);
    });
    const bobHeard = new Promise<ChatMessage>((resolve) => {
      bob.once('room:chat', resolve);
    });

    alice.emit('player:command', { input: 'say hello everyone' });

    const [aliceMessage, bobMessage] = await Promise.all([aliceHeard, bobHeard]);

    expect(aliceMessage).toEqual(bobMessage);
    expect(aliceMessage.message).toBe('hello everyone');
    expect(aliceMessage.from).toBe('CmdAlice');
  });
});
