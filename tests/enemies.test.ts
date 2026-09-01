import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { IEnemyPublic, INPCPublic, WelcomePayload } from '@mudloom/shared';

// Not exported from @mudloom/server's public entry point on purpose, the same
// reasoning every other suite in this repository gives for its own imports:
// straight from source by relative .ts path, so this file never depends on
// packages/server having been built.
import { Enemy } from '../packages/server/src/entities/Enemy.ts';
import { Room } from '../packages/server/src/entities/Room.ts';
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

// Accepts nothing but an INPCPublic. Used once below, purely so the compiler
// is what makes the claim: IEnemyPublic and INPCPublic are siblings rather
// than one extending the other (§6.1), so an enemy's own projection is never
// assignable to the NPC's public shape. A change that collapsed the two into
// a hierarchy would make the `@ts-expect-error` beside that call obsolete,
// which fails this file's own `npx tsc --noEmit` rather than only
// packages/server's.
function acceptsOnlyNPCPublic(_value: INPCPublic): void {}

describe('Enemy', () => {
  it('loads into its room and comes back from getEnemies(), never from getNPCs()', () => {
    const room = new Room({ id: 'cave', name: 'Cave', exits: {} });
    const goblin = new Enemy({ id: 'goblin', name: 'Goblin', room: 'cave' });

    room.addCharacter(goblin);

    expect(room.getEnemies()).toEqual([goblin]);
    expect(room.getNPCs()).toEqual([]);
  });

  it("toPublic() does not leak health or damage, and returns kind: 'enemy'", () => {
    const goblin = new Enemy({
      id: 'goblin',
      name: 'Goblin',
      room: 'cave',
      description: 'A crouched shape at the edge of the light.',
      health: 20,
      damage: 4,
    });

    const projected: IEnemyPublic = goblin.toPublic();

    expect(projected).toEqual({
      id: 'goblin',
      name: 'Goblin',
      kind: 'enemy',
      description: 'A crouched shape at the edge of the light.',
    });
    expect('health' in projected).toBe(false);
    expect('damage' in projected).toBe(false);

    acceptsOnlyNPCPublic(
      // @ts-expect-error — an IEnemyPublic is not assignable to INPCPublic:
      // that is the whole reason the category reaches the client on `kind`
      // and is checkable there, while nothing about combat exists in the
      // engine at all.
      projected,
    );
  });
});

// Every world built here lives under the OS temp directory and is removed
// once the describe block that built it is done — never under the project's
// own game/enemies/, the same reasoning tests/world-manager.test.ts and
// tests/navigation.test.ts give for their own throwaway worlds.
function writeCaveWorld(dir: string, enemyBody: string): Promise<void[]> {
  return Promise.all([
    mkdir(join(dir, 'rooms')).then(() =>
      writeFile(
        join(dir, 'rooms', 'cave.ts'),
        [
          'export default {',
          "  id: 'cave',",
          "  name: 'Cave',",
          '  start: true,',
          '  exits: {},',
          '};',
          '',
        ].join('\n'),
        'utf8',
      ),
    ),
    // Empty rather than absent: CommandLoader.loadCommands only fails on a
    // missing directory, and this suite never runs a world command — every
    // test below reads state back through engine.getRoom() directly.
    mkdir(join(dir, 'commands')),
    mkdir(join(dir, 'enemies')).then(() =>
      writeFile(join(dir, 'enemies', 'goblin.ts'), enemyBody, 'utf8'),
    ),
  ]);
}

// The world's own extension of IEnemyDef, shaped exactly like
// game/enemies/goblin.ts and game/behaviour/provoke.ts's IReactive: health,
// damage and a field the engine was never told exists.
const EXTENDED_GOBLIN_BODY = [
  'export default {',
  "  id: 'goblin',",
  "  name: 'Goblin',",
  "  room: 'cave',",
  "  description: 'A crouched shape at the edge of the light.',",
  '  health: 20,',
  '  damage: 4,',
  '  reactionOdds: { look: 0.15, interact: 0.6 },',
  '};',
  '',
].join('\n');

describe('a throwaway world loading an enemy extended with fields of its own', () => {
  let engine: GameEngine;
  let transport: MemoryTransport;
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mudloom-enemies-'));
    await writeCaveWorld(dir, EXTENDED_GOBLIN_BODY);

    transport = new MemoryTransport();
    engine = new GameEngine({
      name: 'Extended Enemy Test World',
      gamePath: dir,
      logger: silentLogger,
      stores: makeSqliteStores({ dbPath: ':memory:', logger: silentLogger }),
      transports: [transport],
    });
    await engine.loadWorld();
    await engine.start();
  });

  afterAll(async () => {
    await engine.stop();
    await rm(dir, { recursive: true, force: true });
  });

  it("getRoom() reports the enemies present — the primitive the world's own reaction is built from", () => {
    const room = engine.getRoom('cave');

    expect(room?.enemies).toEqual([
      {
        id: 'goblin',
        name: 'Goblin',
        kind: 'enemy',
        description: 'A crouched shape at the edge of the light.',
      },
    ]);
  });

  it("loads an IEnemyDef extended with the world's own fields without the engine noticing them, and never sends them on", () => {
    const room = engine.getRoom('cave');
    const goblin = room?.enemies[0];

    if (goblin === undefined) {
      throw new Error('Expected the extended goblin to have loaded into cave.');
    }

    // health and damage are IEnemyDef's own optional fields, and reactionOdds
    // is the world's — none of the three left this file's own EXTENDED_GOBLIN_BODY.
    expect('health' in goblin).toBe(false);
    expect('damage' in goblin).toBe(false);
    expect('reactionOdds' in goblin).toBe(false);
  });
});

describe('the loader and a sibling behaviour/ directory', () => {
  // Loads the same cave-and-goblin world twice, once with a behaviour/
  // directory sitting beside enemies/ — the same layout game/ itself uses —
  // and once without it, and hands back what getRoom() answers with for the
  // room the goblin stands in. If a `behaviour/` file were ever picked up as
  // world content, either load would fail outright: reactions.ts below
  // default-exports nothing, which importCharacterDef treats as a load
  // failure naming the file.
  async function loadCaveEnemies(withBehaviour: boolean): Promise<unknown> {
    const dir = await mkdtemp(join(tmpdir(), 'mudloom-enemies-behaviour-'));
    try {
      await writeCaveWorld(dir, EXTENDED_GOBLIN_BODY);

      if (withBehaviour) {
        await mkdir(join(dir, 'behaviour'));
        await writeFile(
          join(dir, 'behaviour', 'reactions.ts'),
          [
            '// A helper module, the same shape as game/behaviour/provoke.ts: no',
            '// default export, so importing this as a character definition throws.',
            'export function reacts(): boolean {',
            '  return true;',
            '}',
            '',
          ].join('\n'),
          'utf8',
        );
      }

      const transport = new MemoryTransport();
      const engine = new GameEngine({
        name: 'Behaviour Sibling Test World',
        gamePath: dir,
        logger: silentLogger,
        stores: makeSqliteStores({ dbPath: ':memory:', logger: silentLogger }),
        transports: [transport],
      });
      await engine.loadWorld();
      await engine.start();

      try {
        return engine.getRoom('cave')?.enemies;
      } finally {
        await engine.stop();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it('adding files to game/behaviour/ changes nothing about what an enemies/ directory loads', async () => {
    const withoutBehaviour = await loadCaveEnemies(false);
    const withBehaviour = await loadCaveEnemies(true);

    expect(withBehaviour).toEqual(withoutBehaviour);
  });

  it('booting the same world twice loads exactly one goblin each time, never two', async () => {
    const first = await loadCaveEnemies(true);
    const second = await loadCaveEnemies(true);

    expect(first).toHaveLength(1);
    expect(second).toEqual(first);
  });
});

// The shipped world, read-only: game/enemies/goblin.ts, game/behaviour/
// provoke.ts and game/commands/look.ts are the world's own reaction
// mechanic, wired exactly as a creator would wire it, and MemoryTransport is
// what tests/memory-transport-session.test.ts already establishes as the
// right way to drive a whole session without a socket.
describe("the shipped world's own reaction, wired through provoke()", () => {
  let engine: GameEngine;
  let transport: MemoryTransport;
  const clients: IMemoryClient[] = [];
  const gamePath = join(import.meta.dirname, '..', 'game');

  beforeAll(async () => {
    transport = new MemoryTransport();
    engine = new GameEngine({
      name: 'Enemy Reaction Test World',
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

  function connect(): IMemoryClient {
    const client = transport.connect();
    clients.push(client);
    return client;
  }

  function welcomeDataOf(message: ServerMessage | undefined): WelcomePayload {
    if (message === undefined || message.type !== 'game:welcome') {
      throw new Error(`Expected 'game:welcome', got ${message === undefined ? 'nothing' : `'${message.type}'`}.`);
    }
    return message.data;
  }

  it("look's own output reaches the player before the goblin's combat line, in that order", async () => {
    const originalRandom = Math.random;

    try {
      const client = connect();
      client.send({ type: 'player:join', username: 'Spelunker' });
      // A join asks the store who this name belongs to, so its welcome lands
      // on a later turn rather than inside send(). A macrotask is what waits
      // for it without waiting on a duration: every promise the join awaits
      // is resolved before it is handed back, the store under this engine
      // being synchronous, so the whole chain has run by the time a
      // setImmediate callback does. The commands below are still answered
      // inside the call that sent them, which is what the assertion on their
      // order reads.
      await new Promise<void>((settle) => {
        setImmediate(settle);
      });
      welcomeDataOf(client.received[0]);

      // Into the cave: east to the forest path, northeast up to the goblin.
      // Neither command provokes — only look, dance and interact do — so
      // nothing about the goblin has spoken yet.
      client.send({ type: 'player:command', input: 'east' });
      client.send({ type: 'player:command', input: 'northeast' });

      const beforeLook = client.received.length;

      // Forced under the goblin's 0.15 odds on 'look', so react() answers
      // every time instead of sometimes — determinism is the whole reason
      // to stub this rather than let the odds decide.
      Math.random = () => 0;
      client.send({ type: 'player:command', input: 'look' });

      const produced = client.received.slice(beforeLook);
      expect(produced).toHaveLength(2);

      const [first, second] = produced;
      if (first === undefined || first.type !== 'game:output') {
        throw new Error(`Expected the first message to be 'game:output', got ${describeMessage(first)}.`);
      }
      if (second === undefined || second.type !== 'game:output') {
        throw new Error(`Expected the second message to be 'game:output', got ${describeMessage(second)}.`);
      }

      // The order is the whole assertion: look.ts sends its own narrative
      // before calling provoke(), so the room is always read first and
      // whatever it cost the player is read after — never the reverse.
      expect(first.data.type).toBe('narrative');
      expect(second.data.type).toBe('combat');
    } finally {
      // Restored in a way that survives a failing assertion above: this runs
      // whether the try block returned normally or threw.
      Math.random = originalRandom;
    }
  });
});

function describeMessage(message: ServerMessage | undefined): string {
  return message === undefined ? 'nothing' : `'${message.type}'`;
}
