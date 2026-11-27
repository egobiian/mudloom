import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers';

import { afterEach, describe, expect, it } from 'vitest';

import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type { ServerMessage } from '../packages/server/src/net/transport.ts';
// In-memory stores: isolation with nothing on disk, never the project's data/.
import { makeSqliteStores } from '../packages/storage-sqlite/src/index.ts';
import { MemoryTransport } from '../packages/transport-memory/src/index.ts';
import type { IMemoryClient } from '../packages/transport-memory/src/index.ts';

const HUB_SOURCE = `
export default { id: 'hub', name: 'Hub', start: true, exits: { east: 'annex' } };
`;
const ANNEX_SOURCE = `
export default { id: 'annex', name: 'Annex', exits: { west: 'hub' } };
`;
// Moving is a command, so a test puts players in different rooms the way a
// player would, instead of reaching into the engine.
const GO_SOURCE = `
export default {
  name: 'go',
  description: 'Moves.',
  usage: 'go <direction>',
  execute(playerId, args, engine) {
    engine.movePlayer(playerId, args[0] ?? '');
  },
};
`;

// Nothing here asserts on logs, and a quiet suite is easier to read when it fails.
const silent: ILogger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

const directories: string[] = [];

async function makeWorld(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'mudloom-online-players-'));
  directories.push(dir);
  await mkdir(join(dir, 'rooms'));
  await mkdir(join(dir, 'commands'));
  await writeFile(join(dir, 'rooms', 'hub.ts'), HUB_SOURCE, 'utf8');
  await writeFile(join(dir, 'rooms', 'annex.ts'), ANNEX_SOURCE, 'utf8');
  await writeFile(join(dir, 'commands', 'go.ts'), GO_SOURCE, 'utf8');
  return dir;
}

const clients: IMemoryClient[] = [];
const engines: GameEngine[] = [];

afterEach(async () => {
  // Even after a failed assertion: a hang here is something holding the loop.
  for (const client of clients.splice(0)) {
    client.close();
  }
  for (const engine of engines.splice(0)) {
    await engine.stop();
  }
  for (const dir of directories.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

function tick(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

// Waits on the observed condition, not on a duration. The deadline only turns a
// condition that never holds into a failure instead of a hang. It is a time and
// not a count of turns of the loop: what a test waits on can cross a real
// socket, and how many turns that takes depends on the machine — a bound of
// turns that holds on a laptop runs out on a slower CI runner first.
const UNTIL_MS = 5000;

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + UNTIL_MS;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error('Condition never held.');
    }
    await tick();
  }
}

interface Running {
  readonly engine: GameEngine;
  readonly transport: MemoryTransport;
}

async function boot(start = true): Promise<Running> {
  const dir = await makeWorld();
  const transport = new MemoryTransport();
  const engine = new GameEngine({
    name: 'Online Players Test World',
    gamePath: dir,
    logger: silent,
    stores: makeSqliteStores({ dbPath: ':memory:', logger: silent }),
    transports: [transport],
  });
  engines.push(engine);
  await engine.loadWorld();
  if (start) {
    await engine.start();
  }
  return { engine, transport };
}

function hasWelcome(client: IMemoryClient): boolean {
  return client.received.some((m: ServerMessage) => m.type === 'game:welcome');
}

async function joinGame(running: Running, username: string): Promise<IMemoryClient> {
  const client = running.transport.connect();
  clients.push(client);
  client.send({ type: 'player:join', username });
  await until(() => hasWelcome(client));
  return client;
}

function idOf(client: IMemoryClient): string {
  const welcome = client.received.find((m: ServerMessage) => m.type === 'game:welcome');
  if (welcome === undefined || welcome.type !== 'game:welcome') {
    throw new Error('Expected a game:welcome.');
  }
  return welcome.data.playerId;
}

describe('getPlayers', () => {
  it('answers an empty list before the engine starts', async () => {
    const { engine } = await boot(false);
    expect(engine.getPlayers()).toEqual([]);
  });

  it('answers an empty list when the engine is running and nobody has joined', async () => {
    const { engine } = await boot();
    expect(engine.getPlayers()).toEqual([]);
  });

  it('answers an empty list after the engine stops', async () => {
    const running = await boot();
    await joinGame(running, 'ada');
    expect(running.engine.getPlayers()).toHaveLength(1);
    await running.engine.stop();
    expect(running.engine.getPlayers()).toEqual([]);
  });

  it('lists every joined player', async () => {
    const running = await boot();
    const ada = await joinGame(running, 'ada');
    const bob = await joinGame(running, 'bob');
    expect(running.engine.getPlayers()).toEqual(
      expect.arrayContaining([
        { id: idOf(ada), username: 'ada' },
        { id: idOf(bob), username: 'bob' },
      ]),
    );
    expect(running.engine.getPlayers()).toHaveLength(2);
  });

  it('lists players across rooms', async () => {
    const running = await boot();
    const ada = await joinGame(running, 'ada');
    const bob = await joinGame(running, 'bob');
    ada.send({ type: 'player:command', input: 'go east' });
    await until(() => running.engine.getPlayerRoomId(idOf(ada)) === 'annex');
    expect(running.engine.getPlayerRoomId(idOf(bob))).toBe('hub');
    expect(running.engine.getPlayers().map((p) => p.username).sort()).toEqual(['ada', 'bob']);
  });

  it('stops listing a player who disconnects', async () => {
    const running = await boot();
    const ada = await joinGame(running, 'ada');
    const bob = await joinGame(running, 'bob');
    ada.close();
    await until(() => running.engine.getPlayers().length === 1);
    expect(running.engine.getPlayers()).toEqual([{ id: idOf(bob), username: 'bob' }]);
  });

  it('lists exactly the public projection and nothing else', async () => {
    const running = await boot();
    await joinGame(running, 'ada');
    const [entry, ...rest] = running.engine.getPlayers();
    expect(rest).toEqual([]);
    expect(Object.keys(entry ?? {}).sort()).toEqual(['id', 'username']);
  });

  it('returns a different array on every call', async () => {
    const running = await boot();
    await joinGame(running, 'ada');
    expect(running.engine.getPlayers()).not.toBe(running.engine.getPlayers());
  });

  it('is not affected by a caller mutating an earlier result', async () => {
    const running = await boot();
    const ada = await joinGame(running, 'ada');
    const first = running.engine.getPlayers();
    first.length = 0;
    first.push({ id: 'forged', username: 'forged' });
    expect(running.engine.getPlayers()).toEqual([{ id: idOf(ada), username: 'ada' }]);
    expect(running.engine.getPlayer(idOf(ada))).toEqual({ id: idOf(ada), username: 'ada' });
  });

  it('is not affected by a caller mutating an entry of an earlier result', async () => {
    const running = await boot();
    const ada = await joinGame(running, 'ada');
    const [entry] = running.engine.getPlayers();
    if (entry === undefined) {
      throw new Error('Expected one player.');
    }
    entry.username = 'changed';
    expect(running.engine.getPlayers()).toEqual([{ id: idOf(ada), username: 'ada' }]);
  });
});
