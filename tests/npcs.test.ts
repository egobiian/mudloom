import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { GameOutput, IEngineAPI, INPCDef, WelcomePayload } from '@mudloom/shared';

// Not exported from @mudloom/server's public entry point on purpose, the same
// reasoning every other suite in this repository gives for its own imports:
// straight from source by relative .ts path, so this file never depends on
// packages/server having been built.
import { NPC } from '../packages/server/src/entities/NPC.ts';
import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type { ServerMessage } from '../packages/server/src/net/transport.ts';
// Every engine in this file gets its own in-memory database: isolation with
// nothing on disk, no shared state between test files and no cleanup step, the
// same way port: 0 gets an isolated port. Nothing here ever reaches the
// project's own data/.
import { makeSqliteStores } from '../storage/src/index.ts';

// The one transport this file drives, the same reasoning
// tests/memory-transport-session.test.ts gives for its own import: connect()
// is a plain function call and send() is a synchronous array push, so a
// failure here is a bug in the engine or the world, never in a wire.
import { MemoryTransport } from '../transports/memory/index.ts';
import type { IMemoryClient } from '../transports/memory/index.ts';

// Injected so the suite never prints the engine's own output, the same
// reasoning every other suite gives for its own copy.
const silentLogger: ILogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

interface SentMessage {
  playerId: string;
  output: GameOutput;
}

// A minimal IEngineAPI that records what interact() sent rather than routing
// it anywhere real, the same reasoning tests/commands.test.ts's
// createFakeEngine and tests/notifications.test.ts's captureHookOutput give
// for their own stand-ins: what is under test here is NPC.interact's three
// tiers, not a whole engine.
function createRecordingEngine(): { engine: IEngineAPI; sent: SentMessage[] } {
  const sent: SentMessage[] = [];
  const engine: IEngineAPI = {
    sendTo: (playerId, output) => {
      sent.push({ playerId, output });
    },
    broadcastToRoom: () => {},
    getPlayer: () => undefined,
    getPlayerRoomId: () => undefined,
    getRoom: () => undefined,
    broadcastChat: () => {},
    movePlayer: () => ({ status: 'no-player' }),
    interactWith: () => ({ status: 'no-player' }),
    getInventory: () => undefined,
    takeItem: () => ({ status: 'no-player' }),
    dropItem: () => ({ status: 'no-player' }),
    getCommands: () => [],
  };
  return { engine, sent };
}

describe('NPC', () => {
  it('loads from the minimal definition: id, name and room, and nothing else required', () => {
    const def: INPCDef = { id: 'guard', name: 'Guard', room: 'town-square' };

    const npc = new NPC(def);

    expect(npc.id).toBe('guard');
    expect(npc.name).toBe('Guard');
    expect(npc.roomId).toBe('town-square');
  });

  it("interact runs the creator's onInteract when there is one, ahead of any dialogue it also declares", () => {
    const def: INPCDef = {
      id: 'sentry',
      name: 'Sentry',
      room: 'gate',
      // Present alongside onInteract on purpose: onInteract is the first tier
      // and the last word when it applies, so a greeting sitting right beside
      // it must never be reached.
      dialogue: { greeting: 'Move along.' },
      onInteract: (playerId, engine) => {
        engine.sendTo(playerId, {
          type: 'narrative',
          content: 'The sentry waves you through without a word.',
        });
      },
    };
    const npc = new NPC(def);
    const { engine, sent } = createRecordingEngine();

    npc.interact('player-1', engine, silentLogger);

    expect(sent).toHaveLength(1);
    expect(sent[0]?.output).toEqual({
      type: 'narrative',
      content: 'The sentry waves you through without a word.',
    });
  });

  it('with no onInteract but a dialogue.greeting, sends the greeting as the character speaking, named in from', () => {
    const def: INPCDef = {
      id: 'old-merchant',
      name: 'Old Merchant',
      room: 'town-square',
      dialogue: { greeting: 'Take your time over it.' },
    };
    const npc = new NPC(def);
    const { engine, sent } = createRecordingEngine();

    npc.interact('player-1', engine, silentLogger);

    expect(sent).toHaveLength(1);
    expect(sent[0]?.output).toEqual({
      type: 'dialogue',
      content: 'Take your time over it.',
      from: 'Old Merchant',
    });
  });

  it('with neither onInteract nor a greeting, the player is still answered rather than met with silence', () => {
    const def: INPCDef = { id: 'statue', name: 'Statue', room: 'town-square' };
    const npc = new NPC(def);
    const { engine, sent } = createRecordingEngine();

    npc.interact('player-1', engine, silentLogger);

    expect(sent).toHaveLength(1);
    expect(sent[0]?.output).toEqual({
      type: 'narrative',
      content: 'Statue does not respond.',
    });
  });

  it('toPublic() does not leak dialogue or the spawn room', () => {
    const def: INPCDef = {
      id: 'old-merchant',
      name: 'Old Merchant',
      room: 'town-square',
      description: 'A thin man behind the only stall whose awning is still up.',
      dialogue: { greeting: 'Take your time over it.' },
    };
    const npc = new NPC(def);

    const projected = npc.toPublic();
    if (projected.kind !== 'npc') {
      throw new Error(`Expected kind 'npc', got '${projected.kind}'.`);
    }

    expect(projected).toEqual({
      id: 'old-merchant',
      name: 'Old Merchant',
      kind: 'npc',
      description: 'A thin man behind the only stall whose awning is still up.',
    });
    expect('dialogue' in projected).toBe(false);
    expect('room' in projected).toBe(false);
    expect('roomId' in projected).toBe(false);
    expect('onInteract' in projected).toBe(false);
  });
});

// Every world built here lives under the OS temp directory and is removed
// once this describe block is done — never under the project's own
// game/npcs/, the same reasoning tests/world-manager.test.ts and
// tests/navigation.test.ts give for their own throwaway worlds. The shipped
// world has no two characters whose names collide on a prefix, so that case
// is built here on purpose.
describe('interactWith, resolving a name against who is actually in the room', () => {
  let engine: GameEngine;
  let transport: MemoryTransport;
  let dir: string;
  const clients: IMemoryClient[] = [];

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mudloom-npcs-'));
    await mkdir(join(dir, 'rooms'));
    // Empty rather than absent: CommandLoader.loadCommands only fails on a
    // missing directory, and no command in it is ever run — every test below
    // calls engine.interactWith() directly, the same way every world command
    // does.
    await mkdir(join(dir, 'commands'));
    await mkdir(join(dir, 'npcs'));

    await writeFile(
      join(dir, 'rooms', 'square.ts'),
      [
        'export default {',
        "  id: 'square',",
        "  name: 'Square',",
        '  start: true,',
        '  exits: {},',
        '};',
        '',
      ].join('\n'),
      'utf8',
    );

    // The exact-beats-prefix pair, built here because the shipped world has
    // no such collision: 'Guard' is not lost to 'Guard Captain' standing
    // beside it, since matchByName's exact pass answers before its prefix
    // pass is ever reached.
    await writeFile(
      join(dir, 'npcs', 'guard.ts'),
      [
        'export default {',
        "  id: 'guard',",
        "  name: 'Guard',",
        "  room: 'square',",
        '};',
        '',
      ].join('\n'),
      'utf8',
    );
    await writeFile(
      join(dir, 'npcs', 'guard-captain.ts'),
      [
        'export default {',
        "  id: 'guard-captain',",
        "  name: 'Guard Captain',",
        "  room: 'square',",
        '};',
        '',
      ].join('\n'),
      'utf8',
    );

    transport = new MemoryTransport();
    engine = new GameEngine({
      name: 'NPC Matching Test World',
      gamePath: dir,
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
    await rm(dir, { recursive: true, force: true });
  });

  function welcomeDataOf(message: ServerMessage | undefined): WelcomePayload {
    if (message === undefined || message.type !== 'game:welcome') {
      throw new Error(`Expected 'game:welcome', got ${message === undefined ? 'nothing' : `'${message.type}'`}.`);
    }
    return message.data;
  }

  // Joins a fresh player and hands back their id, which is all these tests
  // need: every one of them calls engine.interactWith() directly rather than
  // going through a world command.
  //
  // Awaited because a join asks the store who the name belongs to, so its
  // welcome lands on a later turn rather than inside send(). A macrotask is
  // what waits for it without waiting on a duration: every promise the join
  // awaits is resolved before it is handed back, the store under this engine
  // being synchronous, so the whole chain has run by the time a setImmediate
  // callback does.
  async function joinPlayer(username: string): Promise<string> {
    const client = transport.connect();
    clients.push(client);
    client.send({ type: 'player:join', username });
    await new Promise<void>((settle) => {
      setImmediate(settle);
    });
    return welcomeDataOf(client.received[0]).playerId;
  }

  it("reaches the character named exactly 'Guard' rather than the prefix match 'Guard Captain' standing beside it", async () => {
    const playerId = await joinPlayer('Wanderer');

    const result = engine.interactWith(playerId, 'Guard');

    if (result.status !== 'interacted') {
      throw new Error(`Expected 'interacted', got '${result.status}'.`);
    }
    expect(result.character.name).toBe('Guard');
  });

  it('a name nobody answers to comes back not-found, carrying the names of who is actually present', async () => {
    const playerId = await joinPlayer('Stranger');

    const result = engine.interactWith(playerId, 'Nobody Here');

    if (result.status !== 'not-found') {
      throw new Error(`Expected 'not-found', got '${result.status}'.`);
    }
    expect([...result.present].sort()).toEqual(['Guard', 'Guard Captain']);
  });
});
