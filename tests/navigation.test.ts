import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { GameOutput, IRoomState, WelcomePayload } from '@mudloom/shared';
import { PROTOCOL_VERSION } from '@mudloom/shared';
import { io as ioClient } from 'socket.io-client';
import type { Socket } from 'socket.io-client';

// Not exported from @mudloom/server's public entry point on purpose, the same
// reasoning tests/multiplayer.test.ts and tests/commands.test.ts give for
// their own imports: straight from source by relative .ts path, so this file
// never depends on packages/server having been built.
import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import { resolveDirection } from '../packages/server/src/world/directions.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
// Every engine in this file gets its own in-memory database: isolation with
// nothing on disk, no shared state between test files and no cleanup step, the
// same way port: 0 gets an isolated port. Nothing here ever reaches the
// project's own data/.
import { makeSqliteStores } from '../packages/storage-sqlite/src/index.ts';

// The transport both engines in this file open sockets through. Imported by
// its real .ts extension, the same reasoning as every relative import above:
// this file runs as authored, and tests/tsconfig.json allows the extension.
import { SocketIOTransport } from '../packages/transport-socketio/src/index.ts';

// Read-only, the same reasoning tests/commands.test.ts gives for its own
// import of game/commands/look.ts: these are the one piece of world content
// this file names by id, so a few assertions read the real prose back out of
// it instead of duplicating it as a string literal that could drift.
import darkCaveDef from '../game/rooms/dark-cave.ts';
import forestPathDef from '../game/rooms/forest-path.ts';
import tavernDef from '../game/rooms/tavern.ts';
import townSquareDef from '../game/rooms/town-square.ts';

// Injected so the suite never prints the engine's own output, the same
// reasoning tests/multiplayer.test.ts gives.
const silentLogger: ILogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

// Anchored to the module, not the working directory, the same reasoning
// tests/multiplayer.test.ts gives for its own gamePath. Points at the
// repository's own game/, never a fixture copy: this suite has no world of
// its own to author for the shipped rooms, and the real one already has the
// four-room layout these cases walk.
const gamePath = join(import.meta.dirname, '..', 'game');

type TestSocket = Socket;

// The tavern is the one room this file quotes prose from, so its two optional
// fields are narrowed once here rather than at every call site: the room
// really does declare both, and a fixture that stopped doing so would be a
// world change this suite should fail loudly on, not silently skip past.
if (tavernDef.description === undefined || tavernDef.detail === undefined) {
  throw new Error(
    'This suite assumes game/rooms/tavern.ts declares both a description and a detail.',
  );
}
const tavernDescription: string = tavernDef.description;
const tavernDetail: string = tavernDef.detail;

// Connects and resolves once socket.io has confirmed the connection, the same
// reasoning and the same shape as tests/multiplayer.test.ts's openClient.
// Parameterised on the port and the client list so both engines in this file
// — the shared one and the throwaway broken-world one — can share one
// implementation instead of two copies that could drift.
// getPort() answers `number | undefined`, since the one way to be absent is
// that nothing is listening. Both engines below connect a client right after
// start(), and have nothing to do with that case but fail loudly at it:
// thrown here rather than asserted with a non-null assertion, so a transport
// that never bound a port fails at the line that proves it instead of three
// assertions later with a confusing message about a connection that never
// opened.
function requireBoundPort(transport: SocketIOTransport): number {
  const boundPort = transport.getPort();
  if (boundPort === undefined) {
    throw new Error('Transport has no bound port; did start() run?');
  }
  return boundPort;
}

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

// A join that is always expected to succeed: every test in this file is about
// what happens once a player is already standing somewhere, never about the
// join itself — tests/multiplayer.test.ts already owns that surface.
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

// Only the players list is expected to differ between two moves into the same
// room: who else is standing there depends on which other tests happened to
// run first, since the world persists across this file's tests by design.
// Everything else about a destination's state is what "the same result" means
// when two different ways of typing a direction are compared against it.
function withoutPlayers(room: IRoomState): Omit<IRoomState, 'players'> {
  const { players: _players, ...rest } = room;
  return rest;
}

describe('navigation', () => {
  let engine: GameEngine;
  let port: number;
  // Every socket opened by any test in this file, closed once at the very
  // end — the same reasoning tests/multiplayer.test.ts gives for its own
  // list: one engine per file means the rooms persist across tests by
  // design, so a socket a test does not explicitly close simply keeps
  // sitting in whichever room it last moved to.
  const clients: TestSocket[] = [];

  beforeAll(async () => {
    const transport = new SocketIOTransport({ port: 0 });
    engine = new GameEngine({
      name: 'Navigation Test World',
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

  function openClient(): Promise<TestSocket> {
    return openClientOn(port, clients);
  }

  describe('go, bare words and abbreviations', () => {
    it('moves a player from town-square to the tavern with "go north"', async () => {
      const socket = await openClient();
      const welcome = await joinAndAwaitWelcome(socket, 'GoNorth');
      expect(welcome.room.id).toBe('town-square');

      const updated = nextRoomUpdate(socket);
      sendCommand(socket, 'go north');
      const room = await updated;

      expect(room.id).toBe('tavern');
      expect(room.name).toBe(tavernDef.name);
    });

    it('answers a bare "north" the same way as "go north"', async () => {
      const goer = await openClient();
      await joinAndAwaitWelcome(goer, 'GoNorthRef1');
      const goUpdated = nextRoomUpdate(goer);
      sendCommand(goer, 'go north');
      const goRoom = await goUpdated;

      const bare = await openClient();
      await joinAndAwaitWelcome(bare, 'BareNorth');
      const bareUpdated = nextRoomUpdate(bare);
      sendCommand(bare, 'north');
      const bareRoom = await bareUpdated;

      expect(withoutPlayers(bareRoom)).toEqual(withoutPlayers(goRoom));
    });

    it('answers "go n" the same way as "go north"', async () => {
      const full = await openClient();
      await joinAndAwaitWelcome(full, 'GoNorthRef2');
      const fullUpdated = nextRoomUpdate(full);
      sendCommand(full, 'go north');
      const fullRoom = await fullUpdated;

      const abbreviated = await openClient();
      await joinAndAwaitWelcome(abbreviated, 'GoN');
      const abbreviatedUpdated = nextRoomUpdate(abbreviated);
      sendCommand(abbreviated, 'go n');
      const abbreviatedRoom = await abbreviatedUpdated;

      expect(withoutPlayers(abbreviatedRoom)).toEqual(withoutPlayers(fullRoom));
    });

    it('answers a bare "n" the same way as "north" — a declared alias, not a prefix match', async () => {
      const word = await openClient();
      await joinAndAwaitWelcome(word, 'BareNorthRef');
      const wordUpdated = nextRoomUpdate(word);
      sendCommand(word, 'north');
      const wordRoom = await wordUpdated;

      const abbreviated = await openClient();
      await joinAndAwaitWelcome(abbreviated, 'BareN');
      const abbreviatedUpdated = nextRoomUpdate(abbreviated);
      sendCommand(abbreviated, 'n');
      const abbreviatedRoom = await abbreviatedUpdated;

      expect(withoutPlayers(abbreviatedRoom)).toEqual(withoutPlayers(wordRoom));
    });
  });

  describe('the "ne" alias', () => {
    it('resolves to northeast and reaches the dark cave from the forest path', async () => {
      const socket = await openClient();
      await joinAndAwaitWelcome(socket, 'NeTraveler');

      const toForest = nextRoomUpdate(socket);
      sendCommand(socket, 'east');
      const forest = await toForest;
      expect(forest.id).toBe(forestPathDef.id);

      const toCave = nextRoomUpdate(socket);
      sendCommand(socket, 'ne');
      const cave = await toCave;

      expect(cave.id).toBe(darkCaveDef.id);
      expect(cave.name).toBe(darkCaveDef.name);
    });

    it('answers no-exit from town-square, because resolving the alias does not depend on the room having it', async () => {
      const socket = await openClient();
      await joinAndAwaitWelcome(socket, 'NeFromSquare');

      const errorOutput = nextOutput(socket);
      sendCommand(socket, 'ne');
      const output = await errorOutput;

      expect(output.type).toBe('error');
      // northeast, and not the "ne" the player actually typed: every compass
      // command hands movePlayer its own full name regardless of which
      // alias reached it, so the refusal names the direction, not the word.
      expect(output.content).toContain('northeast');
      for (const exit of Object.keys(townSquareDef.exits)) {
        expect(output.content).toContain(exit);
      }
    });
  });

  describe('room:update on a successful move', () => {
    it("carries the destination room's full state to the mover", async () => {
      const socket = await openClient();
      await joinAndAwaitWelcome(socket, 'StateCheck');

      const updated = nextRoomUpdate(socket);
      sendCommand(socket, 'go north');
      const room = await updated;

      expect(room.id).toBe(tavernDef.id);
      expect(room.name).toBe(tavernDef.name);
      expect(room.description).toBe(tavernDescription);
      expect(room.detail).toBe(tavernDetail);
      // Direction names only, never the map to a destination id — the same
      // distinction Room.toState()'s own comment draws.
      expect(room.exits).toEqual(Object.keys(tavernDef.exits));
    });
  });

  describe('a direction the room does not have', () => {
    it('answers an error naming the exits the room does have', async () => {
      const socket = await openClient();
      await joinAndAwaitWelcome(socket, 'WallWalker');

      const errorOutput = nextOutput(socket);
      sendCommand(socket, 'go up');
      const output = await errorOutput;

      expect(output.type).toBe('error');
      expect(output.content).toContain('up');
      for (const exit of Object.keys(townSquareDef.exits)) {
        expect(output.content).toContain(exit);
      }
    });
  });

  describe('occupant lists', () => {
    it('removes the mover from the origin room and adds them to the destination', async () => {
      const socket = await openClient();
      const welcome = await joinAndAwaitWelcome(socket, 'Bookkeeper');

      const updated = nextRoomUpdate(socket);
      sendCommand(socket, 'north');
      await updated;

      const origin = engine.getRoom('town-square');
      const destination = engine.getRoom('tavern');

      expect(origin?.players.some((player) => player.id === welcome.playerId)).toBe(false);
      expect(destination?.players.some((player) => player.id === welcome.playerId)).toBe(true);
    });
  });

  describe('announce', () => {
    it("sends only the destination's name, never its description or detail", async () => {
      const socket = await openClient();
      await joinAndAwaitWelcome(socket, 'Announcer');

      const narrative = nextOutput(socket);
      sendCommand(socket, 'go north');
      const output = await narrative;

      expect(output.type).toBe('narrative');
      expect(output.content).toBe(tavernDef.name);
      // The absence asserted directly, not inferred from equality to the
      // name alone: room:update above has already delivered the full state,
      // so this is the whole distinction announce exists to draw.
      expect(output.content).not.toContain(tavernDescription);
      expect(output.content).not.toContain(tavernDetail);
    });
  });

  describe('broadcast groups follow the move', () => {
    it("reaches the mover's new room and not the one they left", async () => {
      const socket = await openClient();
      const welcome = await joinAndAwaitWelcome(socket, 'GroupMover');

      const updated = nextRoomUpdate(socket);
      sendCommand(socket, 'north');
      await updated;

      const received: string[] = [];
      socket.on('game:output', (output: GameOutput) => {
        received.push(output.content);
      });

      const tavernPing = new Promise<void>((resolve) => {
        socket.on('game:output', (output: GameOutput) => {
          if (output.content === 'tavern-ping') {
            resolve();
          }
        });
      });
      engine.broadcastToRoom('tavern', { type: 'info', content: 'tavern-ping' });
      await tavernPing;

      engine.broadcastToRoom('town-square', { type: 'info', content: 'square-ping' });

      // The flush: a message addressed to this player directly is sent over
      // the same connection and arrives after anything already travelling to
      // them on it, so once it is seen, the town-square broadcast above has
      // either already arrived or never will — the same technique
      // tests/multiplayer.test.ts uses to turn "nothing yet" into "nothing
      // at all".
      const flushed = new Promise<void>((resolve) => {
        socket.on('game:output', (output: GameOutput) => {
          if (output.content === 'flush') {
            resolve();
          }
        });
      });
      engine.sendTo(welcome.playerId, { type: 'info', content: 'flush' });
      await flushed;

      expect(received).toContain('tavern-ping');
      expect(received).not.toContain('square-ping');
    });
  });

  describe('an id nobody holds', () => {
    it('answers no-player rather than throwing', () => {
      expect(engine.movePlayer('no-such-player-id', 'north')).toEqual({ status: 'no-player' });
    });
  });
});

// A pure unit, no engine and no socket involved: this is the one rule
// resolveDirection exists to enforce and the shipped world names no exit
// this way, so it cannot be observed through game/ at all.
describe('resolveDirection', () => {
  it("keeps a room's own exit named 'n' instead of expanding it to the abbreviation's compass direction", () => {
    const exits = { n: 'literal-n-room', north: 'compass-north-room' };

    expect(resolveDirection('n', exits)).toBe('n');
  });

  it('expands a bare abbreviation to the compass direction it stands for, when the room only has the long name', () => {
    expect(resolveDirection('ne', { northeast: 'dark-cave' })).toBe('northeast');
  });

  it('answers undefined for a direction the room has neither by name nor by abbreviation', () => {
    expect(resolveDirection('n', { east: 'somewhere' })).toBeUndefined();
  });

  it("folds case on both the input and the room's own exit names", () => {
    expect(resolveDirection('North', { north: 'tavern' })).toBe('north');
  });
});

// A throwaway world of this suite's own, because the shipped one declares no
// exit that names a room it does not have — WorldManager only checks that an
// exit's target is a non-empty string, deliberately not that the string
// names a real room, so this is the one way to reach movePlayer's
// 'broken-world' branch. Kept to one room and an empty commands directory,
// which is all the load path needs: no command in it is ever run, since the
// test calls engine.movePlayer() directly, the same way every world command
// does.
describe('a world whose exit names no room it declares', () => {
  let brokenEngine: GameEngine;
  let brokenPort: number;
  let brokenDir: string;
  const brokenClients: TestSocket[] = [];

  beforeAll(async () => {
    brokenDir = await mkdtemp(join(tmpdir(), 'mudloom-navigation-broken-'));
    await mkdir(join(brokenDir, 'rooms'));
    // Empty rather than absent: CommandLoader.loadCommands only fails on a
    // missing directory, not an empty one, so a world with nowhere to go and
    // nothing to type still boots — which is exactly the minimum this test
    // needs.
    await mkdir(join(brokenDir, 'commands'));
    await writeFile(
      join(brokenDir, 'rooms', 'only-room.ts'),
      [
        'export default {',
        "  id: 'only-room',",
        "  name: 'Only Room',",
        '  start: true,',
        "  exits: { nowhere: 'a-room-that-does-not-exist' },",
        '};',
        '',
      ].join('\n'),
      'utf8',
    );

    const brokenTransport = new SocketIOTransport({ port: 0 });
    brokenEngine = new GameEngine({
      name: 'Broken World',
      gamePath: brokenDir,
      logger: silentLogger,
      stores: makeSqliteStores({ dbPath: ':memory:', logger: silentLogger }),
      transports: [brokenTransport],
    });
    await brokenEngine.loadWorld();
    await brokenEngine.start();
    brokenPort = requireBoundPort(brokenTransport);
  });

  afterAll(async () => {
    for (const client of brokenClients) {
      client.close();
    }
    await brokenEngine.stop();
    await rm(brokenDir, { recursive: true, force: true });
  });

  it('answers broken-world when the only exit leads to a room the world never declared', async () => {
    const socket = await openClientOn(brokenPort, brokenClients);
    const welcome = await joinAndAwaitWelcome(socket, 'Wanderer');

    const result = brokenEngine.movePlayer(welcome.playerId, 'nowhere');

    expect(result).toEqual({ status: 'broken-world' });
  });
});
