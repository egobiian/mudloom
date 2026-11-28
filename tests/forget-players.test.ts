import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { setImmediate, setTimeout } from 'node:timers';

import { afterEach, describe, expect, it } from 'vitest';

// Straight from source by relative .ts path, like every other suite here.
import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type { ServerMessage } from '../packages/server/src/net/transport.ts';
import type { IStores } from '../packages/server/src/persistence/stores.ts';
// Every engine here is in memory: nothing reaches the project's own data/.
import { makeSqliteStores } from '../packages/storage-sqlite/src/index.ts';
import { MemoryTransport } from '../packages/transport-memory/src/index.ts';
import type { IMemoryClient } from '../packages/transport-memory/src/index.ts';

const PULSE_MS = 5;
const LONG_GRACE = 40;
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
// is a failure that names what never happened and not a hung suite.
async function waitFor(what: string, condition: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + DEADLINE_MS;
  while (!(await condition())) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${what}.`);
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 1);
    });
  }
}

// Two rooms: the player starts in the hub and the sword lies in the yard. The
// yard's leave hook and the world's onPlayerLeave both report what they can
// still read about the leaver to whoever is left in the yard, which is how a
// test sees the hooks run before anything is forgotten.
const HUB_SOURCE = `
export default { id: 'hub', name: 'Hub', start: true, exits: { north: 'yard' } };
`;

const YARD_SOURCE = `
export default {
  id: 'yard',
  name: 'Yard',
  exits: { south: 'hub' },
  onLeave(playerId, engine) {
    const carried = engine.getInventory(playerId)?.length ?? -1;
    engine.broadcastToRoom('yard', {
      type: 'system',
      content: 'room-leave:' + String(carried) + ':' + String(engine.getPlayerValue(playerId, 'mood')),
    });
  },
};
`;

const SWORD_SOURCE = `
export default { id: 'sword', name: 'Sword', description: 'A plain sword.', spawn: ['yard', 'yard'] };
`;

const WORLD_SOURCE = `
export default {
  onPlayerLeave(playerId, engine) {
    const carried = engine.getInventory(playerId)?.length ?? -1;
    engine.broadcastToRoom('yard', {
      type: 'system',
      content: 'world-leave:' + String(carried) + ':' + String(engine.getPlayerValue(playerId, 'mood')),
    });
  },
};
`;

// Walks to the yard, takes the sword and sets a value: one of everything a
// character can carry.
const ARM_SOURCE = `
export default {
  name: 'arm',
  description: 'Goes to the yard, takes the sword and sets a mood.',
  usage: 'arm',
  execute(playerId, _args, engine) {
    engine.movePlayerTo(playerId, 'yard');
    engine.takeItem(playerId, 'sword');
    engine.setPlayerValue(playerId, 'mood', 'cheerful');
  },
};
`;

const directories: string[] = [];
const stoppers: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stoppers.splice(0)) {
    await stop();
  }
  for (const dir of directories.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

// A fresh directory per test: Node caches an import by URL.
async function makeWorldDir(): Promise<string> {
  const dir = await mkdtemp(joinPath(tmpdir(), 'mudloom-forget-players-'));
  directories.push(dir);
  for (const sub of ['rooms', 'items', 'commands']) {
    await mkdir(joinPath(dir, sub));
  }
  await writeFile(joinPath(dir, 'rooms', 'hub.ts'), HUB_SOURCE, 'utf8');
  await writeFile(joinPath(dir, 'rooms', 'yard.ts'), YARD_SOURCE, 'utf8');
  await writeFile(joinPath(dir, 'items', 'sword.ts'), SWORD_SOURCE, 'utf8');
  await writeFile(joinPath(dir, 'world.ts'), WORLD_SOURCE, 'utf8');
  await writeFile(joinPath(dir, 'commands', 'arm.ts'), ARM_SOURCE, 'utf8');
  return dir;
}

interface RigOptions {
  forget?: boolean;
  grace?: number;
}

interface Rig {
  readonly engine: GameEngine;
  readonly transport: MemoryTransport;
  readonly stores: IStores;
  connect(): IMemoryClient;
  join(username: string): Promise<IMemoryClient>;
}

async function makeRig(options: RigOptions = {}): Promise<Rig> {
  const dir = await makeWorldDir();
  const transport = new MemoryTransport();
  const stores = makeSqliteStores({ dbPath: ':memory:', logger: silentLogger });
  const engine = new GameEngine({
    name: 'Forget Players Test World',
    gamePath: dir,
    logger: silentLogger,
    stores,
    transports: [transport],
    pulseMs: PULSE_MS,
    ...(options.forget === undefined ? {} : { forgetPlayersOnLeave: options.forget }),
    ...(options.grace === undefined ? {} : { reconnectGracePulses: options.grace }),
  });

  const clients: IMemoryClient[] = [];
  stoppers.push(async () => {
    for (const client of clients) {
      client.close();
    }
    await engine.stop();
  });

  await engine.loadWorld();
  await engine.start();

  const connect = (): IMemoryClient => {
    const client = transport.connect();
    clients.push(client);
    return client;
  };

  return {
    engine,
    transport,
    stores,
    connect,
    join: async (username) => {
      const client = connect();
      client.send({ type: 'player:join', username });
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

function playerIdOf(client: IMemoryClient): string {
  const welcome = client.received.find((message) => message.type === 'game:welcome');
  if (welcome === undefined || welcome.type !== 'game:welcome') {
    throw new Error('Expected a game:welcome.');
  }
  return welcome.data.playerId;
}

function isOnline(engine: GameEngine, username: string): boolean {
  return engine.getPlayers().some((player) => player.username === username);
}

async function arm(client: IMemoryClient): Promise<void> {
  client.send({ type: 'player:command', input: 'arm' });
  await settle();
}

describe('forgetPlayersOnLeave', () => {
  describe('a session that ends for good', () => {
    it('after a quit, the same name joins as a new player: new id, start room, nothing carried, no values', async () => {
      const { engine, stores, join } = await makeRig({ forget: true });
      const first = await join('Ada');
      const firstId = playerIdOf(first);
      await arm(first);
      expect(engine.getPlayerRoomId(firstId)).toBe('yard');
      expect(engine.getInventory(firstId)).toHaveLength(1);
      expect(engine.getPlayerValue(firstId, 'mood')).toBe('cheerful');

      first.send({ type: 'player:command', input: 'quit' });
      await settle();
      const second = await join('Ada');
      const secondId = playerIdOf(second);

      expect(secondId).not.toBe(firstId);
      expect(engine.getPlayerRoomId(secondId)).toBe('hub');
      expect(engine.getInventory(secondId)).toEqual([]);
      expect(engine.getPlayerValue(secondId, 'mood')).toBeUndefined();
      expect(engine.getPlayerValue(firstId, 'mood')).toBeUndefined();

      const players = await stores.players.listAll();
      expect(players.map((player) => player.id)).toEqual([secondId]);
      await waitFor('the carried item row to be deleted', async () =>
        (await stores.items.listAll()).every((item) => item.holder.kind !== 'player'),
      );
      const items = await stores.items.listAll();
      expect(items.filter((item) => item.holder.kind === 'player')).toEqual([]);
      const values = await stores.players.listValues();
      expect(values.filter((row) => row.playerId === firstId)).toEqual([]);
    });

    it('after a dropped connection with no grace, the same name joins as a new player and the rows are gone', async () => {
      const { engine, stores, join } = await makeRig({ forget: true });
      const first = await join('Ada');
      const firstId = playerIdOf(first);
      await arm(first);

      first.close();
      await waitFor('the drop to end the session', () => !isOnline(engine, 'Ada'));
      const second = await join('Ada');
      const secondId = playerIdOf(second);

      expect(secondId).not.toBe(firstId);
      expect(engine.getPlayerRoomId(secondId)).toBe('hub');
      expect(engine.getInventory(secondId)).toEqual([]);
      expect(engine.getPlayerValue(secondId, 'mood')).toBeUndefined();
      const players = await stores.players.listAll();
      expect(players.map((player) => player.id)).toEqual([secondId]);
      await waitFor('the carried item row to be deleted', async () =>
        (await stores.items.listAll()).every((item) => item.holder.kind !== 'player'),
      );
    });

    it('a join sent in the same tick as the quit still yields a new player', async () => {
      const { engine, stores, connect, join } = await makeRig({ forget: true });
      const first = await join('Ada');
      const firstId = playerIdOf(first);
      await arm(first);

      const second = connect();
      first.send({ type: 'player:command', input: 'quit' });
      second.send({ type: 'player:join', username: 'ada' });
      await settle();
      await settle();

      const secondId = playerIdOf(second);
      expect(secondId).not.toBe(firstId);
      expect(engine.getPlayerRoomId(secondId)).toBe('hub');
      expect(engine.getInventory(secondId)).toEqual([]);
      expect(engine.getPlayerValue(secondId, 'mood')).toBeUndefined();
      const players = await stores.players.listAll();
      expect(players.map((player) => player.id)).toEqual([secondId]);
    });

    it('the room and world leave hooks still see the inventory and the values on the way out', async () => {
      const { join } = await makeRig({ forget: true });
      const watcher = await join('Bea');
      await arm(watcher);
      const leaver = await join('Ada');
      await arm(leaver);

      leaver.send({ type: 'player:command', input: 'quit' });
      await settle();

      expect(outputs(watcher)).toContain('room-leave:1:cheerful');
      expect(outputs(watcher)).toContain('world-leave:1:cheerful');
    });

    it('another connected player keeps their id, items and values when someone else is forgotten', async () => {
      const { engine, stores, join } = await makeRig({ forget: true });
      const bea = await join('Bea');
      const beaId = playerIdOf(bea);
      await arm(bea);
      const ada = await join('Ada');
      ada.send({ type: 'player:command', input: 'quit' });
      await settle();
      await join('Ada');
      await settle();

      expect(isOnline(engine, 'Bea')).toBe(true);
      expect(engine.getInventory(beaId)).toHaveLength(1);
      expect(engine.getPlayerValue(beaId, 'mood')).toBe('cheerful');
      expect(engine.getPlayerRoomId(beaId)).toBe('yard');
      const row = await stores.players.findByUsername('Bea');
      expect(row?.id).toBe(beaId);
      const carried = (await stores.items.listAll()).filter((item) => item.holder.kind === 'player');
      expect(carried).toHaveLength(1);
    });
  });

  describe('with a reconnect grace', () => {
    it('a reclaim within the hold keeps the same id, room, inventory and values', async () => {
      const { engine, stores, join } = await makeRig({ forget: true, grace: LONG_GRACE });
      const first = await join('Ada');
      const firstId = playerIdOf(first);
      await arm(first);

      first.close();
      await settle();
      const second = await join('Ada');

      expect(playerIdOf(second)).toBe(firstId);
      expect(engine.getPlayerRoomId(firstId)).toBe('yard');
      expect(engine.getInventory(firstId)).toHaveLength(1);
      expect(engine.getPlayerValue(firstId, 'mood')).toBe('cheerful');
      const row = await stores.players.findByUsername('Ada');
      expect(row?.id).toBe(firstId);
    });

    it('a hold that expires forgets the player: the next join is a new one', async () => {
      const { engine, stores, join } = await makeRig({ forget: true, grace: SHORT_GRACE });
      const first = await join('Ada');
      const firstId = playerIdOf(first);
      await arm(first);

      first.close();
      await waitFor('the hold to expire', () => !isOnline(engine, 'Ada'));
      const second = await join('Ada');
      const secondId = playerIdOf(second);

      expect(secondId).not.toBe(firstId);
      expect(engine.getPlayerRoomId(secondId)).toBe('hub');
      expect(engine.getInventory(secondId)).toEqual([]);
      expect(engine.getPlayerValue(secondId, 'mood')).toBeUndefined();
      const players = await stores.players.listAll();
      expect(players.map((player) => player.id)).toEqual([secondId]);
    });
  });

  describe('the default', () => {
    it('without the option, a quit followed by a join resumes the same id and room', async () => {
      const { engine, join } = await makeRig();
      const first = await join('Ada');
      const firstId = playerIdOf(first);
      await arm(first);

      first.send({ type: 'player:command', input: 'quit' });
      await settle();
      const second = await join('Ada');

      expect(playerIdOf(second)).toBe(firstId);
      expect(engine.getPlayerRoomId(firstId)).toBe('yard');
      expect(engine.getInventory(firstId)).toHaveLength(1);
      expect(engine.getPlayerValue(firstId, 'mood')).toBe('cheerful');
    });
  });

  describe('validation', () => {
    it('a non-boolean forgetPlayersOnLeave throws at construction, naming the option', () => {
      expect(
        () =>
          new GameEngine({
            name: 'Bad Option World',
            gamePath: '/nonexistent',
            logger: silentLogger,
            stores: makeSqliteStores({ dbPath: ':memory:', logger: silentLogger }),
            transports: [new MemoryTransport()],
            forgetPlayersOnLeave: 'false' as unknown as boolean,
          }),
      ).toThrow(/forgetPlayersOnLeave/);
    });
  });
});
