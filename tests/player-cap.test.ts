import { createConnection } from 'node:net';
import type { Socket as NetSocket } from 'node:net';
import { join as joinPath } from 'node:path';
import { setImmediate, setTimeout } from 'node:timers';

import { afterEach, describe, expect, it } from 'vitest';

import type { JoinRejection } from '@mudloom/shared';
import { PROTOCOL_VERSION } from '@mudloom/shared';
import { io as ioClient } from 'socket.io-client';
import type { Socket } from 'socket.io-client';

// Straight from source by relative .ts path, like every other suite here, so
// this file never depends on a build.
import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type { ServerMessage } from '../packages/server/src/net/transport.ts';
import type { IPlayerStore, IStores } from '../packages/server/src/persistence/stores.ts';
// Every engine here is in memory: nothing reaches the project's own data/.
import { makeSqliteStores } from '../packages/storage-sqlite/src/index.ts';
import { MemoryTransport } from '../packages/transport-memory/src/index.ts';
import type { IMemoryClient } from '../packages/transport-memory/src/index.ts';
import { SocketIOTransport } from '../packages/transport-socketio/src/index.ts';
import { TelnetTransport } from '../packages/transport-telnet/src/index.ts';

const PULSE_MS = 5;
const LONG_GRACE = 40;
const DEADLINE_MS = 3000;

const silentLogger: ILogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

// The repository's own game/: this suite has no world of its own to author, and
// the shipped one already has a start room, which is all a join needs.
const gamePath = joinPath(import.meta.dirname, '..', 'game');

function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

// Waits on an observed condition and gives up at a deadline, so a regression is
// a failure that names what never happened and not a hung suite. Used for the
// real wires and for a hold's expiry, never to wait out a duration.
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

// A promise the test releases on its own signal rather than on a timer.
interface Deferred {
  readonly promise: Promise<void>;
  resolve(): void;
}

function makeDeferred(): Deferred {
  let release: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, resolve: () => release() };
}

// Delegates everything to the real store except findByUsername, which waits for
// `gate` first and rejects for the names in `failing`. node:sqlite is
// synchronous, so on the plain store a join never stays pending long enough for
// another to arrive behind it; this is what parks one mid-flight.
function withGatedFind(stores: IStores, gate: Deferred, failing: readonly string[]): IStores {
  const players: IPlayerStore = {
    listAll: () => stores.players.listAll(),
    async findByUsername(username) {
      await gate.promise;
      if (failing.includes(username)) {
        throw new Error('the store failed on purpose');
      }
      return stores.players.findByUsername(username);
    },
    create: (player) => stores.players.create(player),
    setRoom: (playerId, roomId) => stores.players.setRoom(playerId, roomId),
    touch: (playerId) => stores.players.touch(playerId),
    listValues: () => stores.players.listValues(),
    setValue: (playerId, key, value) => stores.players.setValue(playerId, key, value),
    delete: (playerId) => stores.players.delete(playerId),
  };
  return {
    players,
    items: stores.items,
    open: () => stores.open(),
    close: () => stores.close(),
  };
}

const stoppers: (() => Promise<void>)[] = [];

afterEach(async () => {
  // Every client closed and every engine stopped, even after a failed
  // assertion: a suite that hangs here is something holding the event loop.
  for (const stop of stoppers.splice(0)) {
    await stop();
  }
});

interface RigOptions {
  maxPlayers?: number;
  grace?: number;
  forget?: boolean;
  // Wraps the in-memory stores, for the tests that gate or fail the store.
  wrapStores?: (stores: IStores) => IStores;
}

interface Rig {
  readonly engine: GameEngine;
  connect(): IMemoryClient;
  // A fresh connection that has sent its join and let the engine answer.
  join(username: string): Promise<IMemoryClient>;
}

async function makeRig(options: RigOptions = {}): Promise<Rig> {
  const transport = new MemoryTransport();
  const raw = makeSqliteStores({ dbPath: ':memory:', logger: silentLogger });
  const stores = options.wrapStores === undefined ? raw : options.wrapStores(raw);
  // Spread only when given: an explicit undefined is not a missing key under
  // exactOptionalPropertyTypes, and a missing key is what leaving the option
  // out means.
  const engine = new GameEngine({
    name: 'Player Cap Test World',
    gamePath,
    logger: silentLogger,
    stores,
    transports: [transport],
    pulseMs: PULSE_MS,
    ...(options.maxPlayers === undefined ? {} : { maxPlayers: options.maxPlayers }),
    ...(options.grace === undefined ? {} : { reconnectGracePulses: options.grace }),
    ...(options.forget === undefined ? {} : { forgetPlayersOnLeave: options.forget }),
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
    connect,
    join: async (username) => {
      const client = connect();
      client.send({ type: 'player:join', username });
      await settle();
      return client;
    },
  };
}

function rejectionOf(client: IMemoryClient): JoinRejection | undefined {
  const rejected = client.received.find((message) => message.type === 'game:rejected');
  return rejected !== undefined && rejected.type === 'game:rejected' ? rejected.data : undefined;
}

function welcomes(client: IMemoryClient): number {
  return client.received.filter((message) => message.type === 'game:welcome').length;
}

function playerIdOf(client: IMemoryClient): string {
  const welcome = client.received.find((message) => message.type === 'game:welcome');
  if (welcome === undefined || welcome.type !== 'game:welcome') {
    throw new Error('Expected a game:welcome.');
  }
  return welcome.data.playerId;
}

function seated(engine: GameEngine): string[] {
  return engine
    .getPlayers()
    .map((player) => player.username)
    .sort();
}

function isOnline(engine: GameEngine, username: string): boolean {
  return seated(engine).includes(username);
}

function outputs(client: IMemoryClient): string[] {
  return client.received.flatMap((message: ServerMessage) =>
    message.type === 'game:output' ? [message.data.content] : [],
  );
}

describe('a game under its player cap', () => {
  it('seats every join until the cap is reached', async () => {
    const { engine, join } = await makeRig({ maxPlayers: 2 });

    const ada = await join('Ada');
    const bea = await join('Bea');

    expect(welcomes(ada)).toBe(1);
    expect(welcomes(bea)).toBe(1);
    expect(rejectionOf(ada)).toBeUndefined();
    expect(rejectionOf(bea)).toBeUndefined();
    expect(seated(engine)).toEqual(['Ada', 'Bea']);
  });
});

describe('a game at its player cap', () => {
  it('refuses the next join as full, and does not seat it', async () => {
    const { engine, join } = await makeRig({ maxPlayers: 2 });
    await join('Ada');
    const bea = await join('Bea');

    const cleo = await join('Cleo');

    expect(rejectionOf(cleo)).toEqual({ reason: 'full' });
    expect(welcomes(cleo)).toBe(0);
    expect(seated(engine)).toEqual(['Ada', 'Bea']);
    expect(engine.getRoom('town-square')?.players.map((player) => player.username).sort()).toEqual([
      'Ada',
      'Bea',
    ]);

    bea.send({ type: 'player:command', input: 'who' });
    const who = outputs(bea).at(-1) ?? '';
    expect(who).toContain('Online (2):');
    expect(who).not.toContain('Cleo');
  });

  it('lets the refused connection join later on the same connection once there is room', async () => {
    const { engine, connect, join } = await makeRig({ maxPlayers: 1 });
    const ada = await join('Ada');
    const cleo = connect();
    cleo.send({ type: 'player:join', username: 'Cleo' });
    await settle();
    expect(rejectionOf(cleo)).toEqual({ reason: 'full' });

    ada.send({ type: 'player:command', input: 'quit' });
    await settle();
    cleo.send({ type: 'player:join', username: 'Cleo' });
    await settle();

    expect(welcomes(cleo)).toBe(1);
    expect(seated(engine)).toEqual(['Cleo']);
  });

  it('answers name-taken, not full, for a name already in use', async () => {
    const { engine, join } = await makeRig({ maxPlayers: 1 });
    await join('Ada');

    const intruder = await join('ADA');

    expect(rejectionOf(intruder)).toEqual({ reason: 'name-taken' });
    expect(seated(engine)).toEqual(['Ada']);
  });

  it('answers invalid-name, not full, for a name that breaks the rules', async () => {
    const { join } = await makeRig({ maxPlayers: 1 });
    await join('Ada');

    const blank = await join(' ');
    const spaced = await join('not a name!');

    expect(rejectionOf(blank)?.reason).toBe('invalid-name');
    expect(rejectionOf(spaced)?.reason).toBe('invalid-name');
  });
});

describe('a place freed at the cap', () => {
  it('lets the next join in after a player quits', async () => {
    const { engine, join } = await makeRig({ maxPlayers: 1 });
    const ada = await join('Ada');
    const refused = await join('Bea');
    expect(rejectionOf(refused)).toEqual({ reason: 'full' });

    ada.send({ type: 'player:command', input: 'quit' });
    await settle();
    const bea = await join('Bea');

    expect(rejectionOf(bea)).toBeUndefined();
    expect(welcomes(bea)).toBe(1);
    expect(seated(engine)).toEqual(['Bea']);
  });

  it('lets the next join in after a connection closes with no grace', async () => {
    const { engine, join } = await makeRig({ maxPlayers: 1 });
    const ada = await join('Ada');

    ada.close();
    const bea = await join('Bea');

    expect(rejectionOf(bea)).toBeUndefined();
    expect(seated(engine)).toEqual(['Bea']);
  });

  it('is free again at once when forgetPlayersOnLeave is on', async () => {
    const { engine, join } = await makeRig({ maxPlayers: 1, forget: true });
    const ada = await join('Ada');

    ada.send({ type: 'player:command', input: 'quit' });
    await settle();
    const bea = await join('Bea');
    const adaAgain = await join('Ada');

    expect(rejectionOf(bea)).toBeUndefined();
    expect(seated(engine)).toEqual(['Bea']);
    // Bea now holds the one place, so the forgotten name is refused as full and
    // not as a name in use.
    expect(rejectionOf(adaAgain)).toEqual({ reason: 'full' });
  });

  it('is free again at once for a dropped connection when forgetPlayersOnLeave is on', async () => {
    const { engine, join } = await makeRig({ maxPlayers: 1, forget: true });
    const ada = await join('Ada');

    ada.close();
    const bea = await join('Bea');

    expect(rejectionOf(bea)).toBeUndefined();
    expect(seated(engine)).toEqual(['Bea']);
  });
});

describe('a game at its cap with a reconnect grace', () => {
  it('still counts a held player, so a newcomer is refused while the hold lasts', async () => {
    const { engine, join } = await makeRig({ maxPlayers: 2, grace: LONG_GRACE });
    const ada = await join('Ada');
    await join('Bea');

    ada.close();
    await waitFor('a pulse', () => engine.getPulseCount() >= 1);
    const cleo = await join('Cleo');

    expect(seated(engine)).toEqual(['Ada', 'Bea']);
    expect(rejectionOf(cleo)).toEqual({ reason: 'full' });
    expect(welcomes(cleo)).toBe(0);
  });

  it('lets the held player back in by name although the game is at its cap', async () => {
    const { engine, join } = await makeRig({ maxPlayers: 2, grace: LONG_GRACE });
    const ada = await join('Ada');
    const adaId = playerIdOf(ada);
    await join('Bea');

    ada.close();
    const cleo = await join('Cleo');
    expect(rejectionOf(cleo)).toEqual({ reason: 'full' });
    const back = await join('Ada');

    expect(rejectionOf(back)).toBeUndefined();
    expect(playerIdOf(back)).toBe(adaId);
    expect(seated(engine)).toEqual(['Ada', 'Bea']);
    // Taking the hold back took no new place, and gave none away.
    const again = await join('Dora');
    expect(rejectionOf(again)).toEqual({ reason: 'full' });
  });

  it('frees the place when the hold expires', async () => {
    const { engine, join } = await makeRig({ maxPlayers: 1, grace: 3 });
    const ada = await join('Ada');

    ada.close();
    await waitFor('the hold to expire', () => !isOnline(engine, 'Ada'));
    const bea = await join('Bea');

    expect(rejectionOf(bea)).toBeUndefined();
    expect(seated(engine)).toEqual(['Bea']);
  });
});

describe('joins that arrive together', () => {
  it('seats exactly the cap and refuses the rest as full, against a store that answers late', async () => {
    const gate = makeDeferred();
    const { engine, connect } = await makeRig({
      maxPlayers: 2,
      wrapStores: (stores) => withGatedFind(stores, gate, []),
    });
    const ada = connect();
    const bea = connect();
    const cleo = connect();

    // All three in one turn: each is parked on the store, so none is seated
    // when the next is looked at, and only the count of pending joins can tell
    // the third that the game is already spoken for.
    ada.send({ type: 'player:join', username: 'Ada' });
    bea.send({ type: 'player:join', username: 'Bea' });
    cleo.send({ type: 'player:join', username: 'Cleo' });
    gate.resolve();
    await settle();

    expect(welcomes(ada)).toBe(1);
    expect(welcomes(bea)).toBe(1);
    expect(welcomes(cleo)).toBe(0);
    expect(rejectionOf(cleo)).toEqual({ reason: 'full' });
    expect(seated(engine)).toEqual(['Ada', 'Bea']);
  });

  it('gives the place back when a pending join fails, so a later join is seated', async () => {
    const gate = makeDeferred();
    const { engine, connect, join } = await makeRig({
      maxPlayers: 1,
      wrapStores: (stores) => withGatedFind(stores, gate, ['Boom']),
    });
    const boom = connect();
    const cleo = connect();

    boom.send({ type: 'player:join', username: 'Boom' });
    cleo.send({ type: 'player:join', username: 'Cleo' });
    // Cleo met the pending join, which held the only place.
    expect(rejectionOf(cleo)).toEqual({ reason: 'full' });

    gate.resolve();
    await settle();
    await settle();
    expect(welcomes(boom)).toBe(0);
    expect(seated(engine)).toEqual([]);

    const dora = await join('Dora');

    expect(rejectionOf(dora)).toBeUndefined();
    expect(welcomes(dora)).toBe(1);
    expect(seated(engine)).toEqual(['Dora']);
  });
});

describe('a game with no maxPlayers', () => {
  it('seats as many joins as arrive', async () => {
    const { engine, join } = await makeRig();
    const clients: IMemoryClient[] = [];

    for (let index = 0; index < 25; index += 1) {
      clients.push(await join(`Player${index}`));
    }

    expect(engine.getPlayers()).toHaveLength(25);
    expect(clients.every((client) => rejectionOf(client) === undefined)).toBe(true);
    expect(clients.every((client) => welcomes(client) === 1)).toBe(true);
  });
});

describe('the maxPlayers option', () => {
  function buildWith(maxPlayers: number): GameEngine {
    return new GameEngine({
      name: 'Option Test World',
      gamePath: joinPath(import.meta.dirname, 'player-cap-never-loaded'),
      logger: silentLogger,
      stores: makeSqliteStores({ dbPath: ':memory:', logger: silentLogger }),
      transports: [],
      maxPlayers,
    });
  }

  it.each<[string, number]>([
    ['zero', 0],
    ['negative', -1],
    ['fractional', 1.5],
    ['NaN', Number.NaN],
    ['infinite', Number.POSITIVE_INFINITY],
    // The creator's source runs type-stripped, so a string can reach the
    // constructor where the compiler would have stopped it.
    ['a string', '100' as unknown as number],
  ])('refuses %s at construction, naming the option', (_label, value) => {
    expect(() => buildWith(value)).toThrow(/maxPlayers/);
  });

  it.each([1, 100000, Number.MAX_SAFE_INTEGER])('accepts %s', (value) => {
    expect(() => buildWith(value)).not.toThrow();
  });
});

describe('a refusal over the real wires', () => {
  it('reaches a socket.io client as game:rejected with the reason full', async () => {
    const transport = new SocketIOTransport({ port: 0 });
    const engine = new GameEngine({
      name: 'Player Cap Socket World',
      gamePath,
      logger: silentLogger,
      stores: makeSqliteStores({ dbPath: ':memory:', logger: silentLogger }),
      transports: [transport],
      maxPlayers: 1,
    });
    const sockets: Socket[] = [];
    stoppers.push(async () => {
      for (const socket of sockets) {
        socket.close();
      }
      await engine.stop();
    });
    await engine.loadWorld();
    await engine.start();
    const port = transport.getPort();
    if (port === undefined) {
      throw new Error('Transport has no bound port; did start() run?');
    }

    const open = (): Promise<Socket> =>
      new Promise((resolve, reject) => {
        const socket = ioClient(`http://localhost:${port}`, {
          reconnection: false,
          transports: ['websocket'],
        });
        sockets.push(socket);
        socket.once('connect', () => resolve(socket));
        socket.once('connect_error', (error: Error) => reject(error));
      });
    const outcome = (socket: Socket, username: string): Promise<string | JoinRejection> =>
      new Promise((resolve) => {
        socket.once('game:welcome', () => resolve('welcome'));
        socket.once('game:rejected', (payload: JoinRejection) => resolve(payload));
        socket.emit('player:join', { username, protocol: PROTOCOL_VERSION });
      });

    const first = await open();
    const second = await open();
    expect(await outcome(first, 'Ada')).toBe('welcome');

    expect(await outcome(second, 'Bea')).toEqual({ reason: 'full' });
    expect(engine.getPlayers().map((player) => player.username)).toEqual(['Ada']);
  });

  it('is printed to a telnet client as a line it can answer by typing a name again', async () => {
    const transport = new TelnetTransport({ port: 0 });
    const engine = new GameEngine({
      name: 'Player Cap Telnet World',
      gamePath,
      logger: silentLogger,
      stores: makeSqliteStores({ dbPath: ':memory:', logger: silentLogger }),
      transports: [transport],
      maxPlayers: 1,
    });
    const sockets: NetSocket[] = [];
    stoppers.push(async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await engine.stop();
    });
    await engine.loadWorld();
    await engine.start();
    const port = transport.getPort();
    if (port === undefined) {
      throw new Error('Telnet has no bound port; did start() run?');
    }

    const open = async (): Promise<{ socket: NetSocket; text: () => string }> => {
      let received = '';
      const socket = createConnection({ port, host: '127.0.0.1' });
      sockets.push(socket);
      socket.on('data', (chunk: Buffer) => {
        received += chunk.toString('utf8');
      });
      await new Promise<void>((resolve, reject) => {
        socket.once('error', reject);
        socket.once('connect', resolve);
      });
      return { socket, text: () => received };
    };

    const first = await open();
    first.socket.write('Ada\n');
    await waitFor('Ada to be seated', () => isOnline(engine, 'Ada'));

    const second = await open();
    second.socket.write('Bea\n');
    await waitFor('the refusal', () =>
      second.text().includes('The game is full. Type your name again in a little while.'),
    );
    expect(isOnline(engine, 'Bea')).toBe(false);

    // The refusal returned the connection to asking for a name, so typing one
    // again is a join, and succeeds once a place is free.
    first.socket.destroy();
    await waitFor('Ada to leave', () => !isOnline(engine, 'Ada'));
    second.socket.write('Bea\n');
    await waitFor('Bea to be seated', () => isOnline(engine, 'Bea'));
  });

  // describeRejection lives in packages/client/src/components/LoginScreen.tsx,
  // a React component: the tests project compiles only .ts files and has no JSX
  // setting, so it cannot import that module, and no existing suite covers
  // describeRejection either. The client sentence for `full` is not tested here.
});
