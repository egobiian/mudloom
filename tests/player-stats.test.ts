import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers';

import { afterEach, describe, expect, it } from 'vitest';

import type { IStat } from '@mudloom/shared';

// Straight from source by relative .ts path, the same reasoning every other
// suite gives for its own imports: nothing here depends on packages/server
// having been built.
import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type { ServerMessage } from '../packages/server/src/net/transport.ts';
// An in-memory database per engine: isolation with nothing on disk, the same
// way port: 0 gets an isolated port. Nothing here touches the project's data/.
import { makeSqliteStores } from '../packages/storage-sqlite/src/index.ts';
import { MemoryTransport } from '../packages/transport-memory/src/index.ts';
import type { IMemoryClient } from '../packages/transport-memory/src/index.ts';
import { TelnetTransport } from '../packages/transport-telnet/src/index.ts';

const silentLogger: ILogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

// A world of this suite's own, written to a temporary directory, and not the
// repository's game/: that one publishes health on join, so a list that starts
// empty would be a fact about the demo rather than about the engine. This world
// has no world.ts, which is what keeps "nothing published" a real state, and
// only the two commands the tests below drive: a move and speech.
const TOWN_SQUARE_SOURCE = `
export default {
  id: 'town-square',
  name: 'Town Square',
  start: true,
  exits: { north: 'tavern' },
};
`;

const TAVERN_SOURCE = `
export default {
  id: 'tavern',
  name: 'Tavern',
  exits: { south: 'town-square' },
};
`;

const NORTH_SOURCE = `
export default {
  name: 'north',
  description: 'Walk north.',
  usage: 'north',
  execute(playerId, _args, engine) {
    engine.movePlayer(playerId, 'north', { announce: true });
  },
};
`;

// The telnet cases use speech as a round trip through the same ordered stream
// the stats travel on, so it has to reach the speaker too.
const SAY_SOURCE = `
export default {
  name: 'say',
  description: 'Speak out loud.',
  usage: 'say <words>',
  execute(playerId, args, engine) {
    const player = engine.getPlayer(playerId);
    const roomId = engine.getPlayerRoomId(playerId);
    if (player === undefined || roomId === undefined) {
      return;
    }
    engine.broadcastChat(roomId, { from: player.username, message: args.join(' '), timestamp: Date.now() });
  },
};
`;

// A fresh directory per call, which matters beyond tidiness: Node caches an
// import by URL, so reusing a path would hand a later engine an earlier
// engine's modules.
const directories: string[] = [];

async function makeWorld(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'mudloom-player-stats-'));
  directories.push(dir);
  await mkdir(join(dir, 'rooms'));
  await mkdir(join(dir, 'commands'));
  await writeFile(join(dir, 'rooms', 'town-square.ts'), TOWN_SQUARE_SOURCE, 'utf8');
  await writeFile(join(dir, 'rooms', 'tavern.ts'), TAVERN_SOURCE, 'utf8');
  await writeFile(join(dir, 'commands', 'north.ts'), NORTH_SOURCE, 'utf8');
  await writeFile(join(dir, 'commands', 'say.ts'), SAY_SOURCE, 'utf8');
  return dir;
}

// World files run type-stripped, so a list the signature forbids is exactly
// what a creator's code can hand over. This is the one place that says so.
function unchecked(value: unknown): readonly IStat[] {
  return value as readonly IStat[];
}

function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

// Everything started by a test, torn down after it whether it passed or not: a
// suite that leaves a socket or a client open hangs, which is a finding.
const engines: GameEngine[] = [];
const clients: IMemoryClient[] = [];
const sockets: Socket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) {
    socket.destroy();
  }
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

interface IMemoryHarness {
  readonly engine: GameEngine;
  connect(): IMemoryClient;
  join(username: string): Promise<{ id: string; client: IMemoryClient }>;
  // Drops the player's latest connection and joins again by name: the held
  // session is reclaimed, which is the only way a name already in play comes
  // back rather than being refused as name-taken.
  resume(username: string): Promise<IMemoryClient>;
}

async function startMemory(held = false): Promise<IMemoryHarness> {
  const transport = new MemoryTransport();
  const engine = new GameEngine({
    name: 'Player Stats Test World',
    gamePath: await makeWorld(),
    logger: silentLogger,
    stores: makeSqliteStores({ dbPath: ':memory:', logger: silentLogger }),
    transports: [transport],
    ...(held ? { reconnectGracePulses: 1000 } : {}),
  });
  engines.push(engine);
  await engine.loadWorld();
  await engine.start();

  const latest = new Map<string, IMemoryClient>();
  const connect = (): IMemoryClient => {
    const client = transport.connect();
    clients.push(client);
    return client;
  };

  return {
    engine,
    connect,
    async join(username) {
      const client = connect();
      client.send({ type: 'player:join', username });
      latest.set(username, client);
      await settle();
      return { id: welcomeIdOf(client.received[0]), client };
    },
    async resume(username) {
      latest.get(username)?.close();
      await settle();
      const client = connect();
      client.send({ type: 'player:join', username });
      latest.set(username, client);
      await settle();
      return client;
    },
  };
}

function welcomeIdOf(message: ServerMessage | undefined): string {
  if (message === undefined || message.type !== 'game:welcome') {
    throw new Error(`Expected 'game:welcome', got ${message === undefined ? 'nothing' : `'${message.type}'`}.`);
  }
  return message.data.playerId;
}

function statsOf(message: ServerMessage | undefined): IStat[] {
  if (message === undefined || message.type !== 'player:stats') {
    throw new Error(`Expected 'player:stats', got ${message === undefined ? 'nothing' : `'${message.type}'`}.`);
  }
  return message.data;
}

function statMessages(client: IMemoryClient): ServerMessage[] {
  return client.received.filter((message) => message.type === 'player:stats');
}

const HEALTH: IStat = { id: 'health', label: 'Health', value: 7, max: 10 };
const GOLD: IStat = { id: 'gold', label: 'Gold', value: 3 };

describe('player:stats on a join', () => {
  it('follows the welcome and the inventory, with an empty list', async () => {
    const harness = await startMemory();
    const { client } = await harness.join('Amara');

    expect(client.received.map((message) => message.type)).toEqual([
      'game:welcome',
      'inventory:update',
      'player:stats',
      'group:update',
    ]);
    expect(statsOf(client.received[2])).toEqual([]);
  });

  it('a held reclaim restores the current list on the new connection, behind welcome and inventory', async () => {
    const harness = await startMemory(true);
    const { id, client: first } = await harness.join('Boris');
    expect(harness.engine.setPlayerStats(id, [HEALTH, GOLD])).toEqual({ status: 'set' });

    const second = await harness.resume('Boris');

    expect(second.received.map((message) => message.type)).toEqual([
      'game:welcome',
      'inventory:update',
      'player:stats',
      'group:update',
    ]);
    expect(statsOf(second.received[2])).toEqual([HEALTH, GOLD]);
    // The old connection was dropped before the reclaim, so it is told nothing more.
    expect(statMessages(first)).toHaveLength(2);
  });

  it('a takeover with nothing published still sends an empty list', async () => {
    const harness = await startMemory(true);
    const { id } = await harness.join('Cleo');

    const second = await harness.resume('Cleo');

    expect(second.received.map((message) => message.type)).toEqual([
      'game:welcome',
      'inventory:update',
      'player:stats',
      'group:update',
    ]);
    expect(statsOf(second.received[2])).toEqual([]);
  });

  it('a new session after leaving starts empty, because stats are not stored', async () => {
    const harness = await startMemory();
    const { id, client } = await harness.join('Dara');
    harness.engine.setPlayerStats(id, [HEALTH]);
    client.close();

    const returned = await harness.join('Dara');

    expect(returned.id).toBe(id);
    expect(statsOf(returned.client.received[2])).toEqual([]);
  });
});

describe('setPlayerStats', () => {
  it('sends one message carrying the whole list', async () => {
    const harness = await startMemory();
    const { id, client } = await harness.join('Elan');
    const before = client.received.length;

    expect(harness.engine.setPlayerStats(id, [HEALTH, GOLD])).toEqual({ status: 'set' });

    expect(client.received).toHaveLength(before + 1);
    expect(statsOf(client.received[before])).toEqual([HEALTH, GOLD]);
  });

  it('replaces the previous list rather than merging into it', async () => {
    const harness = await startMemory();
    const { id, client } = await harness.join('Fara');
    harness.engine.setPlayerStats(id, [HEALTH, GOLD]);

    harness.engine.setPlayerStats(id, [GOLD]);

    expect(statsOf(client.received[client.received.length - 1])).toEqual([GOLD]);
  });

  it('an empty list is valid and clears what the client holds', async () => {
    const harness = await startMemory();
    const { id, client } = await harness.join('Gus');
    harness.engine.setPlayerStats(id, [HEALTH]);
    const before = client.received.length;

    expect(harness.engine.setPlayerStats(id, [])).toEqual({ status: 'set' });

    expect(client.received).toHaveLength(before + 1);
    expect(statsOf(client.received[before])).toEqual([]);
  });

  it('answers no-target for a player who is not connected, and for one who left', async () => {
    const harness = await startMemory();
    expect(harness.engine.setPlayerStats('nobody', [HEALTH])).toEqual({ status: 'no-target' });

    const { id, client } = await harness.join('Hana');
    client.close();

    expect(harness.engine.setPlayerStats(id, [HEALTH])).toEqual({ status: 'no-target' });
  });

  it('answers no-target before looking at the list, so a bad list for a missing player is still no-target', async () => {
    const harness = await startMemory();

    expect(harness.engine.setPlayerStats('nobody', unchecked('nonsense'))).toEqual({
      status: 'no-target',
    });
  });
});

describe('a refused list', () => {
  const throwing = {
    id: 'x',
    label: 'X',
    get value(): number {
      throw new Error('a getter that throws');
    },
  };

  const refused: ReadonlyArray<readonly [string, unknown]> = [
    ['a non-array', { id: 'health', label: 'Health', value: 1 }],
    ['a string', 'health'],
    ['null', null],
    ['a null entry', [null]],
    ['a number entry', [5]],
    ['a string entry', ['health']],
    ['an array entry holding no fields', [[]]],
    ['a hole in the list', [HEALTH, , GOLD]], // eslint-disable-line no-sparse-arrays
    ['a blank id', [{ id: '', label: 'Health', value: 1 }]],
    ['a whitespace id', [{ id: '   ', label: 'Health', value: 1 }]],
    ['a missing id', [{ label: 'Health', value: 1 }]],
    ['a duplicate id', [HEALTH, { id: 'health', label: 'Again', value: 2 }]],
    ['a blank label', [{ id: 'health', label: '', value: 1 }]],
    ['a whitespace label', [{ id: 'health', label: ' \t', value: 1 }]],
    ['a non-string id', [{ id: 5, label: 'Health', value: 1 }]],
    ['a non-string label', [{ id: 'health', label: 5, value: 1 }]],
    ['a NaN value', [{ id: 'health', label: 'Health', value: Number.NaN }]],
    ['an Infinity value', [{ id: 'health', label: 'Health', value: Number.POSITIVE_INFINITY }]],
    ['a -Infinity value', [{ id: 'health', label: 'Health', value: Number.NEGATIVE_INFINITY }]],
    ['a string value', [{ id: 'health', label: 'Health', value: '7' }]],
    ['a missing value', [{ id: 'health', label: 'Health' }]],
    ['a max of 0', [{ id: 'health', label: 'Health', value: 1, max: 0 }]],
    ['a negative max', [{ id: 'health', label: 'Health', value: 1, max: -5 }]],
    ['a NaN max', [{ id: 'health', label: 'Health', value: 1, max: Number.NaN }]],
    ['an Infinity max', [{ id: 'health', label: 'Health', value: 1, max: Number.POSITIVE_INFINITY }]],
    ['a string max', [{ id: 'health', label: 'Health', value: 1, max: '10' }]],
    ['a null max', [{ id: 'health', label: 'Health', value: 1, max: null }]],
    ['a getter that throws', [throwing]],
    ['one bad entry after a good one', [GOLD, { id: 'health', label: 'Health', value: Number.NaN }]],
  ];

  it.each(refused)(
    'answers invalid-stats for %s, and sends nothing and changes nothing',
    async (_name, list) => {
      const harness = await startMemory(true);
      const { id, client } = await harness.join('Ines');
      harness.engine.setPlayerStats(id, [GOLD]);
      const before = client.received.length;

      expect(harness.engine.setPlayerStats(id, unchecked(list))).toEqual({
        status: 'invalid-stats',
      });

      expect(client.received).toHaveLength(before);

      // What the player holds is read back through a takeover: the only way
      // out of the engine for it, and the one a stale list would show up in.
      const next = await harness.resume('Ines');
      expect(statsOf(next.received[2])).toEqual([GOLD]);
    },
  );

  it('answers invalid-stats for a revoked Proxy standing in for the list', async () => {
    const harness = await startMemory();
    const { id, client } = await harness.join('Jo');
    const before = client.received.length;
    const { proxy, revoke } = Proxy.revocable([], {});
    revoke();

    expect(harness.engine.setPlayerStats(id, unchecked(proxy))).toEqual({
      status: 'invalid-stats',
    });
    expect(client.received).toHaveLength(before);
  });
});

describe('what an accepted list becomes', () => {
  it('treats max: undefined as absent, so the message carries no max key', async () => {
    const harness = await startMemory();
    const { id, client } = await harness.join('Kai');

    const result = harness.engine.setPlayerStats(id, unchecked([
      { id: 'gold', label: 'Gold', value: 3, max: undefined },
    ]));

    expect(result).toEqual({ status: 'set' });
    const [stat] = statsOf(client.received[client.received.length - 1]);
    expect(stat).toStrictEqual({ id: 'gold', label: 'Gold', value: 3 });
    expect('max' in (stat ?? {})).toBe(false);
  });

  it('drops fields the contract does not name, so a hook or a secret never leaves the server', async () => {
    const harness = await startMemory();
    const { id, client } = await harness.join('Lia');

    harness.engine.setPlayerStats(id, unchecked([
      { id: 'health', label: 'Health', value: 7, max: 10, onChange: () => {}, secret: 'hidden' },
    ]));

    const [stat] = statsOf(client.received[client.received.length - 1]);
    expect(stat).toStrictEqual({ id: 'health', label: 'Health', value: 7, max: 10 });
    expect(JSON.stringify(client.received)).not.toContain('hidden');
  });

  it('turns -0 into 0, for a value as for any other number', async () => {
    const harness = await startMemory();
    const { id, client } = await harness.join('Milo');

    harness.engine.setPlayerStats(id, [{ id: 'gold', label: 'Gold', value: -0 }]);

    const [stat] = statsOf(client.received[client.received.length - 1]);
    expect(Object.is(stat?.value, 0)).toBe(true);
  });

  it('keeps a negative value, which is a number a world may mean', async () => {
    const harness = await startMemory();
    const { id, client } = await harness.join('Nia');

    expect(harness.engine.setPlayerStats(id, [{ id: 'karma', label: 'Karma', value: -4 }])).toEqual({
      status: 'set',
    });
    expect(statsOf(client.received[client.received.length - 1])).toEqual([
      { id: 'karma', label: 'Karma', value: -4 },
    ]);
  });
});

describe('what the engine keeps apart from what it hands out', () => {
  it('is not changed by mutating the list that was passed in', async () => {
    const harness = await startMemory(true);
    const { id } = await harness.join('Omar');
    const list: IStat[] = [{ id: 'health', label: 'Health', value: 7, max: 10 }];
    harness.engine.setPlayerStats(id, list);

    const first = list[0];
    if (first === undefined) {
      throw new Error('Expected the list to hold its stat.');
    }
    first.value = 999;
    list.push({ id: 'extra', label: 'Extra', value: 1 });

    const next = await harness.resume('Omar');
    expect(statsOf(next.received[2])).toEqual([{ id: 'health', label: 'Health', value: 7, max: 10 }]);
  });

  it('is not changed by mutating a message already delivered', async () => {
    const harness = await startMemory(true);
    const { id, client } = await harness.join('Pia');
    harness.engine.setPlayerStats(id, [HEALTH]);

    const delivered = statsOf(client.received[client.received.length - 1]);
    const first = delivered[0];
    if (first === undefined) {
      throw new Error('Expected the delivered list to hold its stat.');
    }
    first.value = 999;
    delivered.push({ id: 'extra', label: 'Extra', value: 1 });

    const next = await harness.resume('Pia');
    expect(statsOf(next.received[2])).toEqual([HEALTH]);
  });

  it('is not changed by mutating what an earlier takeover received', async () => {
    const harness = await startMemory(true);
    const { id } = await harness.join('Quin');
    harness.engine.setPlayerStats(id, [HEALTH]);

    const second = await harness.resume('Quin');
    const first = statsOf(second.received[2])[0];
    if (first === undefined) {
      throw new Error('Expected the takeover to carry the stat.');
    }
    first.value = 0;

    const third = await harness.resume('Quin');
    expect(statsOf(third.received[2])).toEqual([HEALTH]);
  });
});

describe('who can see a player\'s stats', () => {
  it('reaches only that player: another in the same room is sent nothing', async () => {
    const harness = await startMemory();
    const { id } = await harness.join('Rory');
    const { client: watcher } = await harness.join('Sana');
    const before = watcher.received.length;

    harness.engine.setPlayerStats(id, [{ id: 'health', label: 'Health', value: 7, max: 10 }]);

    expect(watcher.received).toHaveLength(before);
    expect(statMessages(watcher)).toHaveLength(1);
    expect(statsOf(statMessages(watcher)[0])).toEqual([]);
  });

  it('never appears in IPlayerPublic, a room state or a room:update', async () => {
    const harness = await startMemory();
    const { id, client } = await harness.join('Tess');
    const { client: watcher } = await harness.join('Uri');
    harness.engine.setPlayerStats(id, [{ id: 'sentinel', label: 'Sentinel', value: 424242, max: 999999 }]);

    // A room:update is provoked for both of them, so the check is made against
    // a projection that was built after the stats existed.
    client.send({ type: 'player:command', input: 'north' });

    const publicView = harness.engine.getPlayer(id);
    expect(Object.keys(publicView ?? {}).sort()).toEqual(['id', 'username']);

    const everyone = [...(harness.engine.getRoom('town-square')?.players ?? []), ...(harness.engine.getRoom('tavern')?.players ?? [])];
    for (const player of everyone) {
      expect(Object.keys(player).sort()).toEqual(['id', 'username']);
    }

    const projected = [...client.received, ...watcher.received].filter(
      (message) => message.type !== 'player:stats',
    );
    expect(projected.some((message) => message.type === 'room:update')).toBe(true);
    expect(JSON.stringify(projected)).not.toMatch(/sentinel|424242|999999/i);
    expect(JSON.stringify(harness.engine.getRoom('tavern'))).not.toMatch(/sentinel|424242/i);
    expect(JSON.stringify(harness.engine.getRoom('town-square'))).not.toMatch(/sentinel|424242/i);
  });
});

// A real node:net client, because what is under test here is what a text stream
// is shown: lines on a wire, which a list of messages cannot stand in for.
interface ITelnetClient {
  readonly lines: readonly string[];
  readonly raw: () => string;
  write(line: string): void;
  untilLine(predicate: (line: string) => boolean): Promise<void>;
}

interface ITelnetHarness {
  readonly engine: GameEngine;
  join(username: string): Promise<{ id: string; client: ITelnetClient }>;
}

async function startTelnet(): Promise<ITelnetHarness> {
  const transport = new TelnetTransport({ port: 0 });
  const engine = new GameEngine({
    name: 'Player Stats Telnet Test World',
    gamePath: await makeWorld(),
    logger: silentLogger,
    stores: makeSqliteStores({ dbPath: ':memory:', logger: silentLogger }),
    transports: [transport],
  });
  engines.push(engine);
  await engine.loadWorld();
  await engine.start();

  const port = transport.getPort();
  if (port === undefined) {
    throw new Error('TelnetTransport has no bound port; did start() run?');
  }

  return {
    engine,
    async join(username) {
      const socket = createConnection({ port, host: '127.0.0.1' });
      sockets.push(socket);

      let pending = '';
      let rawText = '';
      const lines: string[] = [];
      const waiting: Array<() => void> = [];

      socket.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        rawText += text;
        pending += text;
        let newline = pending.indexOf('\n');
        while (newline !== -1) {
          const line = pending.slice(0, newline);
          pending = pending.slice(newline + 1);
          lines.push(line.endsWith('\r') ? line.slice(0, -1) : line);
          newline = pending.indexOf('\n');
        }
        for (const wake of waiting.splice(0)) {
          wake();
        }
      });

      const client: ITelnetClient = {
        lines,
        raw: () => rawText,
        write: (line) => {
          socket.write(`${line}\n`);
        },
        // Waits on the arrival of data and nothing else, so no test waits on a
        // duration: a line that never comes fails by the runner's own timeout.
        untilLine: (predicate) =>
          new Promise<void>((resolve) => {
            const check = (): void => {
              if (lines.some(predicate)) {
                resolve();
              } else {
                waiting.push(check);
              }
            };
            check();
          }),
      };

      client.write(username);
      await client.untilLine((line) => line.includes(`Welcome`));
      const players = engine.getRoom('town-square')?.players ?? [];
      const me = players.find((player) => player.username === username);
      if (me === undefined) {
        throw new Error(`Expected ${username} to be seated in the start room.`);
      }
      return { id: me.id, client };
    },
  };
}

// A marker the connection says to its own room: a round trip through the same
// ordered stream the stats travel on. Once it comes back, everything sent
// before it has been written, so the absence of a line can be asserted without
// waiting on a clock.
async function flush(client: ITelnetClient, tag: string): Promise<void> {
  client.write(`say ${tag}`);
  await client.untilLine((line) => line.endsWith(`: ${tag}`));
}

function statsLines(client: ITelnetClient): string[] {
  return client.lines.filter((line) => / \d/.test(line) && !line.includes(': '));
}

describe('player:stats over telnet', () => {
  it('prints one compact line, with a bar-less value/max for a stat that has a max', async () => {
    const harness = await startTelnet();
    const { id, client } = await harness.join('Vera');

    harness.engine.setPlayerStats(id, [HEALTH, GOLD]);
    await client.untilLine((line) => line === 'Health 7/10 | Gold 3');

    expect(client.lines.filter((line) => line === 'Health 7/10 | Gold 3')).toHaveLength(1);
  });

  it('prints nothing for an identical publish, and a new line when something changes', async () => {
    const harness = await startTelnet();
    const { id, client } = await harness.join('Wes');

    harness.engine.setPlayerStats(id, [HEALTH, GOLD]);
    harness.engine.setPlayerStats(id, [HEALTH, GOLD]);
    await flush(client, 'one');
    expect(client.lines.filter((line) => line === 'Health 7/10 | Gold 3')).toHaveLength(1);

    harness.engine.setPlayerStats(id, [{ ...HEALTH, value: 6 }, GOLD]);
    await client.untilLine((line) => line === 'Health 6/10 | Gold 3');
    await flush(client, 'two');

    expect(statsLines(client)).toEqual(['Health 7/10 | Gold 3', 'Health 6/10 | Gold 3']);
  });

  it('prints nothing for an empty list, on a join or when one clears', async () => {
    const harness = await startTelnet();
    const { id, client } = await harness.join('Xena');
    await flush(client, 'joined');
    expect(statsLines(client)).toEqual([]);

    harness.engine.setPlayerStats(id, [GOLD]);
    await client.untilLine((line) => line === 'Gold 3');
    harness.engine.setPlayerStats(id, []);
    await flush(client, 'cleared');

    expect(statsLines(client)).toEqual(['Gold 3']);
  });

  it('prints the same stats again after a clear, because the clear was a change', async () => {
    const harness = await startTelnet();
    const { id, client } = await harness.join('Yuri');

    harness.engine.setPlayerStats(id, [GOLD]);
    harness.engine.setPlayerStats(id, []);
    harness.engine.setPlayerStats(id, [GOLD]);
    await flush(client, 'done');

    expect(client.lines.filter((line) => line === 'Gold 3')).toHaveLength(2);
  });

  it('keeps a label with line breaks to one line', async () => {
    const harness = await startTelnet();
    const { id, client } = await harness.join('Zed');

    harness.engine.setPlayerStats(id, [
      { id: 'a', label: 'Health\r\nPoints', value: 7 },
      { id: 'b', label: 'Gold\rCoins Total\n', value: 3, max: 9 },
    ]);
    await client.untilLine((line) => line.includes('Health'));
    await flush(client, 'after');

    expect(client.lines).toContain('Health Points 7 | Gold Coins Total 3/9');
    // A bare carriage return would overprint the line on a terminal and never
    // show up as a split in the lines above, so the raw bytes are read too.
    expect(client.raw()).not.toMatch(/\r(?!\n)/);
    expect(client.raw()).not.toContain(' ');
  });
});
