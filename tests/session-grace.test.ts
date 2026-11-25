import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { setImmediate, setTimeout } from 'node:timers';

import { afterEach, describe, expect, it } from 'vitest';

import type { IStat } from '@mudloom/shared';

// Straight from source by relative .ts path, the way every other suite in this
// repository imports the engine, so this file never depends on a build.
import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { GameEngineConfig } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type {
  IPlayerConnection,
  ITransport,
  ITransportHost,
  ServerMessage,
} from '../packages/server/src/net/transport.ts';
import type { IPlayerStore, IStores } from '../packages/server/src/persistence/stores.ts';
// Every engine here gets an in-memory database unless it has to be restarted:
// an in-memory database dies with the connection that opened it. Nothing here
// ever reaches the project's own data/.
import { makeSqliteStores } from '../storage/src/index.ts';
import { MemoryTransport } from '../transports/memory/index.ts';
import type { IMemoryClient } from '../transports/memory/index.ts';

// Short enough that a suite of waits stays quick, long enough that the timer
// callback is not racing the test body on every turn.
const PULSE_MS = 5;

// A hold long enough that a test acting straight after a drop is nowhere near
// its end, however slow the machine. Counted in pulses and not in time, and an
// interval does not catch up after a stall, so a stalled run delays expiry
// rather than hurrying it.
const LONG_GRACE = 40;

// Short, for the tests whose subject is the expiry itself.
const SHORT_GRACE = 3;

const DEADLINE_MS = 3000;

const silentLogger: ILogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

// Waits on an observed condition and gives up at a deadline, so a regression
// shows up as a failure that names what never happened rather than as a suite
// that hangs.
async function waitFor(what: string, condition: () => boolean): Promise<void> {
  const deadline = Date.now() + DEADLINE_MS;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${what}.`);
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 1);
    });
  }
}

// What a test has to say about the absence of an event: first wait for a later
// pulse that could have produced it, then look.
async function waitForPulse(engine: GameEngine, pulse: number): Promise<void> {
  await waitFor(`pulse ${pulse}`, () => engine.getPulseCount() >= pulse);
}

// A fixture module is a file of its own, and the only channels it has to the
// test are the sockets and the values it writes. The leave hook is the subject
// of most of what follows, so it reports itself both ways: a counter value on
// the leaver, which survives in the store, and a line to whoever is still in
// the room.
const HUB_ROOM_SOURCE = `
export default {
  id: 'hub',
  name: 'Hub',
  start: true,
  exits: {},
  onLeave(playerId, engine) {
    const name = engine.getPlayer(playerId)?.username ?? 'unknown';
    if (name === 'Boom') {
      throw new Error('onLeave failed on purpose');
    }
    const leaves = engine.getPlayerValue(playerId, 'leaves');
    engine.setPlayerValue(playerId, 'leaves', (typeof leaves === 'number' ? leaves : 0) + 1);
    engine.sendTo(playerId, { type: 'system', content: 'farewell' });
    engine.broadcastToRoom('hub', { type: 'system', content: 'left:' + name });
  },
};
`;

const SWORD_SOURCE = `
export default {
  id: 'sword',
  name: 'Sword',
  description: 'A plain sword.',
  spawn: ['hub'],
};
`;

const WORLD_SOURCE = `
export default {
  onPlayerJoin(playerId, engine) {
    const name = engine.getPlayer(playerId)?.username ?? 'unknown';
    engine.broadcastToRoom('hub', { type: 'system', content: 'joined-hook:' + name });
  },
};
`;

// Gives the player something of each kind a resumed session has to keep.
const ARM_COMMAND_SOURCE = `
export default {
  name: 'arm',
  description: 'Takes the sword and sets a value and a stat.',
  usage: 'arm',
  execute(playerId, _args, engine) {
    engine.takeItem(playerId, 'sword');
    engine.setPlayerValue(playerId, 'mood', 'cheerful');
    engine.setPlayerStats(playerId, [{ id: 'hp', label: 'Health', value: 7, max: 10 }]);
  },
};
`;

const MOOD_COMMAND_SOURCE = `
export default {
  name: 'mood',
  description: 'Reports the mood value.',
  usage: 'mood',
  execute(playerId, _args, engine) {
    engine.sendTo(playerId, { type: 'system', content: 'mood:' + String(engine.getPlayerValue(playerId, 'mood')) });
  },
};
`;

const LEAVES_COMMAND_SOURCE = `
export default {
  name: 'leaves',
  description: 'Reports how many times the leave hook ran for this player.',
  usage: 'leaves',
  execute(playerId, _args, engine) {
    engine.sendTo(playerId, { type: 'system', content: 'leaves:' + String(engine.getPlayerValue(playerId, 'leaves')) });
  },
};
`;

const directories: string[] = [];

// A fresh directory per test: Node caches an import by URL, so a second test
// writing different modules to a path an earlier one imported would silently
// get the earlier module back.
async function makeWorldDir(): Promise<string> {
  const dir = await mkdtemp(joinPath(tmpdir(), 'mudloom-session-grace-'));
  directories.push(dir);
  await mkdir(joinPath(dir, 'rooms'));
  await mkdir(joinPath(dir, 'commands'));
  await mkdir(joinPath(dir, 'items'));
  await writeFile(joinPath(dir, 'rooms', 'hub.ts'), HUB_ROOM_SOURCE, 'utf8');
  await writeFile(joinPath(dir, 'items', 'sword.ts'), SWORD_SOURCE, 'utf8');
  await writeFile(joinPath(dir, 'world.ts'), WORLD_SOURCE, 'utf8');
  await writeFile(joinPath(dir, 'commands', 'arm.ts'), ARM_COMMAND_SOURCE, 'utf8');
  await writeFile(joinPath(dir, 'commands', 'mood.ts'), MOOD_COMMAND_SOURCE, 'utf8');
  await writeFile(joinPath(dir, 'commands', 'leaves.ts'), LEAVES_COMMAND_SOURCE, 'utf8');
  return dir;
}

// Delegates everything and records which players were touched, which is how a
// test sees last_seen_at being written without reading a database.
function withTouchLog(stores: IStores, touched: string[]): IStores {
  const players: IPlayerStore = {
    listAll: () => stores.players.listAll(),
    findByUsername: (username) => stores.players.findByUsername(username),
    create: (player) => stores.players.create(player),
    setRoom: (playerId, roomId) => stores.players.setRoom(playerId, roomId),
    touch: async (playerId) => {
      await stores.players.touch(playerId);
      touched.push(playerId);
    },
    listValues: () => stores.players.listValues(),
    setValue: (playerId, key, value) => stores.players.setValue(playerId, key, value),
  };

  return {
    players,
    items: stores.items,
    open: () => stores.open(),
    close: () => stores.close(),
  };
}

interface RigOptions {
  // Left out on purpose in some tests: the default is part of what is tested.
  grace?: number;
  // A file for the tests that restart; everything else is in memory.
  dbPath?: string;
}

interface Rig {
  readonly engine: GameEngine;
  readonly transport: MemoryTransport;
  // Every player id the store was asked to touch, in order.
  readonly touched: readonly string[];
  readonly dir: string;
  join(username: string, resumeId?: string): Promise<IMemoryClient>;
}

const stoppers: (() => Promise<void>)[] = [];

afterEach(async () => {
  // Every client closed and every engine stopped, even after a failed
  // assertion: a suite that hangs here is something holding the event loop.
  for (const stop of stoppers.splice(0)) {
    await stop();
  }
  for (const dir of directories.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeRig(options: RigOptions = {}): Promise<Rig> {
  const dir = await makeWorldDir();
  const touched: string[] = [];
  const transport = new MemoryTransport();
  const stores = withTouchLog(
    makeSqliteStores({
      dbPath: options.dbPath ?? ':memory:',
      logger: silentLogger,
    }),
    touched,
  );
  const config: GameEngineConfig = {
    name: 'Session Grace Test World',
    gamePath: dir,
    logger: silentLogger,
    stores,
    transports: [transport],
    pulseMs: PULSE_MS,
  };
  // Spread only when given: an explicit undefined is not a missing key under
  // exactOptionalPropertyTypes, and a missing key is what leaving the option
  // out means.
  const engine = new GameEngine(
    options.grace === undefined ? config : { ...config, reconnectGracePulses: options.grace },
  );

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
    transport,
    touched,
    dir,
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

function outputs(client: IMemoryClient): string[] {
  return client.received.flatMap((message: ServerMessage) =>
    message.type === 'game:output' ? [message.data.content] : [],
  );
}

function count(client: IMemoryClient, type: ServerMessage['type']): number {
  return client.received.filter((message) => message.type === type).length;
}

function countOutput(client: IMemoryClient, content: string): number {
  return outputs(client).filter((line) => line === content).length;
}

function playerIdOf(client: IMemoryClient): string {
  const welcome = client.received.find((message) => message.type === 'game:welcome');
  if (welcome === undefined || welcome.type !== 'game:welcome') {
    throw new Error('Expected a game:welcome.');
  }
  return welcome.data.playerId;
}

function rejectionOf(client: IMemoryClient): string | undefined {
  const rejected = client.received.find((message) => message.type === 'game:rejected');
  return rejected !== undefined && rejected.type === 'game:rejected'
    ? rejected.data.reason
    : undefined;
}

function isOnline(engine: GameEngine, username: string): boolean {
  return engine.getPlayers().some((player) => player.username === username);
}

// Drops a connection the way a network does: without a quit, and with the
// session left for the engine to decide about.
function drop(client: IMemoryClient): void {
  client.close();
}

describe('a held session', () => {
  it('stays in the room, in who and in getPlayers, and the room is told nothing', async () => {
    const { engine, join } = await makeRig({ grace: LONG_GRACE });
    const observer = await join('Bea');
    const ada = await join('Ada');
    const adaId = playerIdOf(ada);

    drop(ada);
    await waitForPulse(engine, engine.getPulseCount() + 3);

    expect(
      engine
        .getPlayers()
        .map((player) => player.username)
        .sort(),
    ).toEqual(['Ada', 'Bea']);
    expect(engine.getPlayerRoomId(adaId)).toBe('hub');
    expect(
      engine
        .getRoom('hub')
        ?.players.map((player) => player.username)
        .sort(),
    ).toEqual(['Ada', 'Bea']);

    observer.send({ type: 'player:command', input: 'who' });
    const who = outputs(observer).at(-1) ?? '';
    expect(who).toContain('Online (2):');
    expect(who).toContain('Ada');

    expect(count(observer, 'room:playerLeft')).toBe(0);
    expect(countOutput(observer, 'left:Ada')).toBe(0);
  });

  it('runs no hook and sends no notice when the connection drops', async () => {
    const { engine, join } = await makeRig({ grace: LONG_GRACE });
    const observer = await join('Bea');
    const ada = await join('Ada');
    const before = observer.received.length;

    drop(ada);
    await waitForPulse(engine, engine.getPulseCount() + 2);

    expect(observer.received.slice(before)).toEqual([]);
  });
});

describe('an expiring hold', () => {
  it('runs onLeave once, broadcasts once, frees the name and writes last_seen_at', async () => {
    const { engine, join, touched } = await makeRig({ grace: SHORT_GRACE });
    const observer = await join('Bea');
    const ada = await join('Ada');
    const adaId = playerIdOf(ada);
    const touchesBefore = touched.filter((id) => id === adaId).length;

    drop(ada);
    await waitFor('Ada to expire', () => !isOnline(engine, 'Ada'));
    // Later pulses are where a second teardown would show up.
    await waitForPulse(engine, engine.getPulseCount() + 3);

    expect(countOutput(observer, 'left:Ada')).toBe(1);
    expect(count(observer, 'room:playerLeft')).toBe(1);
    expect(engine.getPlayers().map((player) => player.username)).toEqual(['Bea']);
    expect(engine.getPlayer(adaId)).toBeUndefined();
    expect(engine.getRoom('hub')?.players.map((player) => player.username)).toEqual(['Bea']);

    await waitFor(
      'last_seen_at to be written',
      () => touched.filter((id) => id === adaId).length > touchesBefore,
    );

    // The name is free again: a plain join is welcomed, not refused.
    const again = await join('Ada');
    expect(rejectionOf(again)).toBeUndefined();
    expect(count(again, 'game:welcome')).toBe(1);
  });
});

describe('resuming a held session', () => {
  it('reseats the player without a notice or a hook, keeping what they carry', async () => {
    const { engine, join } = await makeRig({ grace: LONG_GRACE });
    const observer = await join('Bea');
    const ada = await join('Ada');
    const adaId = playerIdOf(ada);
    ada.send({ type: 'player:command', input: 'arm' });
    const stat: IStat = { id: 'hp', label: 'Health', value: 7, max: 10 };

    drop(ada);
    await waitForPulse(engine, engine.getPulseCount() + 1);
    const before = observer.received.length;
    const resumed = await join('Ada', adaId);

    expect(playerIdOf(resumed)).toBe(adaId);
    expect(count(resumed, 'game:welcome')).toBe(1);
    expect(rejectionOf(resumed)).toBeUndefined();

    const inventory = resumed.received.find((message) => message.type === 'inventory:update');
    expect(
      inventory?.type === 'inventory:update' ? inventory.data.map((item) => item.protoId) : [],
    ).toEqual(['sword']);
    const stats = resumed.received.find((message) => message.type === 'player:stats');
    expect(stats?.type === 'player:stats' ? stats.data : []).toEqual([stat]);

    resumed.send({ type: 'player:command', input: 'mood' });
    resumed.send({ type: 'player:command', input: 'leaves' });
    expect(outputs(resumed)).toContain('mood:cheerful');
    expect(outputs(resumed)).toContain('leaves:undefined');

    // Neither a leave nor a join, for the room or for the world.
    expect(observer.received.slice(before)).toEqual([]);
    expect(countOutput(observer, 'joined-hook:Ada')).toBe(1);
    expect(countOutput(observer, 'left:Ada')).toBe(0);
    expect(engine.getInventory(adaId)?.map((item) => item.protoId)).toEqual(['sword']);
  });

  it('is not undone later by the hold it replaced', async () => {
    const { engine, join } = await makeRig({ grace: LONG_GRACE });
    const observer = await join('Bea');
    const ada = await join('Ada');
    const adaId = playerIdOf(ada);

    drop(ada);
    const expiry = engine.getPulseCount() + LONG_GRACE;
    await join('Ada', adaId);
    await waitForPulse(engine, expiry + 2);

    expect(isOnline(engine, 'Ada')).toBe(true);
    expect(countOutput(observer, 'left:Ada')).toBe(0);
    expect(count(observer, 'room:playerLeft')).toBe(0);
  });

  it('gives a session that drops again a fresh hold', async () => {
    const grace = 20;
    const { engine, join } = await makeRig({ grace });
    const observer = await join('Bea');
    const ada = await join('Ada');
    const adaId = playerIdOf(ada);

    drop(ada);
    const firstExpiry = engine.getPulseCount() + grace;
    // Well into the first hold, so the second one ends clearly later than it.
    await waitForPulse(engine, engine.getPulseCount() + 10);
    const resumed = await join('Ada', adaId);
    drop(resumed);

    await waitForPulse(engine, firstExpiry + 1);
    expect(isOnline(engine, 'Ada')).toBe(true);
    expect(countOutput(observer, 'left:Ada')).toBe(0);

    await waitFor('the second hold to expire', () => !isOnline(engine, 'Ada'));
    await waitForPulse(engine, engine.getPulseCount() + 3);
    expect(countOutput(observer, 'left:Ada')).toBe(1);
    expect(count(observer, 'room:playerLeft')).toBe(1);
  });
});

function welcomeMessageOf(client: IMemoryClient): string {
  const welcome = client.received.find((message) => message.type === 'game:welcome');
  if (welcome === undefined || welcome.type !== 'game:welcome') {
    throw new Error('Expected a game:welcome.');
  }
  return welcome.data.message ?? '';
}

describe('reclaiming a held session by name', () => {
  it('hands a held player back to a join with the name alone, keeping everything they carry', async () => {
    const { engine, join } = await makeRig({ grace: LONG_GRACE });
    const ada = await join('Ada');
    const adaId = playerIdOf(ada);
    ada.send({ type: 'player:command', input: 'arm' });
    const stat: IStat = { id: 'hp', label: 'Health', value: 7, max: 10 };

    drop(ada);
    await waitForPulse(engine, engine.getPulseCount() + 1);
    const reclaimed = await join('Ada');

    expect(rejectionOf(reclaimed)).toBeUndefined();
    expect(playerIdOf(reclaimed)).toBe(adaId);
    expect(welcomeMessageOf(reclaimed)).toContain('Welcome back');

    const inventory = reclaimed.received.find((message) => message.type === 'inventory:update');
    expect(
      inventory?.type === 'inventory:update' ? inventory.data.map((item) => item.protoId) : [],
    ).toEqual(['sword']);
    const stats = reclaimed.received.find((message) => message.type === 'player:stats');
    expect(stats?.type === 'player:stats' ? stats.data : []).toEqual([stat]);

    reclaimed.send({ type: 'player:command', input: 'mood' });
    reclaimed.send({ type: 'player:command', input: 'leaves' });
    expect(outputs(reclaimed)).toContain('mood:cheerful');
    expect(outputs(reclaimed)).toContain('leaves:undefined');
    expect(engine.getInventory(adaId)?.map((item) => item.protoId)).toEqual(['sword']);
  });

  it('runs no leave and no join hook and tells the room nothing', async () => {
    const { engine, join } = await makeRig({ grace: LONG_GRACE });
    const observer = await join('Bea');
    const ada = await join('Ada');

    drop(ada);
    await waitForPulse(engine, engine.getPulseCount() + 1);
    const before = observer.received.length;
    const reclaimed = await join('Ada');
    // A later pulse that could have carried a late notice, before looking.
    await waitForPulse(engine, engine.getPulseCount() + 2);

    expect(observer.received.slice(before)).toEqual([]);
    expect(count(observer, 'room:playerLeft')).toBe(0);
    expect(count(observer, 'room:playerJoined')).toBe(1);
    expect(countOutput(observer, 'left:Ada')).toBe(0);
    expect(countOutput(observer, 'joined-hook:Ada')).toBe(1);

    reclaimed.send({ type: 'player:command', input: 'leaves' });
    expect(outputs(reclaimed)).toContain('leaves:undefined');
  });

  it('matches the name case-insensitively', async () => {
    const { engine, join } = await makeRig({ grace: LONG_GRACE });
    const ada = await join('Ada');
    const adaId = playerIdOf(ada);

    drop(ada);
    await waitForPulse(engine, engine.getPulseCount() + 1);
    const reclaimed = await join('aDA');

    expect(rejectionOf(reclaimed)).toBeUndefined();
    expect(playerIdOf(reclaimed)).toBe(adaId);
    expect(welcomeMessageOf(reclaimed)).toContain('Welcome back');
  });

  it('reclaims a held player even when the resumeId sent is wrong', async () => {
    const { engine, join } = await makeRig({ grace: LONG_GRACE });
    const ada = await join('Ada');
    const adaId = playerIdOf(ada);

    drop(ada);
    await waitForPulse(engine, engine.getPulseCount() + 1);
    const reclaimed = await join('Ada', 'not-her-id');

    expect(rejectionOf(reclaimed)).toBeUndefined();
    expect(playerIdOf(reclaimed)).toBe(adaId);
    expect(welcomeMessageOf(reclaimed)).toContain('Welcome back');
  });

  it('is not undone later by the hold it replaced', async () => {
    const { engine, join } = await makeRig({ grace: LONG_GRACE });
    const observer = await join('Bea');
    const ada = await join('Ada');

    drop(ada);
    const expiry = engine.getPulseCount() + LONG_GRACE;
    const reclaimed = await join('Ada');
    await waitForPulse(engine, expiry + 2);

    expect(isOnline(engine, 'Ada')).toBe(true);
    expect(countOutput(observer, 'left:Ada')).toBe(0);
    expect(count(observer, 'room:playerLeft')).toBe(0);
    // Still seated behind the new connection, not just still listed.
    reclaimed.send({ type: 'player:command', input: 'mood' });
    expect(outputs(reclaimed).some((line) => line.startsWith('mood:'))).toBe(true);
  });

  it.each<[string, string | undefined]>([
    ['without a resumeId', undefined],
    ['with a wrong resumeId', 'not-her-id'],
  ])('still answers name-taken for a connected holder %s, and leaves them undisturbed', async (_label, resumeId) => {
    const { engine, join } = await makeRig({ grace: LONG_GRACE });
    const observer = await join('Bea');
    const ada = await join('Ada');
    const adaId = playerIdOf(ada);
    const adaBefore = ada.received.length;
    const observerBefore = observer.received.length;

    const intruder = await join('ADA', resumeId);
    await waitForPulse(engine, engine.getPulseCount() + 2);

    expect(rejectionOf(intruder)).toBe('name-taken');
    expect(count(intruder, 'game:welcome')).toBe(0);
    expect(ada.received.length).toBe(adaBefore);
    expect(observer.received.length).toBe(observerBefore);
    expect(engine.getPlayers().filter((player) => player.username === 'Ada')).toHaveLength(1);

    // The original connection still reaches her: nothing was taken over.
    ada.send({ type: 'player:command', input: 'mood' });
    expect(outputs(ada)).toContain('mood:undefined');
    expect(engine.getPlayer(adaId)?.username).toBe('Ada');
  });

  it('treats the name as an ordinary join once the hold has expired', async () => {
    const { engine, join } = await makeRig({ grace: SHORT_GRACE });
    const observer = await join('Bea');
    const ada = await join('Ada');
    const adaId = playerIdOf(ada);

    drop(ada);
    await waitFor('Ada to expire', () => !isOnline(engine, 'Ada'));
    expect(countOutput(observer, 'joined-hook:Ada')).toBe(1);

    const again = await join('Ada');

    expect(rejectionOf(again)).toBeUndefined();
    expect(playerIdOf(again)).toBe(adaId);
    expect(welcomeMessageOf(again)).not.toContain('Welcome back');
    expect(countOutput(observer, 'joined-hook:Ada')).toBe(2);
    again.send({ type: 'player:command', input: 'leaves' });
    expect(outputs(again)).toContain('leaves:1');
  });
});

describe('endings that are never held', () => {
  it('ends a connected player at once on quit, with the hook and the broadcast', async () => {
    const { engine, join } = await makeRig({ grace: LONG_GRACE });
    const observer = await join('Bea');
    const ada = await join('Ada');

    ada.send({ type: 'player:command', input: 'quit' });
    await settle();

    // Long before any pulse could have expired a hold.
    expect(isOnline(engine, 'Ada')).toBe(false);
    expect(countOutput(observer, 'left:Ada')).toBe(1);
    expect(count(observer, 'room:playerLeft')).toBe(1);
    expect(count(ada, 'game:ended')).toBe(1);
  });

  it('tears down a player who is already held when quit reaches them, once', async () => {
    const { engine, join } = await makeRig({ grace: LONG_GRACE });
    const observer = await join('Bea');
    const ada = await join('Ada');
    const adaId = playerIdOf(ada);
    const quit = engine.getCommands().find((command) => command.name === 'quit');
    if (quit === undefined) {
      throw new Error('Expected a quit command.');
    }

    drop(ada);
    await waitForPulse(engine, engine.getPulseCount() + 1);
    expect(isOnline(engine, 'Ada')).toBe(true);

    quit.execute(adaId, [], engine);
    expect(isOnline(engine, 'Ada')).toBe(false);
    expect(countOutput(observer, 'left:Ada')).toBe(1);

    // A second arrival finds nobody, and the original hold never fires.
    quit.execute(adaId, [], engine);
    await waitForPulse(engine, engine.getPulseCount() + 3);
    expect(countOutput(observer, 'left:Ada')).toBe(1);
    expect(count(observer, 'room:playerLeft')).toBe(1);
  });

  it('runs onLeave once for a held player when the engine stops, and leaves no ghost behind', async () => {
    const dir = await mkdtemp(joinPath(tmpdir(), 'mudloom-session-grace-db-'));
    directories.push(dir);
    const { engine, transport, join, touched } = await makeRig({
      grace: LONG_GRACE,
      dbPath: joinPath(dir, 'world.sqlite'),
    });
    const ada = await join('Ada');
    const adaId = playerIdOf(ada);
    const touchesBefore = touched.filter((id) => id === adaId).length;

    // Pulses first, so a last_seen_at written at the stop is a later one.
    await waitForPulse(engine, engine.getPulseCount() + 2);
    drop(ada);
    await waitForPulse(engine, engine.getPulseCount() + 1);
    expect(isOnline(engine, 'Ada')).toBe(true);

    await engine.stop();
    expect(engine.getPlayers()).toEqual([]);
    expect(touched.filter((id) => id === adaId).length).toBe(touchesBefore + 1);

    await engine.start();
    expect(engine.getPlayers()).toEqual([]);
    expect(engine.getRoom('hub')?.players).toEqual([]);

    const back = transport.connect();
    back.send({ type: 'player:join', username: 'Ada' });
    await settle();
    try {
      expect(rejectionOf(back)).toBeUndefined();
      expect(playerIdOf(back)).toBe(adaId);
      back.send({ type: 'player:command', input: 'leaves' });
      // The hook ran exactly once, and what it wrote reached the file.
      expect(outputs(back)).toContain('leaves:1');
    } finally {
      back.close();
    }
  });

  it('does not hold a disconnect that arrives while the engine is stopping', async () => {
    const dir = await mkdtemp(joinPath(tmpdir(), 'mudloom-session-grace-db-'));
    directories.push(dir);
    const { engine, transport, join, touched } = await makeRig({
      grace: LONG_GRACE,
      dbPath: joinPath(dir, 'world.sqlite'),
    });
    const ada = await join('Ada');
    const adaId = playerIdOf(ada);
    const touchesBefore = touched.filter((id) => id === adaId).length;

    // Still connected: the transport closing her is the disconnect in question.
    await engine.stop();
    expect(touched.filter((id) => id === adaId).length).toBe(touchesBefore + 1);

    await engine.start();
    expect(engine.getPlayers()).toEqual([]);
    const back = transport.connect();
    back.send({ type: 'player:join', username: 'Ada' });
    await settle();
    try {
      expect(rejectionOf(back)).toBeUndefined();
      // A held session would have been dropped by the stop without its hook.
      back.send({ type: 'player:command', input: 'leaves' });
      expect(outputs(back)).toContain('leaves:1');
    } finally {
      back.close();
    }
  });

  it('ends a session whose welcome could not be delivered instead of holding it', async () => {
    const dir = await makeWorldDir();
    const transport = new ThrowingTransport();
    const engine = new GameEngine({
      name: 'Session Grace Test World',
      gamePath: dir,
      logger: silentLogger,
      stores: makeSqliteStores({ dbPath: ':memory:', logger: silentLogger }),
      transports: [transport],
      pulseMs: PULSE_MS,
      reconnectGracePulses: LONG_GRACE,
    });
    stoppers.push(() => engine.stop());
    await engine.loadWorld();
    await engine.start();

    const connection = transport.connect();
    transport.deliver(connection, { type: 'player:join', username: 'Ada' });
    await waitFor('the broken connection to be closed', () => connection.closes > 0);

    expect(connection.closes).toBe(1);
    expect(engine.getPlayers()).toEqual([]);
    expect(engine.getRoom('hub')?.players).toEqual([]);

    // Not held, so the name is free for whoever plays it next.
    const second = transport.connect();
    second.mute = true;
    transport.deliver(second, { type: 'player:join', username: 'Ada' });
    await settle();
    expect(rejectionOf2(second)).toBeUndefined();
    expect(second.sent.some((message) => message.type === 'game:welcome')).toBe(true);
    second.close();
  });
});

describe('delivery to a connection that is gone', () => {
  it('reaches nobody on the old client while held, including an onLeave at expiry', async () => {
    const { engine, join } = await makeRig({ grace: SHORT_GRACE });
    const observer = await join('Bea');
    const ada = await join('Ada');
    const adaId = playerIdOf(ada);

    drop(ada);
    const before = ada.received.length;

    engine.sendTo(adaId, { type: 'system', content: 'direct' });
    engine.broadcastToRoom('hub', { type: 'system', content: 'room-wide' });
    expect(ada.received.length).toBe(before);
    expect(countOutput(observer, 'room-wide')).toBe(1);

    // The expiry runs onLeave, which writes to the leaver and to the room.
    await waitFor('Ada to expire', () => !isOnline(engine, 'Ada'));
    expect(countOutput(observer, 'left:Ada')).toBe(1);
    expect(ada.received.length).toBe(before);
    expect(outputs(ada)).not.toContain('farewell');
  });
});

describe('without a grace', () => {
  it.each<[string, number | undefined]>([
    ['left out', undefined],
    ['zero', 0],
  ])('ends the session at once on a drop when the option is %s', async (_label, grace) => {
    const { engine, join } = await makeRig(grace === undefined ? {} : { grace });
    const observer = await join('Bea');
    const ada = await join('Ada');

    drop(ada);

    // Synchronously: nothing waits on a pulse.
    expect(isOnline(engine, 'Ada')).toBe(false);
    expect(countOutput(observer, 'left:Ada')).toBe(1);
    expect(count(observer, 'room:playerLeft')).toBe(1);
  });
});

describe('the reconnectGracePulses option', () => {
  function buildWith(grace: number): GameEngine {
    return new GameEngine({
      name: 'Option Test World',
      gamePath: joinPath(tmpdir(), 'mudloom-session-grace-never-loaded'),
      logger: silentLogger,
      stores: makeSqliteStores({ dbPath: ':memory:', logger: silentLogger }),
      transports: [],
      reconnectGracePulses: grace,
    });
  }

  it.each<[string, number]>([
    ['negative', -1],
    ['fractional', 1.5],
    ['NaN', Number.NaN],
    ['positive infinity', Number.POSITIVE_INFINITY],
    ['negative infinity', Number.NEGATIVE_INFINITY],
    ['unsafe', Number.MAX_SAFE_INTEGER + 1],
  ])('refuses a %s value at construction', (_label, grace) => {
    expect(() => buildWith(grace)).toThrow(/reconnectGracePulses/);
  });

  it.each([0, 1, Number.MAX_SAFE_INTEGER])('accepts %s', (grace) => {
    expect(() => buildWith(grace)).not.toThrow();
  });
});

describe('expiry order', () => {
  it('lets one throwing onLeave leave the other expiring player and the pulse alone', async () => {
    const { engine, join } = await makeRig({ grace: SHORT_GRACE });
    const observer = await join('Bea');
    const boom = await join('Boom');
    const cleo = await join('Cleo');

    // Dropped in the same turn, so both holds end on the same pulse.
    drop(boom);
    drop(cleo);

    await waitFor(
      'both holds to expire',
      () => !isOnline(engine, 'Boom') && !isOnline(engine, 'Cleo'),
    );
    expect(countOutput(observer, 'left:Cleo')).toBe(1);

    const pulse = engine.getPulseCount();
    await waitForPulse(engine, pulse + 2);
    expect(engine.getPlayers().map((player) => player.username)).toEqual(['Bea']);
    expect(engine.getRoom('hub')?.players.map((player) => player.username)).toEqual(['Bea']);
  });
});

interface FakeConnection extends IPlayerConnection {
  closes: number;
  mute: boolean;
  // What close() does: the contract's one report, or that report followed by a
  // throw, or a throw with no report at all.
  closeMode: 'normal' | 'throw' | 'report-then-throw';
  // When set, the connection reports its own death from inside the send of the
  // welcome, after recording it: a socket that drops mid-write.
  dieOnWelcome: boolean;
  readonly sent: ServerMessage[];
}

// MemoryTransport cannot throw from send(), and a failed welcome is exactly a
// send() that does. This transport hands the host connections that throw on
// every message but a rejection, and reports a close back the one time the
// contract promises.
class ThrowingTransport implements ITransport {
  private host: ITransportHost | undefined = undefined;
  private nextId = 1;

  async start(host: ITransportHost): Promise<void> {
    this.host = host;
  }

  async stop(): Promise<void> {
    this.host = undefined;
  }

  connect(): FakeConnection {
    const host = this.host;
    if (host === undefined) {
      throw new Error('connect() before start().');
    }
    const sent: ServerMessage[] = [];
    const id = `fake-${this.nextId}`;
    this.nextId += 1;
    const connection: FakeConnection = {
      id,
      closes: 0,
      mute: false,
      closeMode: 'normal',
      dieOnWelcome: false,
      sent,
      send(message) {
        if (!connection.mute) {
          throw new Error('the wire is broken');
        }
        sent.push(message);
        if (connection.dieOnWelcome && message.type === 'game:welcome') {
          connection.closes += 1;
          host.disconnected(connection);
        }
      },
      close() {
        if (connection.closes > 0) {
          return;
        }
        connection.closes += 1;
        if (connection.closeMode === 'throw') {
          throw new Error('close failed on purpose');
        }
        host.disconnected(connection);
        if (connection.closeMode === 'report-then-throw') {
          throw new Error('close failed on purpose');
        }
      },
    };
    return connection;
  }

  deliver(connection: FakeConnection, message: Parameters<ITransportHost['received']>[1]): void {
    this.host?.received(connection, message);
  }
}

function rejectionOf2(connection: FakeConnection): string | undefined {
  const rejected = connection.sent.find((message) => message.type === 'game:rejected');
  return rejected !== undefined && rejected.type === 'game:rejected'
    ? rejected.data.reason
    : undefined;
}

describe('a join that fails on a connection that cannot be closed', () => {
  const WORLD_WITH_BOTH_HOOKS = `
export default {
  onPlayerJoin(playerId, engine) {
    const name = engine.getPlayer(playerId)?.username ?? 'unknown';
    engine.broadcastToRoom('hub', { type: 'system', content: 'joined-hook:' + name });
  },
  onPlayerLeave(playerId, engine) {
    const name = engine.getPlayer(playerId)?.username ?? 'unknown';
    engine.broadcastToRoom('hub', { type: 'system', content: 'world-left:' + name });
  },
};
`;

  // The shared hub plus an onEnter that reports itself the way onLeave does.
  const HUB_WITH_ENTER = HUB_ROOM_SOURCE.replace(
    '  onLeave(playerId, engine) {',
    `  onEnter(playerId, engine) {
    const name = engine.getPlayer(playerId)?.username ?? 'unknown';
    engine.broadcastToRoom('hub', { type: 'system', content: 'entered:' + name });
  },
  onLeave(playerId, engine) {`,
  );

  interface LoggedError {
    readonly message: string;
  }

  async function boot(failFindFor?: string, grace: number = LONG_GRACE): Promise<{
    engine: GameEngine;
    transport: ThrowingTransport;
    errors: LoggedError[];
  }> {
    const dir = await makeWorldDir();
    await writeFile(joinPath(dir, 'world.ts'), WORLD_WITH_BOTH_HOOKS, 'utf8');
    await writeFile(joinPath(dir, 'rooms', 'hub.ts'), HUB_WITH_ENTER, 'utf8');
    const errors: LoggedError[] = [];
    const logger: ILogger = {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: (message) => {
        errors.push({ message });
      },
    };
    const inner = makeSqliteStores({ dbPath: ':memory:', logger });
    const players: IPlayerStore = {
      listAll: () => inner.players.listAll(),
      findByUsername: (username) =>
        username === failFindFor
          ? Promise.reject(new Error('the store failed on purpose'))
          : inner.players.findByUsername(username),
      create: (player) => inner.players.create(player),
      setRoom: (playerId, roomId) => inner.players.setRoom(playerId, roomId),
      touch: (playerId) => inner.players.touch(playerId),
      listValues: () => inner.players.listValues(),
      setValue: (playerId, key, value) => inner.players.setValue(playerId, key, value),
    };
    const transport = new ThrowingTransport();
    const engine = new GameEngine({
      name: 'Session Grace Test World',
      gamePath: dir,
      logger,
      stores: { players, items: inner.items, open: () => inner.open(), close: () => inner.close() },
      transports: [transport],
      pulseMs: PULSE_MS,
      reconnectGracePulses: grace,
    });
    stoppers.push(() => engine.stop());
    await engine.loadWorld();
    await engine.start();
    return { engine, transport, errors };
  }

  // A connection that can be read from: it records what it is sent.
  function listener(transport: ThrowingTransport, name: string): FakeConnection {
    const connection = transport.connect();
    connection.mute = true;
    transport.deliver(connection, { type: 'player:join', username: name });
    return connection;
  }

  function lines(connection: FakeConnection): string[] {
    return connection.sent.flatMap((message) =>
      message.type === 'game:output' ? [message.data.content] : [],
    );
  }

  // Runs the act with a listener armed, then waits long enough for a rejection
  // nothing caught to have surfaced.
  async function unhandledDuring(act: () => Promise<void>): Promise<unknown> {
    let unhandled: unknown;
    const onUnhandledRejection = (reason: unknown): void => {
      unhandled = reason;
    };
    process.once('unhandledRejection', onUnhandledRejection);
    try {
      await act();
      await settle();
      await settle();
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
    }
    return unhandled;
  }

  it('contains and logs the close that throws when the store failed the join, and still serves others', async () => {
    const { engine, transport, errors } = await boot('Bad');
    const bad = transport.connect();
    bad.closeMode = 'throw';

    const unhandled = await unhandledDuring(async () => {
      transport.deliver(bad, { type: 'player:join', username: 'Bad' });
      await waitFor('the close to be attempted', () => bad.closes > 0);
    });

    expect(unhandled).toBeUndefined();
    expect(errors.filter((entry) => entry.message === 'Join failed')).toHaveLength(1);
    expect(errors).toHaveLength(2);
    expect(engine.getPlayers()).toEqual([]);

    const other = listener(transport, 'Cleo');
    await settle();
    expect(other.sent.some((message) => message.type === 'game:welcome')).toBe(true);
    expect(isOnline(engine, 'Cleo')).toBe(true);
  });

  it('tears a seated session down directly when its welcome and its close both throw', async () => {
    const { engine, transport, errors } = await boot();
    const observer = listener(transport, 'Bea');
    await settle();
    const broken = transport.connect();
    broken.closeMode = 'throw';

    const unhandled = await unhandledDuring(async () => {
      transport.deliver(broken, { type: 'player:join', username: 'Ada' });
      await waitFor('the close to be attempted', () => broken.closes > 0);
    });

    expect(unhandled).toBeUndefined();
    expect(errors.some((entry) => entry.message === 'Join failed')).toBe(true);
    expect(engine.getPlayers().map((player) => player.username)).toEqual(['Bea']);
    expect(engine.getRoom('hub')?.players.map((player) => player.username)).toEqual(['Bea']);

    // The welcome failed before the join hook, so the leave hook has nothing to
    // answer for.
    expect(lines(observer)).not.toContain('joined-hook:Ada');
    expect(lines(observer)).not.toContain('world-left:Ada');

    const second = listener(transport, 'Ada');
    await settle();
    expect(rejectionOf2(second)).toBeUndefined();
    expect(second.sent.some((message) => message.type === 'game:welcome')).toBe(true);
  });

  it('tears down exactly once when the connection reports its death and then throws from close', async () => {
    const { engine, transport } = await boot();
    const observer = listener(transport, 'Bea');
    await settle();
    const broken = transport.connect();
    broken.closeMode = 'report-then-throw';

    const unhandled = await unhandledDuring(async () => {
      transport.deliver(broken, { type: 'player:join', username: 'Ada' });
      await waitFor('the close to be attempted', () => broken.closes > 0);
    });

    expect(unhandled).toBeUndefined();
    expect(lines(observer).filter((line) => line === 'left:Ada')).toHaveLength(1);
    expect(engine.getPlayers().map((player) => player.username)).toEqual(['Bea']);
    expect(engine.getRoom('hub')?.players.map((player) => player.username)).toEqual(['Bea']);
  });

  describe('a takeover whose old connection cannot be closed', () => {
    function welcomeIdOf(connection: FakeConnection): string {
      const welcome = connection.sent.find((message) => message.type === 'game:welcome');
      if (welcome === undefined || welcome.type !== 'game:welcome') {
        throw new Error('Expected a game:welcome.');
      }
      return welcome.data.playerId;
    }

    function commandLines(connection: FakeConnection): string[] {
      return lines(connection).filter((line) => line.startsWith('mood:'));
    }

    async function reclaim(
      mode: 'throw' | 'report-then-throw',
      grace: number = LONG_GRACE,
    ): Promise<{
      engine: GameEngine;
      transport: ThrowingTransport;
      errors: LoggedError[];
      observer: FakeConnection;
      oldConnection: FakeConnection;
      newConnection: FakeConnection;
      adaId: string;
      unhandled: unknown;
    }> {
      const { engine, transport, errors } = await boot(undefined, grace);
      const observer = listener(transport, 'Bea');
      const oldConnection = listener(transport, 'Ada');
      await settle();
      const adaId = welcomeIdOf(oldConnection);
      oldConnection.closeMode = mode;

      const newConnection = transport.connect();
      newConnection.mute = true;
      const unhandled = await unhandledDuring(async () => {
        transport.deliver(newConnection, { type: 'player:join', username: 'Ada', resumeId: adaId });
        await settle();
      });
      return { engine, transport, errors, observer, oldConnection, newConnection, adaId, unhandled };
    }

    it('attaches the player to the new connection and tears nothing down when close throws', async () => {
      const { engine, transport, errors, observer, oldConnection, newConnection, adaId, unhandled } =
        await reclaim('throw');

      expect(unhandled).toBeUndefined();
      expect(newConnection.sent.some((message) => message.type === 'game:welcome')).toBe(true);
      expect(welcomeIdOf(newConnection)).toBe(adaId);
      expect(engine.getPlayers().map((player) => player.username).sort()).toEqual(['Ada', 'Bea']);
      expect(engine.getRoom('hub')?.players.map((player) => player.id)).toContain(adaId);

      expect(lines(observer)).not.toContain('left:Ada');
      expect(lines(observer)).not.toContain('world-left:Ada');
      expect(errors).toHaveLength(1);

      const oldSeen = oldConnection.sent.length;
      transport.deliver(newConnection, { type: 'player:command', input: 'mood' });
      transport.deliver(oldConnection, { type: 'player:command', input: 'mood' });
      engine.sendTo(adaId, { type: 'system', content: 'ping-after-takeover' });
      await settle();

      expect(commandLines(newConnection)).toHaveLength(1);
      expect(lines(newConnection)).toContain('ping-after-takeover');
      expect(oldConnection.sent.length).toBe(oldSeen);
    });

    it('keeps the session when the old connection reports its death and then throws', async () => {
      const { engine, errors, observer, newConnection, adaId, unhandled } =
        await reclaim('report-then-throw');

      expect(unhandled).toBeUndefined();
      expect(newConnection.sent.some((message) => message.type === 'game:welcome')).toBe(true);
      expect(welcomeIdOf(newConnection)).toBe(adaId);
      expect(engine.getPlayers().map((player) => player.username).sort()).toEqual(['Ada', 'Bea']);
      expect(lines(observer)).not.toContain('left:Ada');
      expect(lines(observer)).not.toContain('world-left:Ada');
      expect(errors).toHaveLength(1);
    });

    it('ends normally when the new connection drops with no grace: one onLeave, and the name is free', async () => {
      const { engine, transport, observer, newConnection, unhandled } = await reclaim('throw', 0);
      expect(unhandled).toBeUndefined();

      newConnection.close();
      await settle();

      expect(lines(observer).filter((line) => line === 'left:Ada')).toHaveLength(1);
      expect(engine.getPlayers().map((player) => player.username)).toEqual(['Bea']);

      const fresh = listener(transport, 'Ada');
      await settle();
      expect(rejectionOf2(fresh)).toBeUndefined();
      expect(fresh.sent.some((message) => message.type === 'game:welcome')).toBe(true);
    });

    it('holds the session when the new connection drops with a grace, and it can be reclaimed again', async () => {
      const { engine, transport, observer, newConnection, adaId, unhandled } = await reclaim('throw');
      expect(unhandled).toBeUndefined();

      newConnection.close();
      await settle();
      expect(lines(observer)).not.toContain('left:Ada');
      expect(engine.getPlayers().map((player) => player.username).sort()).toEqual(['Ada', 'Bea']);

      const again = listener(transport, 'Ada');
      await settle();
      expect(welcomeIdOf(again)).toBe(adaId);
      expect(lines(observer)).not.toContain('left:Ada');
    });
  });

  describe('the join hooks for a connection that dies inside the welcome', () => {
    async function dyingJoin(grace: number): Promise<{
      engine: GameEngine;
      transport: ThrowingTransport;
      observer: FakeConnection;
      // How much the observer had been sent before the dying join began.
      baseline: number;
    }> {
      const { engine, transport } = await boot(undefined, grace);
      const observer = listener(transport, 'Bea');
      await settle();
      const baseline = observer.sent.length;
      const dying = transport.connect();
      dying.mute = true;
      dying.dieOnWelcome = true;
      transport.deliver(dying, { type: 'player:join', username: 'Ada' });
      await settle();
      return { engine, transport, observer, baseline };
    }

    it('runs neither join hook nor onEnter, and leaves the name free, when the death comes with no grace', async () => {
      const { engine, transport, observer, baseline } = await dyingJoin(0);

      // By prefix: for a player already gone a hook reads no name, so a hook
      // that ran would report under 'unknown' and not under 'Ada'.
      const hookLines = observer.sent
        .slice(baseline)
        .flatMap((message) => (message.type === 'game:output' ? [message.data.content] : []))
        .filter(
          (line) => line.startsWith('joined-hook:') || line.startsWith('world-left:') || line.startsWith('entered:'),
        );
      expect(hookLines).toEqual([]);
      expect(engine.getPlayers().map((player) => player.username)).toEqual(['Bea']);
      expect(engine.getRoom('hub')?.players.map((player) => player.username)).toEqual(['Bea']);

      const fresh = listener(transport, 'Ada');
      await settle();
      expect(rejectionOf2(fresh)).toBeUndefined();
      expect(fresh.sent.some((message) => message.type === 'game:welcome')).toBe(true);
    });

    it('holds the session and runs the join hook and onEnter when a grace is configured', async () => {
      const { engine, observer } = await dyingJoin(LONG_GRACE);

      expect(engine.getPlayers().map((player) => player.username).sort()).toEqual(['Ada', 'Bea']);
      expect(lines(observer)).toContain('joined-hook:Ada');
      expect(lines(observer)).toContain('entered:Ada');
      expect(lines(observer)).not.toContain('world-left:Ada');
    });

    it('runs both hooks for an ordinary join and onPlayerLeave once when they depart', async () => {
      const { transport, observer } = await (async () => {
        const booted = await boot(undefined, 0);
        const observer = listener(booted.transport, 'Bea');
        await settle();
        return { ...booted, observer };
      })();
      const ada = listener(transport, 'Ada');
      await settle();

      expect(lines(observer)).toContain('joined-hook:Ada');
      expect(lines(observer)).toContain('entered:Ada');

      ada.close();
      await settle();
      expect(lines(observer).filter((line) => line === 'world-left:Ada')).toHaveLength(1);
    });
  });
});

// ── A stop that leaves connections unreported ────────

// A transport whose stop() does not keep the contract: it either rejects, or
// resolves without reporting some of the connections it holds. The players
// behind those connections never reach the engine's ordinary departure path,
// so what the engine does with them when it clears its indexes is the subject.
type StopMode = 'report-all' | 'reject' | 'resolve';

interface StubConnection extends IPlayerConnection {
  readonly sent: ServerMessage[];
  // When set, stop() leaves this connection unreported.
  unreported: boolean;
}

class UnreliableStopTransport implements ITransport {
  mode: StopMode = 'report-all';
  private host: ITransportHost | undefined = undefined;
  private readonly open: StubConnection[] = [];
  private nextId = 1;

  async start(host: ITransportHost): Promise<void> {
    this.host = host;
  }

  async stop(): Promise<void> {
    const host = this.host;
    for (const connection of this.open.splice(0)) {
      if (!connection.unreported && host !== undefined) {
        host.disconnected(connection);
      }
    }
    if (this.mode === 'reject') {
      throw new Error('the transport could not be stopped');
    }
  }

  connect(): StubConnection {
    const sent: ServerMessage[] = [];
    const connection: StubConnection = {
      id: `stub-${this.nextId}`,
      sent,
      unreported: false,
      send: (message) => {
        sent.push(message);
      },
      close: () => {},
    };
    this.nextId += 1;
    this.open.push(connection);
    return connection;
  }

  deliver(connection: StubConnection, message: Parameters<ITransportHost['received']>[1]): void {
    this.host?.received(connection, message);
  }
}

// A world that reports its two leave hooks through values on the leaver, which
// is the only channel a hook that runs while nobody is listening has.
const GRACE_PROBE_WORLD = `
export default {
  onPlayerLeave(playerId, engine) {
    const name = engine.getPlayer(playerId)?.username ?? 'unknown';
    engine.setPlayerValue(playerId, 'world-left', true);
    engine.broadcastToRoom('hub', { type: 'system', content: 'world-left:' + name });
  },
};
`;

const CELLAR_ROOM_SOURCE = `
export default { id: 'cellar', name: 'Cellar', exits: {} };
`;

const DESCEND_COMMAND_SOURCE = `
export default {
  name: 'descend',
  description: 'Moves the player to the cellar.',
  usage: 'descend',
  execute(playerId, _args, engine) {
    engine.movePlayerTo(playerId, 'cellar');
  },
};
`;

const PROBE_COMMAND_SOURCE = `
export default {
  name: 'probe',
  description: 'Reports what the leave hooks wrote.',
  usage: 'probe',
  execute(playerId, _args, engine) {
    engine.sendTo(playerId, {
      type: 'system',
      content: 'probe:' + String(engine.getPlayerValue(playerId, 'leaves')) + ':' + String(engine.getPlayerValue(playerId, 'world-left')),
    });
  },
};
`;

describe('a stop that leaves a connection unreported', () => {
  interface Recorded {
    // 'touch:<playerId>' and 'close', in the order the store saw them.
    readonly events: string[];
  }

  interface GhostRig extends Recorded {
    readonly engine: GameEngine;
    readonly transport: UnreliableStopTransport;
    readonly dir: string;
    readonly dbPath: string;
    // The store the engine was given, for reading a row before the stop.
    readonly stores: IStores;
    join(username: string): Promise<StubConnection>;
    command(connection: StubConnection, input: string): void;
  }

  function recording(inner: IStores, events: string[]): IStores {
    return {
      players: {
        listAll: () => inner.players.listAll(),
        findByUsername: (username) => inner.players.findByUsername(username),
        create: (player) => inner.players.create(player),
        setRoom: (playerId, roomId) => inner.players.setRoom(playerId, roomId),
        touch: async (playerId) => {
          await inner.players.touch(playerId);
          events.push(`touch:${playerId}`);
        },
        listValues: () => inner.players.listValues(),
        setValue: (playerId, key, value) => inner.players.setValue(playerId, key, value),
      },
      items: inner.items,
      open: () => inner.open(),
      close: () => {
        events.push('close');
        return inner.close();
      },
    };
  }

  async function bootRig(): Promise<GhostRig> {
    const dir = await makeWorldDir();
    await writeFile(joinPath(dir, 'world.ts'), GRACE_PROBE_WORLD, 'utf8');
    await writeFile(joinPath(dir, 'rooms', 'cellar.ts'), CELLAR_ROOM_SOURCE, 'utf8');
    await writeFile(joinPath(dir, 'commands', 'descend.ts'), DESCEND_COMMAND_SOURCE, 'utf8');
    await writeFile(joinPath(dir, 'commands', 'probe.ts'), PROBE_COMMAND_SOURCE, 'utf8');
    // The file lives in a temporary directory removed after the test: the
    // restart is what proves a row, and an in-memory database would not
    // survive the stores closing.
    const dbPath = joinPath(dir, 'world.sqlite');
    const events: string[] = [];
    const transport = new UnreliableStopTransport();
    const stores = recording(makeSqliteStores({ dbPath, logger: silentLogger }), events);
    const engine = new GameEngine({
      name: 'Unreported Stop Test World',
      gamePath: dir,
      logger: silentLogger,
      stores,
      transports: [transport],
      pulseMs: PULSE_MS,
    });
    stoppers.push(() => engine.stop());
    await engine.loadWorld();
    await engine.start();

    return {
      engine,
      transport,
      dir,
      dbPath,
      stores,
      events,
      join: async (username) => {
        const connection = transport.connect();
        transport.deliver(connection, { type: 'player:join', username });
        await waitFor(`${username} welcomed`, () =>
          connection.sent.some((message) => message.type === 'game:welcome'),
        );
        return connection;
      },
      command: (connection, input) => {
        transport.deliver(connection, { type: 'player:command', input });
      },
    };
  }

  function idOf(connection: StubConnection): string {
    const welcome = connection.sent.find((message) => message.type === 'game:welcome');
    if (welcome === undefined || welcome.type !== 'game:welcome') {
      throw new Error('Expected a game:welcome.');
    }
    return welcome.data.playerId;
  }

  function linesOf(connection: StubConnection): string[] {
    return connection.sent.flatMap((message) =>
      message.type === 'game:output' ? [message.data.content] : [],
    );
  }

  // Everything the store saw from here on, so the touch every join makes does
  // not count towards what a stop did.
  function eventsSince(rig: Recorded, mark: number): string[] {
    return rig.events.slice(mark);
  }

  // A second run against the same file: what a restart is.
  async function restart(rig: GhostRig): Promise<{
    engine: GameEngine;
    transport: UnreliableStopTransport;
    stores: IStores;
  }> {
    const transport = new UnreliableStopTransport();
    const stores = makeSqliteStores({ dbPath: rig.dbPath, logger: silentLogger });
    const engine = new GameEngine({
      name: 'Unreported Stop Test World',
      gamePath: rig.dir,
      logger: silentLogger,
      stores,
      transports: [transport],
      pulseMs: PULSE_MS,
    });
    stoppers.push(() => engine.stop());
    await engine.loadWorld();
    await engine.start();
    return { engine, transport, stores };
  }

  // Waits until the clock has moved past a reading, so a timestamp written
  // afterwards is strictly later without sleeping on a guessed duration.
  async function clockPast(reading: number): Promise<void> {
    await waitFor('the clock to advance', () => Date.now() > reading);
  }

  it('touches a player the rejecting transport never reported, once and before the stores close', async () => {
    const rig = await bootRig();
    const ghost = await rig.join('Ghost');
    const ghostId = idOf(ghost);
    ghost.unreported = true;
    rig.transport.mode = 'reject';

    const stored = await rig.stores.players.findByUsername('Ghost');
    const before = stored?.lastSeenAt ?? 0;
    await clockPast(before);
    const mark = rig.events.length;

    await rig.engine.stop();

    const seen = eventsSince(rig, mark);
    expect(seen.filter((event) => event === `touch:${ghostId}`)).toHaveLength(1);
    expect(seen.indexOf(`touch:${ghostId}`)).toBeLessThan(seen.indexOf('close'));

    const second = await restart(rig);
    const row = await second.stores.players.findByUsername('Ghost');
    expect(row?.lastSeenAt).toBeGreaterThan(before);
  });

  it('touches only the unreported player on this path, and each player once in total', async () => {
    const rig = await bootRig();
    const ada = await rig.join('Ada');
    const ghost = await rig.join('Ghost');
    const adaId = idOf(ada);
    const ghostId = idOf(ghost);
    ghost.unreported = true;
    rig.transport.mode = 'resolve';
    const mark = rig.events.length;

    await rig.engine.stop();

    const seen = eventsSince(rig, mark);
    expect(seen.filter((event) => event === `touch:${adaId}`)).toHaveLength(1);
    expect(seen.filter((event) => event === `touch:${ghostId}`)).toHaveLength(1);
    expect(seen.filter((event) => event.startsWith('touch:'))).toHaveLength(2);
    expect(seen.lastIndexOf('close')).toBeGreaterThan(seen.indexOf(`touch:${ghostId}`));
  });

  it('runs no hook for the unreported player and tells the room nothing about them', async () => {
    const rig = await bootRig();
    const bea = await rig.join('Bea');
    const ghost = await rig.join('Ghost');
    ghost.unreported = true;
    rig.transport.mode = 'resolve';

    await rig.engine.stop();

    expect(linesOf(bea)).not.toContain('left:Ghost');
    expect(linesOf(bea)).not.toContain('world-left:Ghost');
    expect(
      bea.sent.some(
        (message) =>
          message.type === 'room:playerLeft' && message.data.player.username === 'Ghost',
      ),
    ).toBe(false);

    const second = await restart(rig);
    const back = second.transport.connect();
    second.transport.deliver(back, { type: 'player:join', username: 'Ghost' });
    await waitFor('Ghost welcomed again', () =>
      back.sent.some((message) => message.type === 'game:welcome'),
    );
    second.transport.deliver(back, { type: 'player:command', input: 'probe' });
    // Neither hook wrote its value, so neither ran.
    expect(linesOf(back)).toContain('probe:undefined:undefined');
  });

  it('touches every player exactly once when the transport reports every connection', async () => {
    const rig = await bootRig();
    const ada = await rig.join('Ada');
    const bea = await rig.join('Bea');
    const ids = [idOf(ada), idOf(bea)];
    rig.transport.mode = 'report-all';
    const mark = rig.events.length;

    await rig.engine.stop();

    const seen = eventsSince(rig, mark);
    for (const id of ids) {
      expect(seen.filter((event) => event === `touch:${id}`)).toHaveLength(1);
    }
    expect(seen.filter((event) => event.startsWith('touch:'))).toHaveLength(2);
  });

  it('keeps the unreported player\'s unsaved value, room and inventory across the restart', async () => {
    const rig = await bootRig();
    const ghost = await rig.join('Ghost');
    const ghostId = idOf(ghost);
    rig.command(ghost, 'arm');
    rig.command(ghost, 'descend');
    await waitFor('the player in the cellar', () =>
      rig.engine.getPlayers().some((player) => player.username === 'Ghost') &&
      rig.engine.getRoom('cellar')?.players.some((player) => player.username === 'Ghost') === true,
    );
    ghost.unreported = true;
    rig.transport.mode = 'reject';

    await rig.engine.stop();

    const second = await restart(rig);
    const back = second.transport.connect();
    second.transport.deliver(back, { type: 'player:join', username: 'Ghost' });
    await waitFor('Ghost welcomed again', () =>
      back.sent.some((message) => message.type === 'game:welcome'),
    );

    expect(idOf(back)).toBe(ghostId);
    const welcome = back.sent.find((message) => message.type === 'game:welcome');
    expect(welcome?.type === 'game:welcome' ? welcome.data.room.id : undefined).toBe('cellar');
    const inventory = back.sent.find((message) => message.type === 'inventory:update');
    expect(
      inventory?.type === 'inventory:update' ? inventory.data.map((item) => item.protoId) : [],
    ).toEqual(['sword']);
    second.transport.deliver(back, { type: 'player:command', input: 'mood' });
    expect(linesOf(back)).toContain('mood:cheerful');
  });
});
