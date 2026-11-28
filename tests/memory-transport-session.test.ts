import { join } from 'node:path';
import { setImmediate } from 'node:timers';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type {
  ChatMessage,
  GameOutput,
  IItemPublic,
  IRoomState,
  PlayerNotification,
  WelcomePayload,
} from '@mudloom/shared';

// Not exported from @mudloom/server's public entry point on purpose, the same
// reasoning every other suite in this repository gives for its own imports:
// straight from source by relative .ts path, so this file never depends on
// packages/server having been built.
import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type { ServerMessage } from '../packages/server/src/net/transport.ts';
// Every engine in this file gets its own in-memory database: isolation with
// nothing on disk, no shared state between test files and no cleanup step, the
// same way port: 0 gets an isolated port. Nothing here ever reaches the
// project's own data/.
import { makeSqliteStores } from '../packages/storage-sqlite/src/index.ts';

// The one transport this file drives, and the only thing it has in common
// with the suites beside it that open a real one: the interface. connect()
// is a plain function call, send() is a synchronous array push, and a close
// reaches the host's disconnected() before the call that triggered it
// returns — which is what lets every assertion below read a list rather
// than wait on an event. A failure here is a bug in the engine, not in a
// wire or in a loaded machine.
import { MemoryTransport } from '../packages/transport-memory/src/index.ts';
import type { IMemoryClient } from '../packages/transport-memory/src/index.ts';

// Injected so the suite never prints the engine's own output, the same
// reasoning every other suite gives for its own copy.
const silentLogger: ILogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

// Anchored to the module, not the working directory, the same reasoning
// every other suite gives for its own copy. Points at the repository's own
// game/, never a fixture: this suite has no world of its own to author, and
// the shipped one already has a start room, a plain room one hop away, and a
// room with hooks on it, which is everything a session below needs.
const gamePath = join(import.meta.dirname, '..', 'game');

// Everything below this line and above the describe block exists for one
// reason: `received` is `readonly ServerMessage[]`, and ServerMessage is the
// closed union net/transport.ts declares, so reading one entry out of the
// list means saying which of the eight it is. Narrowed on `type` — the same
// discriminant a transport switches on — rather than cast, so a message of
// the wrong shape fails at the line that expected the wrong thing, naming
// what it actually got, instead of three lines later reading a field that
// was never there.
function describeMessage(message: ServerMessage | undefined): string {
  return message === undefined ? 'nothing' : `'${message.type}'`;
}

function welcomeDataOf(message: ServerMessage | undefined): WelcomePayload {
  if (message === undefined || message.type !== 'game:welcome') {
    throw new Error(`Expected 'game:welcome', got ${describeMessage(message)}.`);
  }
  return message.data;
}

function outputDataOf(message: ServerMessage | undefined): GameOutput {
  if (message === undefined || message.type !== 'game:output') {
    throw new Error(`Expected 'game:output', got ${describeMessage(message)}.`);
  }
  return message.data;
}

function roomUpdateDataOf(message: ServerMessage | undefined): IRoomState {
  if (message === undefined || message.type !== 'room:update') {
    throw new Error(`Expected 'room:update', got ${describeMessage(message)}.`);
  }
  return message.data;
}

function chatDataOf(message: ServerMessage | undefined): ChatMessage {
  if (message === undefined || message.type !== 'room:chat') {
    throw new Error(`Expected 'room:chat', got ${describeMessage(message)}.`);
  }
  return message.data;
}

function playerLeftDataOf(message: ServerMessage | undefined): PlayerNotification {
  if (message === undefined || message.type !== 'room:playerLeft') {
    throw new Error(`Expected 'room:playerLeft', got ${describeMessage(message)}.`);
  }
  return message.data;
}

function inventoryDataOf(message: ServerMessage | undefined): IItemPublic[] {
  if (message === undefined || message.type !== 'inventory:update') {
    throw new Error(`Expected 'inventory:update', got ${describeMessage(message)}.`);
  }
  return message.data;
}

describe('a whole session on a MemoryTransport, with no socket anywhere in it', () => {
  let transport: MemoryTransport;
  let engine: GameEngine;

  // Every client any test in this file opens, closed once at the very end.
  // Not cleared between tests: one engine per file means the room and its
  // indexes persist across tests by design, the same reasoning
  // multiplayer.test.ts gives for its own copy of this list — which is why
  // tests below read the last message a connection received rather than
  // assume it is the only one that room has ever seen.
  const clients: IMemoryClient[] = [];

  beforeAll(async () => {
    transport = new MemoryTransport();
    engine = new GameEngine({
      name: 'Memory Session Test World',
      gamePath,
      logger: silentLogger,
      stores: makeSqliteStores({ dbPath: ':memory:', logger: silentLogger }),
      transports: [transport],
    });
    await engine.loadWorld();
    await engine.start();
  });

  afterAll(async () => {
    for (const client of clients) {
      client.close();
    }
    await engine.stop();
  });

  // Opens a connection and remembers it for the sweep in afterAll.
  function connect(): IMemoryClient {
    const client = transport.connect();
    clients.push(client);
    return client;
  }

  // A join with nothing to answer but a username. MemoryTransport's own
  // ClientMessage carries no protocol field at all, and net/transport.ts
  // says why: that check exists for a client bundle a browser cached past a
  // deploy, and a transport with no cache to go stale has nothing to check.
  //
  // The one thing on this transport that does not answer inside send(): a
  // join asks the store who this name belongs to, so the welcome lands on a
  // later turn. Yielding to a macrotask is what waits for it without waiting
  // on a duration — every promise the join awaits is resolved before it is
  // handed back, the store under these engines being synchronous, so the
  // whole chain has run by the time a setImmediate callback does. Every
  // other assertion in this file still reads a list, because a command is
  // still answered inside the call that sent it.
  async function joinAndWelcome(client: IMemoryClient, username: string): Promise<WelcomePayload> {
    client.send({ type: 'player:join', username });
    await new Promise<void>((settle) => {
      setImmediate(settle);
    });
    // The welcome is always first: ConnectionHandler now follows it with an
    // inventory:update on the very next line it sends, so "the last thing
    // received" no longer names the welcome — it names that inventory
    // message instead. Reading a fixed position is what still names the
    // welcome correctly regardless of what a test goes on to do afterwards.
    return welcomeDataOf(client.received[0]);
  }

  it('joining answers with game:welcome then inventory:update, and the start room the welcome carries has no start flag on it', async () => {
    const amara = connect();
    const welcome = await joinAndWelcome(amara, 'Amara');

    // Five messages, not one: the welcome, and the inventory:update, the
    // engine's empty player:stats and the group:update (null) seating a session
    // always sends immediately behind it, then the player:stats the world's
    // onPlayerJoin publishes with her health. Every index counted from a join
    // elsewhere in this file is shifted by these same four messages.
    expect(amara.received).toHaveLength(5);
    expect(welcome.room.id).toBe('town-square');
    expect(welcome.room.exits).toEqual(['north', 'east']);

    // town-square's own definition sets start: true, which is exactly the
    // field a naive `{ ...roomDef }` projection would carry straight
    // through. A real socket would drop nothing here on its own — start is
    // a boolean, and JSON.stringify keeps a boolean — so this is not a
    // check the socket suites are missing; it is one this file can make
    // directly on the object the engine built, with no client-side parsing
    // standing between the assertion and a bug.
    expect('start' in welcome.room).toBe(false);

    const self = welcome.room.players.find((player) => player.id === welcome.playerId);
    if (self === undefined) {
      throw new Error("Expected the joining player to already be in their own welcome's room.");
    }
    expect(Object.keys(self).sort()).toEqual(['id', 'username']);
  });

  it('a join is answered with the welcome and then the inventory, in that order, empty for a player who carries nothing', async () => {
    const jara = connect();
    jara.send({ type: 'player:join', username: 'Jara' });
    await new Promise<void>((settle) => {
      setImmediate(settle);
    });

    expect(jara.received).toHaveLength(5);
    // The welcome names who and where; nothing about it says what they hold.
    expect(welcomeDataOf(jara.received[0]).room.id).toBe('town-square');
    // The inventory follows on its own message, sent even though Jara owns
    // nothing — the client is told an empty list rather than told nothing,
    // so it never has to guess whether "nothing yet" means empty or unsent.
    expect(inventoryDataOf(jara.received[1])).toEqual([]);
    // And the stats follow the inventory, empty for the same reason: this is
    // the engine's own message, sent before the world's hook has had its say.
    expect(jara.received[2]).toEqual({ type: 'player:stats', data: [] });
    // Then the group, null since nobody has formed one.
    expect(jara.received[3]).toEqual({ type: 'group:update', data: null });
    // Then the hook's: the demo world publishes health, level, experience and gold for
    // every arrival, as one list.
    expect(jara.received[4]).toEqual({
      type: 'player:stats',
      data: [
        { id: 'health', label: 'Health', value: 100, max: 100 },
        { id: 'level', label: 'Level', value: 1 },
        { id: 'experience', label: 'Experience', value: 0, max: 50 },
        { id: 'gold', label: 'Gold', value: 0 },
      ],
    });
  });

  it('a command is answered with exactly one game:output naming the room', async () => {
    const boris = connect();
    await joinAndWelcome(boris, 'Boris');

    boris.send({ type: 'player:command', input: 'look' });

    // Six, not five: the welcome, its inventory:update, the two
    // player:stats and the group:update from the join, then the one game:output this command adds.
    expect(boris.received).toHaveLength(6);
    const output = outputDataOf(boris.received[5]);
    expect(output.type).toBe('narrative');
    expect(output.content).toContain('Town Square');
  });

  it('a move delivers the mover their new room, then its name — in that order', async () => {
    const cara = connect();
    await joinAndWelcome(cara, 'Cara');

    cara.send({ type: 'player:command', input: 'north' });

    // Seven: welcome, its inventory:update, the two player:stats and the
    // group:update, then the
    // room:update and output this move adds.
    expect(cara.received).toHaveLength(7);
    const room = roomUpdateDataOf(cara.received[5]);
    expect(room.id).toBe('tavern');
    expect(outputDataOf(cara.received[6])).toEqual({ type: 'narrative', content: 'Tavern' });
  });

  it('two players standing in the same room each hear the other say something, on their own connection', async () => {
    const dara = connect();
    await joinAndWelcome(dara, 'Dara');
    const elan = connect();
    await joinAndWelcome(elan, 'Elan');

    elan.send({ type: 'player:command', input: 'say hello, everyone' });

    const heardByDara = chatDataOf(dara.received[dara.received.length - 1]);
    const heardByElan = chatDataOf(elan.received[elan.received.length - 1]);

    expect(heardByDara.from).toBe('Elan');
    expect(heardByDara.message).toBe('hello, everyone');
    expect(typeof heardByDara.timestamp).toBe('number');
    // The speaker hears their own words too, by say.ts's own design, and
    // both connections read it off their own list — one call to
    // broadcastChat, appended once per occupant, each in the order it
    // arrived on that occupant's own connection.
    expect(heardByElan).toEqual(heardByDara);
  });

  it('a disconnecting player is told nothing on the way out, but the room they leave is told they left', async () => {
    const fara = connect();
    await joinAndWelcome(fara, 'Fara');
    const gus = connect();
    await joinAndWelcome(gus, 'Gus');

    gus.close();

    const departure = playerLeftDataOf(fara.received[fara.received.length - 1]);
    expect(departure.player.username).toBe('Gus');

    // Closing a connection is not a message delivered to it: Gus's own list
    // ends exactly where it started, at their own welcome and the
    // inventory:update, the two player:stats and the group:update the join sends
    // right behind it.
    expect(gus.received).toHaveLength(5);
  });

  it('quitting delivers the goodbye and then game:ended, in that order, before the connection is gone', async () => {
    const witness = connect();
    await joinAndWelcome(witness, 'Witness');
    const hana = connect();
    await joinAndWelcome(hana, 'Hana');

    hana.send({ type: 'player:command', input: 'quit' });

    // The order matters, and this list preserves it: send() is a
    // synchronous append, so these two arrived in the order quit.ts calls
    // them in, with nothing in between that could have reordered them —
    // asserted directly here rather than raced against a real close.
    const [goodbye, ended] = hana.received.slice(-2);
    expect(outputDataOf(goodbye)).toEqual({ type: 'system', content: 'Goodbye.' });
    if (ended === undefined) {
      throw new Error('Expected a message after the goodbye.');
    }
    expect(ended.type).toBe('game:ended');

    // And the connection really is gone: anything sent afterwards is
    // dropped rather than delivered, which is what proves it without
    // racing a real close event on a real wire.
    const afterQuit = hana.received.length;
    hana.send({ type: 'player:command', input: 'look' });
    expect(hana.received).toHaveLength(afterQuit);

    // quit tears the session down through the same path a disconnect does:
    // the room hears about it too, not just the quitting player.
    const departure = playerLeftDataOf(witness.received[witness.received.length - 1]);
    expect(departure.player.username).toBe('Hana');
  });

  it("a room's own hooks never reach the client, even for a room that declares two of them", async () => {
    const ivy = connect();
    await joinAndWelcome(ivy, 'Ivy');

    ivy.send({ type: 'player:command', input: 'east' });
    ivy.send({ type: 'player:command', input: 'northeast' });

    // Welcome, its inventory:update, the two player:stats and the group:update sit
    // at 0 to 4, the first move's room:update and output at 5 and 6, so the
    // second move's room:update — the arrival — lands one further on, at 7.
    const arrival = roomUpdateDataOf(ivy.received[7]);
    expect(arrival.id).toBe('dark-cave');

    // dark-cave declares both onEnter and onPulse. Over a real socket a
    // leaked function would simply vanish at JSON.stringify, which is
    // exactly why the socket suites have no equivalent of this assertion —
    // there, the check and the bug it is meant to catch would look
    // identical. Here the object the engine actually built is what the
    // list holds, so a function that slipped into it would still be
    // sitting on `arrival` for this to catch.
    expect('onEnter' in arrival).toBe(false);
    expect('onLeave' in arrival).toBe(false);
    expect('onPulse' in arrival).toBe(false);
    // detail is meant to leave the server — look.ts reads it off exactly
    // this projection — so the absence above is a choice about these three
    // keys, not a blanket strip of everything the definition declared.
    expect(typeof arrival.detail).toBe('string');
  });
});
