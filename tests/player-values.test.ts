import { Buffer } from 'node:buffer';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { JsonValue, SetValueResult } from '@mudloom/shared';

// Not exported from @mudloom/server's public entry point on purpose, the same
// reasoning every other suite in this repository gives for its own imports:
// straight from source by relative .ts path, so this file never depends on
// packages/server having been built. json-value.ts is imported for the two
// limits it exports, so every boundary below is stated against the number the
// engine enforces rather than a copy that could drift from it.
import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type { ServerMessage } from '../packages/server/src/net/transport.ts';
import {
  MAX_JSON_BYTES,
  MAX_JSON_DEPTH,
} from '../packages/server/src/persistence/json-value.ts';
import type { IPlayerStore, IStores } from '../packages/server/src/persistence/stores.ts';
// Every engine here gets an in-memory database unless it restarts: isolation
// with nothing on disk, the same way port: 0 gets an isolated port. The one
// suite below that restarts points both engines at a file in its own
// temporary directory. Nothing here ever reaches the project's own data/.
import { makeSqliteStores } from '../packages/storage-sqlite/src/index.ts';
import { MemoryTransport } from '../packages/transport-memory/src/index.ts';
import type { IMemoryClient } from '../packages/transport-memory/src/index.ts';

// The engine takes its timers from node:timers by name, and a named import of a
// builtin is bound to the real function at load: vi.useFakeTimers patches the
// globals, which the engine never reads, so it would leave the autosave on
// real time. The module is replaced instead, with a clock the test advances by
// hand. Only the two interval functions are replaced; setImmediate, which
// settle() waits on, stays real. Nothing outside the autosave tests advances
// it, so everywhere else the intervals simply never fire, which is also what a
// test that never sleeps wants.
const clock = vi.hoisted(() => {
  interface IInterval {
    run: () => void;
    every: number;
    next: number;
  }
  const intervals = new Map<number, IInterval>();
  let now = 0;
  let nextHandle = 1;

  return {
    reset(): void {
      intervals.clear();
      now = 0;
    },
    setInterval(run: () => void, every: number): number {
      const handle = nextHandle;
      nextHandle += 1;
      intervals.set(handle, { run, every, next: now + every });
      return handle;
    },
    clearInterval(handle: number | undefined): void {
      if (handle !== undefined) {
        intervals.delete(handle);
      }
    },
    // Runs every interval due within ms, earliest first, the way a timer
    // would, so two intervals interleave in the order a real run would.
    advance(ms: number): void {
      const target = now + ms;
      for (;;) {
        let dueHandle: number | undefined;
        let due: IInterval | undefined;
        for (const [handle, interval] of intervals) {
          if (interval.next <= target && (due === undefined || interval.next < due.next)) {
            dueHandle = handle;
            due = interval;
          }
        }
        if (due === undefined || dueHandle === undefined) {
          break;
        }
        now = due.next;
        due.next += due.every;
        due.run();
      }
      now = target;
    },
  };
});

vi.mock('node:timers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:timers')>()),
  setInterval: clock.setInterval,
  clearInterval: clock.clearInterval,
}));

const silentLogger: ILogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

// What a world's file hands the engine is whatever it likes, because world
// files run type-stripped. Every refusal below needs to send something the
// signature forbids, and this is the one place that says so.
function unchecked(value: unknown): JsonValue {
  return value as JsonValue;
}

// One macrotask. Writes reach the store through a promise chain, which is
// settled on the microtask queue by the time a setImmediate callback runs. The
// real setImmediate, imported rather than read off the global, because the
// autosave tests fake only the two interval functions.
function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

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

// A world of one room, written to a temporary directory once for the file. Its
// onLeave sets a value, which is what proves a departure flushes what a hook
// set after the player was already on their way out.
const HUB_ROOM_SOURCE = `
export default {
  id: 'hub',
  name: 'Hub',
  start: true,
  exits: {},
  onLeave(playerId, engine) {
    engine.setPlayerValue(playerId, 'left-from', 'hub');
  },
};
`;

let worldDir = '';

beforeAll(async () => {
  worldDir = await mkdtemp(join(tmpdir(), 'mudloom-player-values-world-'));
  await mkdir(join(worldDir, 'rooms'));
  // Empty rather than absent: the loader only fails on a missing directory.
  await mkdir(join(worldDir, 'commands'));
  await writeFile(join(worldDir, 'rooms', 'hub.ts'), HUB_ROOM_SOURCE, 'utf8');
});

afterAll(async () => {
  await rm(worldDir, { recursive: true, force: true });
});

interface WriteRecord {
  playerId: string;
  key: string;
  value: JsonValue;
}

interface Joined {
  readonly id: string;
  readonly client: IMemoryClient;
}

interface Harness {
  readonly engine: GameEngine;
  // The store underneath every wrapper, for reading back what is really held.
  readonly rawStores: IStores;
  // Every setValue the engine asked the store for, in order, recorded when the
  // call is made and not when it completes.
  readonly writes: WriteRecord[];
  join(username: string): Promise<Joined>;
  teardown(): Promise<void>;
}

interface HarnessOptions {
  valueFlushMs?: number;
  // When given, a setValue does not reach the real store until this is
  // resolved: the slow store the queue's coalescing exists for.
  gate?: Deferred;
  stores?: IStores;
  // While `failing` is true every setValue is recorded and then rejected, and
  // flipping it back is how a store recovers.
  failure?: { failing: boolean };
}

function welcomeIdOf(message: ServerMessage | undefined): string {
  if (message === undefined || message.type !== 'game:welcome') {
    throw new Error(
      `Expected 'game:welcome', got ${message === undefined ? 'nothing' : `'${message.type}'`}.`,
    );
  }
  return message.data.playerId;
}

// One engine per test and never shared, because every assertion counts exact
// writes and a previous test's player would make the count a lie.
async function buildHarness(options: HarnessOptions = {}): Promise<Harness> {
  const rawStores = options.stores ?? makeSqliteStores({ dbPath: ':memory:', logger: silentLogger });
  const writes: WriteRecord[] = [];
  const gate = options.gate;

  const players: IPlayerStore = {
    listAll: () => rawStores.players.listAll(),
    findByUsername: (username) => rawStores.players.findByUsername(username),
    create: (player) => rawStores.players.create(player),
    setRoom: (playerId, roomId) => rawStores.players.setRoom(playerId, roomId),
    touch: (playerId) => rawStores.players.touch(playerId),
    listValues: () => rawStores.players.listValues(),
    async setValue(playerId, key, value) {
      writes.push({ playerId, key, value });
      if (gate !== undefined) {
        await gate.promise;
      }
      if (options.failure?.failing === true) {
        throw new Error('the store failed on purpose');
      }
      await rawStores.players.setValue(playerId, key, value);
    },
    delete: (playerId) => rawStores.players.delete(playerId),
  };
  const stores: IStores = {
    players,
    items: rawStores.items,
    open: () => rawStores.open(),
    close: () => rawStores.close(),
  };

  const transport = new MemoryTransport();
  const engine = new GameEngine({
    name: 'Player Values Test World',
    gamePath: worldDir,
    logger: silentLogger,
    stores,
    transports: [transport],
    ...(options.valueFlushMs === undefined ? {} : { valueFlushMs: options.valueFlushMs }),
  });
  await engine.loadWorld();
  await engine.start();

  const clients: IMemoryClient[] = [];

  return {
    engine,
    rawStores,
    writes,
    join: async (username) => {
      const client = transport.connect();
      clients.push(client);
      client.send({ type: 'player:join', username });
      await settle();
      return { id: welcomeIdOf(client.received[0]), client };
    },
    teardown: async () => {
      for (const client of clients) {
        client.close();
      }
      await engine.stop();
    },
  };
}

async function withHarness(
  options: HarnessOptions,
  run: (harness: Harness) => Promise<void>,
): Promise<void> {
  const harness = await buildHarness(options);
  try {
    await run(harness);
  } finally {
    await harness.teardown();
  }
}

function isDeepFrozen(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) {
    return true;
  }
  return Object.isFrozen(value) && Object.values(value).every(isDeepFrozen);
}

// `depth` containers inside one another, an array around an array around ...
function nest(depth: number): JsonValue {
  let value: JsonValue = 0;
  for (let level = 0; level < depth; level += 1) {
    value = [value];
  }
  return value;
}

async function storedValue(harness: Harness, playerId: string, key: string): Promise<unknown> {
  const rows = await harness.rawStores.players.listValues();
  return rows.find((row) => row.playerId === playerId && row.key === key)?.value;
}

describe('reading and setting a player value', () => {
  it('hands back a deep-frozen value, frozen at every depth', async () => {
    await withHarness({}, async (harness) => {
      const { id } = await harness.join('Ada');
      expect(harness.engine.setPlayerValue(id, 'quest', { a: [{ b: { c: [1, 2] } }], d: 'x' })).toEqual({
        status: 'set',
      });

      const value = harness.engine.getPlayerValue(id, 'quest');
      expect(value).toEqual({ a: [{ b: { c: [1, 2] } }], d: 'x' });
      expect(isDeepFrozen(value)).toBe(true);
    });
  });

  it('holds a private copy: mutating the object passed in afterwards changes nothing', async () => {
    await withHarness({}, async (harness) => {
      const { id } = await harness.join('Ada');
      const source = { list: [1, 2], nested: { n: 1 } };
      harness.engine.setPlayerValue(id, 'k', source);

      source.list.push(3);
      source.nested.n = 99;
      // The engine froze its own copy and not the caller's object.
      expect(Object.isFrozen(source)).toBe(false);

      expect(harness.engine.getPlayerValue(id, 'k')).toEqual({ list: [1, 2], nested: { n: 1 } });
    });
  });

  it('reads undefined for a key that was never set', async () => {
    await withHarness({}, async (harness) => {
      const { id } = await harness.join('Ada');
      expect(harness.engine.getPlayerValue(id, 'never')).toBeUndefined();
    });
  });

  it('reads undefined and sets no-target for a player who is not connected, and the value is back on rejoin', async () => {
    await withHarness({}, async (harness) => {
      const first = await harness.join('Ada');
      harness.engine.setPlayerValue(first.id, 'gold', 12);
      first.client.close();
      await settle();

      expect(harness.engine.getPlayerValue(first.id, 'gold')).toBeUndefined();
      expect(harness.engine.setPlayerValue(first.id, 'gold', 13)).toEqual({ status: 'no-target' });

      const second = await harness.join('Ada');
      expect(second.id).toBe(first.id);
      // The refused set while away changed nothing.
      expect(harness.engine.getPlayerValue(second.id, 'gold')).toBe(12);
    });
  });

  it('keeps two players holding the same key apart', async () => {
    await withHarness({}, async (harness) => {
      const ada = await harness.join('Ada');
      const bo = await harness.join('Bo');
      harness.engine.setPlayerValue(ada.id, 'gold', 1);
      harness.engine.setPlayerValue(bo.id, 'gold', 2);

      expect(harness.engine.getPlayerValue(ada.id, 'gold')).toBe(1);
      expect(harness.engine.getPlayerValue(bo.id, 'gold')).toBe(2);
    });
  });
});

describe('a set the engine refuses', () => {
  it('answers no-target for an id nobody is connected under', async () => {
    await withHarness({}, async (harness) => {
      expect(harness.engine.setPlayerValue('no-such-player', 'k', 1)).toEqual({
        status: 'no-target',
      });
    });
  });

  it.each([
    ['an empty key', ''],
    ['a whitespace key', ' \t\n '],
    ['a number', 42],
    ['undefined', undefined],
    ['null', null],
    ['an object', {}],
  ])('answers invalid-key for %s and keeps the previous value', async (_label, key) => {
    await withHarness({}, async (harness) => {
      const { id } = await harness.join('Ada');
      harness.engine.setPlayerValue(id, 'kept', 'good');

      // The key goes through the same cast as a value: nothing has checked it.
      const result = harness.engine.setPlayerValue(id, key as string, 1);
      expect(result).toEqual({ status: 'invalid-key' });
      expect(harness.engine.getPlayerValue(id, 'kept')).toBe('good');
    });
  });

  // Each case is a value that looks like JSON until something is done with it.
  // A refused set must leave whatever was there before.
  const cyclic: Record<string, unknown> = {};
  cyclic['self'] = cyclic;

  class Point {
    x = 1;
  }

  const sparse: unknown[] = [1, , 3]; // eslint-disable-line no-sparse-arrays

  const invalidValues: [string, unknown][] = [
    ['undefined', undefined],
    ['a function', () => 1],
    ['a symbol', Symbol('s')],
    ['a bigint', 10n],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['negative Infinity', Number.NEGATIVE_INFINITY],
    ['a Date', new Date(0)],
    ['a Map', new Map([['a', 1]])],
    ['a class instance', new Point()],
    ['a cycle', cyclic],
    ['an object nested one level past the depth limit', nest(MAX_JSON_DEPTH + 1)],
    ['an array hole', sparse],
    ['an undefined member', { a: undefined }],
    ['a symbol-keyed property', { [Symbol('k')]: 1 }],
  ];

  it.each(invalidValues)('answers invalid-value for %s and keeps the previous value', async (_label, value) => {
    await withHarness({}, async (harness) => {
      const { id } = await harness.join('Ada');
      harness.engine.setPlayerValue(id, 'k', 'good');

      expect(harness.engine.setPlayerValue(id, 'k', unchecked(value))).toEqual({
        status: 'invalid-value',
      });
      expect(harness.engine.getPlayerValue(id, 'k')).toBe('good');
    });
  });

  it('refuses an accessor property without ever calling its getter', async () => {
    await withHarness({}, async (harness) => {
      const { id } = await harness.join('Ada');
      harness.engine.setPlayerValue(id, 'k', 'good');

      let calls = 0;
      const trap = {
        get sneaky(): number {
          calls += 1;
          return 1;
        },
      };

      expect(harness.engine.setPlayerValue(id, 'k', trap)).toEqual({ status: 'invalid-value' });
      expect(calls).toBe(0);
      expect(harness.engine.getPlayerValue(id, 'k')).toBe('good');
    });
  });

  it('refuses a Proxy without running any of its traps', async () => {
    await withHarness({}, async (harness) => {
      const { id } = await harness.join('Ada');
      harness.engine.setPlayerValue(id, 'k', 'good');

      let trapsRun = 0;
      const count = (): void => {
        trapsRun += 1;
      };
      const handler: ProxyHandler<object> = {
        get: (target, property) => {
          count();
          return Reflect.get(target, property);
        },
        ownKeys: (target) => {
          count();
          return Reflect.ownKeys(target);
        },
        getPrototypeOf: (target) => {
          count();
          return Reflect.getPrototypeOf(target);
        },
        getOwnPropertyDescriptor: (target, property) => {
          count();
          return Reflect.getOwnPropertyDescriptor(target, property);
        },
        has: (target, property) => {
          count();
          return Reflect.has(target, property);
        },
      };

      for (const target of [{ a: 1 }, [1, 2]]) {
        expect(harness.engine.setPlayerValue(id, 'k', unchecked(new Proxy(target, handler)))).toEqual({
          status: 'invalid-value',
        });
      }

      const revoked = Proxy.revocable({}, {});
      revoked.revoke();
      expect(harness.engine.setPlayerValue(id, 'k', unchecked(revoked.proxy))).toEqual({
        status: 'invalid-value',
      });

      expect(trapsRun).toBe(0);
      expect(harness.engine.getPlayerValue(id, 'k')).toBe('good');
    });
  });

  it('accepts a value nested exactly to the depth limit', async () => {
    await withHarness({}, async (harness) => {
      const { id } = await harness.join('Ada');
      expect(harness.engine.setPlayerValue(id, 'k', nest(MAX_JSON_DEPTH))).toEqual({ status: 'set' });
    });
  });

  it('accepts null, booleans, zero, the empty string and empty containers', async () => {
    await withHarness({}, async (harness) => {
      const { id } = await harness.join('Ada');
      const accepted: JsonValue[] = [null, true, false, 0, '', [], {}];
      for (const value of accepted) {
        const result: SetValueResult = harness.engine.setPlayerValue(id, 'k', value);
        expect(result).toEqual({ status: 'set' });
        expect(harness.engine.getPlayerValue(id, 'k')).toEqual(value);
      }
    });
  });
});

describe('what survives being written down', () => {
  it('keeps a __proto__ key an ordinary own property, in memory and through the store', async () => {
    await withHarness({}, async (harness) => {
      const { id, client } = await harness.join('Ada');
      // JSON.parse defines __proto__ as an own property, which is the shape a
      // world reading its own data would hand over; an object literal would
      // set a prototype instead.
      const source: unknown = JSON.parse('{"__proto__":{"polluted":true},"b":2}');
      expect(harness.engine.setPlayerValue(id, 'k', unchecked(source))).toEqual({ status: 'set' });

      const held = harness.engine.getPlayerValue(id, 'k');
      expect(Object.hasOwn(held as object, '__proto__')).toBe(true);
      expect(Object.getPrototypeOf(held)).toBe(Object.prototype);
      expect(Reflect.get(held as object, 'polluted')).toBeUndefined();
      expect(Reflect.ownKeys(held as object)).toEqual(['__proto__', 'b']);

      // Leaving is what writes it; the store then reads it back as JSON.
      client.close();
      await settle();

      const stored = await storedValue(harness, id, 'k');
      expect(Object.hasOwn(stored as object, '__proto__')).toBe(true);
      expect(Object.getPrototypeOf(stored)).toBe(Object.prototype);
      expect(stored).toEqual(held);
    });
  });

  it('reads negative zero back as zero, as the next start will load it', async () => {
    await withHarness({}, async (harness) => {
      const { id } = await harness.join('Ada');
      harness.engine.setPlayerValue(id, 'k', -0);
      expect(Object.is(harness.engine.getPlayerValue(id, 'k'), 0)).toBe(true);

      harness.engine.setPlayerValue(id, 'k', [-0, { z: -0 }]);
      const held = harness.engine.getPlayerValue(id, 'k') as [number, { z: number }];
      expect(Object.is(held[0], 0)).toBe(true);
      expect(Object.is(held[1].z, 0)).toBe(true);
    });
  });
});

describe('the size of a value', () => {
  const stringOfBytes = (unit: string, count: number, tail = ''): string => unit.repeat(count) + tail;
  const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

  it('accepts a value whose JSON is exactly MAX_JSON_BYTES and refuses one byte more', async () => {
    await withHarness({}, async (harness) => {
      const { id } = await harness.join('Ada');

      // Two bytes of the JSON are the quotes around the text.
      const exact = stringOfBytes('a', MAX_JSON_BYTES - 2);
      expect(jsonBytes(exact)).toBe(MAX_JSON_BYTES);
      expect(harness.engine.setPlayerValue(id, 'k', exact)).toEqual({ status: 'set' });

      const over = stringOfBytes('a', MAX_JSON_BYTES - 1);
      expect(jsonBytes(over)).toBe(MAX_JSON_BYTES + 1);
      expect(harness.engine.setPlayerValue(id, 'k', over)).toEqual({ status: 'invalid-value' });

      // The refused one left the accepted one in place.
      expect(harness.engine.getPlayerValue(id, 'k')).toBe(exact);
    });
  });

  it('counts bytes and not characters: multi-byte text at and just past the limit', async () => {
    await withHarness({}, async (harness) => {
      const { id } = await harness.join('Ada');

      // Two bytes each: half as many characters as the limit has bytes.
      const twoByte = stringOfBytes('é', (MAX_JSON_BYTES - 2) / 2);
      expect(jsonBytes(twoByte)).toBe(MAX_JSON_BYTES);
      expect(harness.engine.setPlayerValue(id, 'two', twoByte)).toEqual({ status: 'set' });
      expect(harness.engine.setPlayerValue(id, 'two', `${twoByte}a`)).toEqual({
        status: 'invalid-value',
      });
      expect(harness.engine.setPlayerValue(id, 'two', `${twoByte}é`)).toEqual({
        status: 'invalid-value',
      });

      // Four bytes each, as two UTF-16 code units.
      const fourByte = stringOfBytes('😀', (MAX_JSON_BYTES - 2 - 2) / 4, 'aa');
      expect(jsonBytes(fourByte)).toBe(MAX_JSON_BYTES);
      expect(harness.engine.setPlayerValue(id, 'four', fourByte)).toEqual({ status: 'set' });
      expect(harness.engine.setPlayerValue(id, 'four', `${fourByte}a`)).toEqual({
        status: 'invalid-value',
      });
    });
  });

  it('counts the whole of a container, keys and punctuation included', async () => {
    await withHarness({}, async (harness) => {
      const { id } = await harness.join('Ada');

      // {"k":"..."} is the text plus 2 quotes, the key's 3, a colon and braces.
      const overhead = jsonBytes({ k: '' });
      const exact = { k: 'a'.repeat(MAX_JSON_BYTES - overhead) };
      expect(jsonBytes(exact)).toBe(MAX_JSON_BYTES);
      expect(harness.engine.setPlayerValue(id, 'k', exact)).toEqual({ status: 'set' });
      expect(harness.engine.setPlayerValue(id, 'k', { k: `${exact.k}a` })).toEqual({
        status: 'invalid-value',
      });
    });
  });

  it('counts a shared reference every time it appears, and accepts it when the expansion fits', async () => {
    await withHarness({}, async (harness) => {
      const { id } = await harness.join('Ada');
      const shared = [1, 2, 3];
      expect(harness.engine.setPlayerValue(id, 'k', [shared, shared])).toEqual({ status: 'set' });
      expect(harness.engine.getPlayerValue(id, 'k')).toEqual([
        [1, 2, 3],
        [1, 2, 3],
      ]);

      // Each half fits on its own and the two together do not.
      const half = 'a'.repeat(MAX_JSON_BYTES / 2 - 3);
      expect(harness.engine.setPlayerValue(id, 'big', half)).toEqual({ status: 'set' });
      expect(harness.engine.setPlayerValue(id, 'big', [half, half])).toEqual({
        status: 'invalid-value',
      });
    });
  });

  it('refuses a 40-level chain that holds the next level twice, without walking its expansion', async () => {
    await withHarness({}, async (harness) => {
      const { id } = await harness.join('Ada');
      let chain: JsonValue = [0];
      for (let level = 0; level < 40; level += 1) {
        chain = [chain, chain];
      }

      // Two to the fortieth leaves to walk if the expansion is followed, so
      // this returning at all is the assertion; the test's own timeout is what
      // reports a hang.
      expect(harness.engine.setPlayerValue(id, 'k', chain)).toEqual({ status: 'invalid-value' });
      expect(harness.engine.getPlayerValue(id, 'k')).toBeUndefined();
    });
  });
});

// The interval is driven by hand through the clock above, so no test below
// sleeps; settle() then lets the writes the tick queued reach the store.
describe('autosave', () => {
  beforeEach(() => {
    clock.reset();
  });

  async function tick(ms: number): Promise<void> {
    clock.advance(ms);
    await settle();
  }

  it('writes nothing before the interval and writes the value when it elapses, by default every 5000 ms', async () => {
    await withHarness({}, async (harness) => {
      const { id } = await harness.join('Ada');
      harness.engine.setPlayerValue(id, 'k', 'v');
      await settle();
      expect(harness.writes).toEqual([]);

      await tick(4_999);
      expect(harness.writes).toEqual([]);
      expect(await storedValue(harness, id, 'k')).toBeUndefined();

      await tick(1);
      expect(harness.writes).toEqual([{ playerId: id, key: 'k', value: 'v' }]);
      expect(await storedValue(harness, id, 'k')).toBe('v');
    });
  });

  it('follows a configured valueFlushMs', async () => {
    await withHarness({ valueFlushMs: 100 }, async (harness) => {
      const { id } = await harness.join('Ada');
      harness.engine.setPlayerValue(id, 'k', 'v');

      await tick(99);
      expect(harness.writes).toHaveLength(0);
      await tick(1);
      expect(harness.writes).toHaveLength(1);
    });
  });

  it('turns 100 consecutive sets on one key into one write per interval, carrying the last', async () => {
    await withHarness({ valueFlushMs: 1_000 }, async (harness) => {
      const { id } = await harness.join('Ada');
      for (let count = 0; count < 100; count += 1) {
        harness.engine.setPlayerValue(id, 'counter', count);
      }

      await tick(1_000);
      expect(harness.writes).toEqual([{ playerId: id, key: 'counter', value: 99 }]);
      expect(await storedValue(harness, id, 'counter')).toBe(99);

      // And again for the next interval, so the mark was cleared by the write.
      for (let count = 100; count < 200; count += 1) {
        harness.engine.setPlayerValue(id, 'counter', count);
      }
      await tick(1_000);
      expect(harness.writes).toHaveLength(2);
      expect(await storedValue(harness, id, 'counter')).toBe(199);
    });
  });

  it('writes each changed key once, and only the keys that changed', async () => {
    await withHarness({ valueFlushMs: 1_000 }, async (harness) => {
      const { id } = await harness.join('Ada');
      harness.engine.setPlayerValue(id, 'a', 1);
      harness.engine.setPlayerValue(id, 'b', 1);
      await tick(1_000);
      expect(harness.writes.map((write) => write.key).sort()).toEqual(['a', 'b']);

      harness.engine.setPlayerValue(id, 'b', 2);
      await tick(1_000);
      expect(harness.writes.map((write) => write.key).sort()).toEqual(['a', 'b', 'b']);
    });
  });

  it('ends on the last value set, with fewer store calls than sets, when the store is slower than the interval', async () => {
    const gate = makeDeferred();
    await withHarness({ valueFlushMs: 1_000, gate }, async (harness) => {
      const { id } = await harness.join('Ada');

      const sets = 20;
      for (let count = 1; count <= sets; count += 1) {
        harness.engine.setPlayerValue(id, 'k', count);
        // One flush per set, all of them while the first write is still
        // stuck in the store.
        await tick(1_000);
      }

      expect(harness.writes.length).toBeLessThan(sets);
      // Nothing has reached the store yet, so nothing is stored.
      expect(await storedValue(harness, id, 'k')).toBeUndefined();

      gate.resolve();
      await settle();

      expect(harness.writes.length).toBeLessThan(sets);
      expect(harness.writes.at(-1)).toEqual({ playerId: id, key: 'k', value: sets });
      expect(await storedValue(harness, id, 'k')).toBe(sets);

      // Nothing is left waiting: another interval has nothing to write.
      const callsSoFar = harness.writes.length;
      await tick(1_000);
      expect(harness.writes).toHaveLength(callsSoFar);
    });
  });

  it('makes no store call on an idle interval, before or after a flush', async () => {
    await withHarness({ valueFlushMs: 1_000 }, async (harness) => {
      const { id } = await harness.join('Ada');
      await tick(5_000);
      expect(harness.writes).toEqual([]);

      harness.engine.setPlayerValue(id, 'k', 1);
      await tick(1_000);
      expect(harness.writes).toHaveLength(1);

      await tick(5_000);
      expect(harness.writes).toHaveLength(1);
    });
  });

  it('flushes a leaving player at once, including what their room set in onLeave, and no one else', async () => {
    await withHarness({}, async (harness) => {
      const ada = await harness.join('Ada');
      const bo = await harness.join('Bo');
      harness.engine.setPlayerValue(ada.id, 'mine', 'a');
      harness.engine.setPlayerValue(bo.id, 'mine', 'b');
      await settle();
      expect(harness.writes).toEqual([]);

      // No interval has elapsed: only the departure can have caused a write.
      ada.client.close();
      await settle();

      expect(harness.writes.map((write) => write.playerId)).toEqual([ada.id, ada.id]);
      expect(harness.writes.map((write) => write.key).sort()).toEqual(['left-from', 'mine']);
      expect(await storedValue(harness, ada.id, 'mine')).toBe('a');
      expect(await storedValue(harness, ada.id, 'left-from')).toBe('hub');
      expect(await storedValue(harness, bo.id, 'mine')).toBeUndefined();
    });
  });

  it('flushes dirty values when the engine stops', async () => {
    const harness = await buildHarness();
    try {
      const { id } = await harness.join('Ada');
      harness.engine.setPlayerValue(id, 'k', 'v');
      await settle();
      expect(harness.writes).toEqual([]);
    } finally {
      await harness.teardown();
    }

    // Recorded at the call, because the stores are closed by now.
    expect(harness.writes).toContainEqual({
      playerId: expect.any(String) as string,
      key: 'k',
      value: 'v',
    });
  });

  it('still writes a key in the next run after a stop and a second start', async () => {
    const harness = await buildHarness({ valueFlushMs: 1_000 });
    let secondRun = false;
    try {
      const first = await harness.join('Ada');
      harness.engine.setPlayerValue(first.id, 'k', 'one');
      await tick(1_000);
      expect(harness.writes).toHaveLength(1);

      harness.engine.setPlayerValue(first.id, 'k', 'two');
      await harness.engine.stop();
      const afterStop = harness.writes.length;
      // Beside the write the room's onLeave adds for the same departure.
      expect(harness.writes).toContainEqual({ playerId: first.id, key: 'k', value: 'two' });

      await harness.engine.start();
      secondRun = true;

      const second = await harness.join('Bo');
      harness.engine.setPlayerValue(second.id, 'k', 'three');
      await tick(1_000);

      expect(harness.writes.length).toBe(afterStop + 1);
      expect(harness.writes.at(-1)).toEqual({ playerId: second.id, key: 'k', value: 'three' });
    } finally {
      if (secondRun) {
        await harness.engine.stop();
      }
    }
  });
});

describe('a write the store refused', () => {
  beforeEach(() => {
    clock.reset();
  });

  async function tick(ms: number): Promise<void> {
    clock.advance(ms);
    await settle();
  }

  const EVERY = 1_000;

  it('is retried on the next interval after one failure, with nothing set again, and the store ends up holding it', async () => {
    const failure = { failing: true };
    await withHarness({ valueFlushMs: EVERY, failure }, async (harness) => {
      const { id } = await harness.join('Ada');
      harness.engine.setPlayerValue(id, 'k', 'v');
      await tick(EVERY);
      expect(harness.writes).toHaveLength(1);
      expect(await storedValue(harness, id, 'k')).toBeUndefined();

      failure.failing = false;
      await tick(EVERY);

      expect(harness.writes).toHaveLength(2);
      expect(harness.writes.at(-1)).toEqual({ playerId: id, key: 'k', value: 'v' });
      expect(await storedValue(harness, id, 'k')).toBe('v');
    });
  });

  it('is attempted exactly once per interval against a store that keeps failing', async () => {
    const failure = { failing: true };
    await withHarness({ valueFlushMs: EVERY, failure }, async (harness) => {
      const { id } = await harness.join('Ada');
      harness.engine.setPlayerValue(id, 'k', 'v');

      for (let interval = 1; interval <= 5; interval += 1) {
        await tick(EVERY);
        expect(harness.writes).toHaveLength(interval);
      }
    });
  });

  it('retries with the newest value, in one call, when the key was set again after the failure', async () => {
    const failure = { failing: true };
    await withHarness({ valueFlushMs: EVERY, failure }, async (harness) => {
      const { id } = await harness.join('Ada');
      harness.engine.setPlayerValue(id, 'k', 'old');
      await tick(EVERY);
      expect(harness.writes).toHaveLength(1);

      failure.failing = false;
      harness.engine.setPlayerValue(id, 'k', 'mid');
      harness.engine.setPlayerValue(id, 'k', 'newest');
      await tick(EVERY);

      expect(harness.writes).toHaveLength(2);
      expect(harness.writes.at(-1)).toEqual({ playerId: id, key: 'k', value: 'newest' });
      expect(await storedValue(harness, id, 'k')).toBe('newest');
    });
  });

  it('is still retried by the next autosave after the player has left', async () => {
    const failure = { failing: true };
    await withHarness({ valueFlushMs: EVERY, failure }, async (harness) => {
      const ada = await harness.join('Ada');
      harness.engine.setPlayerValue(ada.id, 'k', 'v');
      await tick(EVERY);

      ada.client.close();
      await settle();
      expect(harness.engine.getPlayers()).toEqual([]);

      failure.failing = false;
      await tick(EVERY);

      expect(await storedValue(harness, ada.id, 'k')).toBe('v');
    });
  });

  it('is attempted once per dirty key in the final flush of stop, which neither hangs nor calls the store afterwards, and the next run does not retry it', async () => {
    const failure = { failing: true };
    const harness = await buildHarness({ valueFlushMs: EVERY, failure });
    let restarted = false;
    try {
      const ada = await harness.join('Ada');
      harness.engine.setPlayerValue(ada.id, 'k', 'v');
      ada.client.close();
      await settle();
      const beforeStop = harness.writes.length;

      await harness.engine.stop();

      const final = harness.writes.slice(beforeStop);
      expect(final.map((write) => write.key).sort()).toEqual(['k', 'left-from']);
      const afterStop = harness.writes.length;
      await settle();
      await tick(EVERY * 3);
      expect(harness.writes).toHaveLength(afterStop);

      failure.failing = false;
      await harness.engine.start();
      restarted = true;
      await tick(EVERY * 3);

      expect(harness.writes).toHaveLength(afterStop);
      expect(await storedValue(harness, ada.id, 'k')).toBeUndefined();
    } finally {
      if (restarted) {
        await harness.engine.stop();
      }
    }
  });

  it('is not repeated on later idle intervals once it succeeded', async () => {
    await withHarness({ valueFlushMs: EVERY }, async (harness) => {
      const { id } = await harness.join('Ada');
      harness.engine.setPlayerValue(id, 'k', 'v');
      await tick(EVERY);
      expect(harness.writes).toHaveLength(1);

      await tick(EVERY * 5);
      expect(harness.writes).toHaveLength(1);
      expect(await storedValue(harness, id, 'k')).toBe('v');
    });
  });
});

describe('a value across a real restart', () => {
  it('is held by the second engine for the same player, and not for another', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mudloom-player-values-'));
    try {
      const dbPath = join(dir, 'world.db');

      const first = await buildHarness({ stores: makeSqliteStores({ dbPath, logger: silentLogger }) });
      const ada = await first.join('Ada');
      const bo = await first.join('Bo');
      const quest = { step: 2, tags: ['a', 'b'], nested: { done: false } };
      first.engine.setPlayerValue(ada.id, 'quest', quest);
      // No interval and no leave: stopping is what has to carry it to disk.
      await first.teardown();

      const second = await buildHarness({ stores: makeSqliteStores({ dbPath, logger: silentLogger }) });
      try {
        const adaAgain = await second.join('Ada');
        const boAgain = await second.join('Bo');
        expect(adaAgain.id).toBe(ada.id);
        expect(boAgain.id).toBe(bo.id);

        const loaded = second.engine.getPlayerValue(adaAgain.id, 'quest');
        expect(loaded).toEqual(quest);
        expect(isDeepFrozen(loaded)).toBe(true);
        expect(second.engine.getPlayerValue(boAgain.id, 'quest')).toBeUndefined();
      } finally {
        await second.teardown();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('the valueFlushMs setting', () => {
  async function buildWith(valueFlushMs: number | undefined): Promise<void> {
    const stores = makeSqliteStores({ dbPath: ':memory:', logger: silentLogger });
    try {
      new GameEngine({
        name: 'Flush Config World',
        gamePath: worldDir,
        logger: silentLogger,
        stores,
        transports: [],
        ...(valueFlushMs === undefined ? {} : { valueFlushMs }),
      });
    } finally {
      await stores.close();
    }
  }

  it.each([
    ['zero', 0],
    ['negative', -1],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['a fraction below one', 0.5],
    ['above the timer ceiling', 2_147_483_648],
  ])('refuses %s in the constructor', async (_label, valueFlushMs) => {
    await expect(buildWith(valueFlushMs)).rejects.toThrow(/valueFlushMs/);
  });

  it.each([
    ['left out', undefined],
    ['the smallest interval', 1],
    ['the timer ceiling', 2_147_483_647],
  ])('accepts %s', async (_label, valueFlushMs) => {
    await expect(buildWith(valueFlushMs)).resolves.toBeUndefined();
  });
});
