import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers';

import { afterEach, describe, expect, it } from 'vitest';

// Straight from source by relative .ts path, the way every other suite in this
// repository imports the engine, so this file never depends on a build.
import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type { ServerMessage } from '../packages/server/src/net/transport.ts';
// Every engine here gets an in-memory database: isolation with nothing on
// disk, the same way port: 0 gets an isolated port. Nothing here ever reaches
// the project's own data/.
import { makeSqliteStores } from '../storage/src/index.ts';
import { MemoryTransport } from '../transports/memory/index.ts';
import type { IMemoryClient } from '../transports/memory/index.ts';

// One macrotask: the join is async (it waits on the store), and a setImmediate
// callback runs after the microtask queue it settles on has drained.
function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

interface LogEntry {
  readonly message: string;
  readonly context: unknown;
}

interface RecordingLogger extends ILogger {
  readonly errors: LogEntry[];
}

function makeLogger(): RecordingLogger {
  const errors: LogEntry[] = [];
  return {
    errors,
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: (message: string, context?: unknown) => {
      errors.push({ message, context });
    },
  };
}

// A world of one room. Its onEnter tells the arriving player so, which is what
// lets every test below read the order of the two hooks off what the client
// received instead of off a shared variable: a fixture file is a module of its
// own, and the only channel it has to the test is the socket.
const HUB_ROOM_SOURCE = `
export default {
  id: 'hub',
  name: 'Hub',
  start: true,
  exits: {},
  onEnter(playerId, engine) {
    const seen = engine.getPlayerValue(playerId, 'seen-by-join');
    engine.sendTo(playerId, { type: 'system', content: 'enter:' + String(seen) });
  },
};
`;

// A command that answers, so a test can prove a player is still able to act
// after a hook failed.
const PING_COMMAND_SOURCE = `
export default {
  name: 'ping',
  description: 'Answers.',
  usage: 'ping',
  execute(playerId, _args, engine) {
    engine.sendTo(playerId, { type: 'system', content: 'pong' });
  },
};
`;

type WorldFileName = 'world.ts' | 'world.js';

interface Fixture {
  readonly dir: string;
  // Writes the world file under the given name and returns its full path.
  writeWorld(name: WorldFileName, source: string): Promise<string>;
}

const directories: string[] = [];

// A fresh directory per test and therefore a fresh file path per test, which
// matters: Node caches an import by URL, so a second test writing a different
// world.ts to a path an earlier test already imported would silently get the
// earlier module back.
async function makeFixture(): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), 'mudloom-world-hooks-'));
  directories.push(dir);
  await mkdir(join(dir, 'rooms'));
  await mkdir(join(dir, 'commands'));
  await writeFile(join(dir, 'rooms', 'hub.ts'), HUB_ROOM_SOURCE, 'utf8');
  await writeFile(join(dir, 'commands', 'ping.ts'), PING_COMMAND_SOURCE, 'utf8');
  return {
    dir,
    writeWorld: async (name, source) => {
      const file = join(dir, name);
      await writeFile(file, source, 'utf8');
      return file;
    },
  };
}

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown): void => {
  unhandled.push(reason);
};

interface Running {
  readonly engine: GameEngine;
  readonly logger: RecordingLogger;
  join(username: string, resumeId?: string): Promise<IMemoryClient>;
}

const stoppers: (() => Promise<void>)[] = [];

afterEach(async () => {
  // Every engine stopped and every client closed, even after a failed
  // assertion: a suite that hangs here is something holding the event loop.
  for (const stop of stoppers.splice(0)) {
    await stop();
  }
  for (const dir of directories.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
  process.off('unhandledRejection', onUnhandled);
  unhandled.length = 0;
});

function build(fixture: Fixture): { engine: GameEngine; logger: RecordingLogger; transport: MemoryTransport } {
  const logger = makeLogger();
  const transport = new MemoryTransport();
  const engine = new GameEngine({
    name: 'World Hooks Test World',
    gamePath: fixture.dir,
    logger,
    stores: makeSqliteStores({ dbPath: ':memory:', logger }),
    transports: [transport],
  });
  return { engine, logger, transport };
}

async function run(fixture: Fixture): Promise<Running> {
  process.on('unhandledRejection', onUnhandled);
  const { engine, logger, transport } = build(fixture);
  const clients: IMemoryClient[] = [];
  stoppers.push(async () => {
    for (const client of clients) {
      client.close();
    }
    await engine.stop();
  });
  await engine.loadWorld();
  await engine.start();

  return {
    engine,
    logger,
    join: async (username, resumeId) => {
      const client = transport.connect();
      clients.push(client);
      client.send(
        resumeId === undefined
          ? { type: 'player:join', username }
          : { type: 'player:join', username, resumeId },
      );
      await settle();
      return client;
    },
  };
}

function loadError(fixture: Fixture): Promise<unknown> {
  const { engine } = build(fixture);
  return engine.loadWorld().then(
    () => undefined,
    (error: unknown) => error,
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function contents(client: IMemoryClient): string[] {
  return client.received.flatMap((message: ServerMessage) =>
    message.type === 'game:output' ? [message.data.content] : [],
  );
}

function welcomeId(client: IMemoryClient): string {
  const welcome = client.received.find((message) => message.type === 'game:welcome');
  if (welcome === undefined || welcome.type !== 'game:welcome') {
    throw new Error('Expected a game:welcome.');
  }
  return welcome.data.playerId;
}

const JOIN_MARK = `engine.sendTo(playerId, { type: 'system', content: 'join' });`;

describe('loading a world definition', () => {
  it('boots a world with no world file', async () => {
    const fixture = await makeFixture();
    const { engine } = await run(fixture);
    expect(engine).toBeDefined();
  });

  it.each<WorldFileName>(['world.ts', 'world.js'])('loads %s and runs its hook', async (name) => {
    const fixture = await makeFixture();
    await fixture.writeWorld(name, `export default { onPlayerJoin(playerId, engine) { ${JOIN_MARK} } };`);
    const { join } = await run(fixture);

    const client = await join('Ada');
    expect(contents(client)).toContain('join');
  });

  it('accepts a world that declares nothing, with an empty object or onPlayerJoin: undefined', async () => {
    for (const body of ['{}', '{ onPlayerJoin: undefined }']) {
      const fixture = await makeFixture();
      await fixture.writeWorld('world.ts', `export default ${body};`);
      const { join } = await run(fixture);
      const client = await join('Ada');
      expect(contents(client)).toEqual(['enter:undefined']);
    }
  });

  it('throws naming both files when world.ts and world.js are both present', async () => {
    const fixture = await makeFixture();
    const ts = await fixture.writeWorld('world.ts', 'export default {};');
    const js = await fixture.writeWorld('world.js', 'export default {};');

    const message = messageOf(await loadError(fixture));
    expect(message).toContain(ts);
    expect(message).toContain(js);
  });

  const malformed: [string, string][] = [
    ['has no default export', 'export const world = {};'],
    ['default-exports null', 'export default null;'],
    ['default-exports an array', 'export default [];'],
    ['default-exports a number', 'export default 42;'],
    ['default-exports a class instance', 'class World {}\nexport default new World();'],
    ['has an onPlayerJoin that is not a function', "export default { onPlayerJoin: 'nope' };"],
    ['fails to import', "throw new Error('broken at import');"],
  ];

  it.each(malformed)('throws at load, naming the file, when the world file %s', async (_label, source) => {
    const fixture = await makeFixture();
    const file = await fixture.writeWorld('world.ts', source);

    const error = await loadError(fixture);
    expect(error).toBeInstanceOf(Error);
    expect(messageOf(error)).toContain(file);
  });

  it('names a world.js that is malformed by its own path', async () => {
    const fixture = await makeFixture();
    const file = await fixture.writeWorld('world.js', 'export default 7;');

    expect(messageOf(await loadError(fixture))).toContain(file);
  });
});

describe('onPlayerJoin', () => {
  it('runs once for a new player', async () => {
    const fixture = await makeFixture();
    await fixture.writeWorld('world.ts', `export default { onPlayerJoin(playerId, engine) { ${JOIN_MARK} } };`);
    const { join } = await run(fixture);

    const client = await join('Ada');
    expect(contents(client).filter((line) => line === 'join')).toHaveLength(1);
  });

  it('runs again for a returning player who left and came back', async () => {
    const fixture = await makeFixture();
    await fixture.writeWorld('world.ts', `export default { onPlayerJoin(playerId, engine) { ${JOIN_MARK} } };`);
    const { join } = await run(fixture);

    const first = await join('Ada');
    first.close();
    await settle();
    const second = await join('Ada');

    // The same player coming back, so the second run is not a new character's.
    expect(welcomeId(second)).toBe(welcomeId(first));
    expect(contents(first).filter((line) => line === 'join')).toHaveLength(1);
    expect(contents(second).filter((line) => line === 'join')).toHaveLength(1);
  });

  it('does not run on a takeover of a live session', async () => {
    const fixture = await makeFixture();
    await fixture.writeWorld('world.ts', `export default { onPlayerJoin(playerId, engine) { ${JOIN_MARK} } };`);
    const { join } = await run(fixture);

    const original = await join('Ada');
    const resumed = await join('Ada', welcomeId(original));

    expect(welcomeId(resumed)).toBe(welcomeId(original));
    expect(contents(original).filter((line) => line === 'join')).toHaveLength(1);
    expect(contents(resumed)).not.toContain('join');
  });

  it('runs before the arrival room onEnter, and onEnter reads what the hook set', async () => {
    const fixture = await makeFixture();
    await fixture.writeWorld(
      'world.ts',
      `export default {
        onPlayerJoin(playerId, engine) {
          engine.setPlayerValue(playerId, 'seen-by-join', 'initialised');
          ${JOIN_MARK}
        },
      };`,
    );
    const { join } = await run(fixture);

    const client = await join('Ada');
    expect(contents(client)).toEqual(['join', 'enter:initialised']);
  });

  it('leaves the player joined and able to act when the hook throws, logging where it failed', async () => {
    const fixture = await makeFixture();
    const file = await fixture.writeWorld(
      'world.ts',
      "export default { onPlayerJoin() { throw new Error('hook exploded'); } };",
    );
    const { join, logger } = await run(fixture);

    const client = await join('Ada');
    client.send({ type: 'player:command', input: 'ping' });
    await settle();

    expect(contents(client)).toEqual(['enter:undefined', 'pong']);
    expect(logger.errors).toHaveLength(1);
    expect(logger.errors[0]?.context).toMatchObject({
      entity: 'World',
      hook: 'onPlayerJoin',
      id: file,
    });
  });

  it('contains an async hook that rejects: player joined, failure logged, no unhandled rejection', async () => {
    const fixture = await makeFixture();
    const file = await fixture.writeWorld(
      'world.ts',
      "export default { async onPlayerJoin() { throw new Error('async exploded'); } };",
    );
    const { join, logger } = await run(fixture);

    const client = await join('Ada');
    client.send({ type: 'player:command', input: 'ping' });
    await settle();
    await settle();

    expect(contents(client)).toEqual(['enter:undefined', 'pong']);
    expect(logger.errors).toHaveLength(1);
    expect(logger.errors[0]?.context).toMatchObject({
      entity: 'World',
      hook: 'onPlayerJoin',
      id: file,
    });
    expect(unhandled).toEqual([]);
  });

  it('skips the room onEnter when the hook ends the session through the quit command', async () => {
    const fixture = await makeFixture();
    await fixture.writeWorld(
      'world.ts',
      `export default {
        onPlayerJoin(playerId, engine) {
          const quit = engine.getCommands().find((command) => command.name === 'quit');
          quit.execute(playerId, [], engine);
        },
      };`,
    );
    const { join, logger } = await run(fixture);

    const client = await join('Ada');
    await settle();

    expect(contents(client)).toContain('Goodbye.');
    expect(contents(client).some((line) => line.startsWith('enter:'))).toBe(false);
    expect(logger.errors).toEqual([]);
  });
});
