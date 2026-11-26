import { describe, expect, it } from 'vitest';

import type { JsonObject, JsonValue } from '@mudloom/shared';

// Not exported from @mudloom/server's public entry point on purpose, the same
// reasoning every other suite in this repository gives for its own imports:
// straight from source by relative .ts path, so this file never depends on
// packages/server having been built.
import type {
  INewItem,
  INewPlayer,
  IStoredItem,
  IStores,
  ItemHolder,
} from '../packages/server/src/persistence/stores.ts';

// The battery persistence/stores.ts asks for, written once and run against
// whatever implements IStores — the same idea as
// tests/transport-contract.ts's runTransportContractSuite, applied to the
// other seam GameEngineConfig takes. This phase invested in storage being
// replaceable — the game this engine is being built for will run on
// Postgres — and until this file existed nothing checked that claim beyond
// "compiles against the interface". A second implementation that answers an
// absent row with the wrong shape, or that lets one hostile string reach a
// query unescaped, would have shipped and been found in production instead
// of here.
//
// Never itself a suite: nothing in tests/**/*.test.ts matches this file's
// name, so vitest never collects it on its own. tests/persistence.test.ts is
// the only file that calls it today, built on makeSqliteStores; a second
// store implementation brings its own factory and gets every case below for
// free.
//
// No assertion below may name SQLite, a database path, or any other detail
// that belongs to one implementation: what is checked is the promise
// persistence/stores.ts makes, not the one file that currently keeps it.
export interface StoreContractConfig {
  // Named in the describe block this produces, the same reasoning
  // TransportContractConfig gives for its own `name`.
  name: string;
  // A fresh, empty store on every call — nothing carried over between cases,
  // the same isolation createTransport() promises in
  // tests/transport-contract.ts. Already open and ready to use: IStores.open()
  // exists so a *stopped* engine can become startable again, and this battery
  // never stops anything, so asserting on that call here would be testing a
  // detail of one caller's lifecycle rather than the interface every case
  // below actually exercises.
  createStore(): IStores;
}

// A string built to break a query assembled by pasting a value into SQL text
// instead of binding it: a single quote breaks a string literal, a percent
// sign is SQL's own LIKE wildcard, and the run of characters outside ASCII is
// what a byte-counting length check gets wrong. Every method below that takes
// text is asked to carry this all the way through unchanged rather than
// merely "some string" — an implementation that mishandles it fails at the
// assertion that says so, not three calls later against a value that
// happened to look safe.
const HOSTILE_TEXT = 'O\'Brien 100% café 名前 "quoted"';

export function runStoreContractSuite(config: StoreContractConfig): void {
  describe(`store contract: ${config.name}`, () => {
    describe('players', () => {
      it('answers an empty list before anything has been stored', async () => {
        const stores = config.createStore();

        await expect(stores.players.listAll()).resolves.toEqual([]);

        await stores.close();
      });

      it('findByUsername answers undefined for a name nobody has claimed', async () => {
        const stores = config.createStore();

        await expect(stores.players.findByUsername('nobody')).resolves.toBeUndefined();

        await stores.close();
      });

      it('create mints an id and returns the row it stored', async () => {
        const stores = config.createStore();
        const player: INewPlayer = { username: 'Ada', roomId: 'start' };

        const stored = await stores.players.create(player);

        // The id is the store's own to mint — the caller has no id to offer —
        // so the only claim this file can check is that one came back at all.
        expect(typeof stored.id).toBe('string');
        expect(stored.id.length).toBeGreaterThan(0);
        expect(stored.username).toBe('Ada');
        expect(stored.roomId).toBe('start');
        expect(typeof stored.lastSeenAt).toBe('number');

        await stores.close();
      });

      it('finds a created player back by the exact name it was created with', async () => {
        const stores = config.createStore();
        const created = await stores.players.create({ username: 'Bram', roomId: 'start' });

        await expect(stores.players.findByUsername('Bram')).resolves.toEqual(created);

        await stores.close();
      });

      it('finds a created player back regardless of case: User1, user1 and USER1 are one player', async () => {
        const stores = config.createStore();
        const created = await stores.players.create({ username: 'User1', roomId: 'start' });

        for (const attempt of ['User1', 'user1', 'USER1']) {
          const found = await stores.players.findByUsername(attempt);
          expect(found?.id).toBe(created.id);
        }

        await stores.close();
      });

      it('refuses a username already claimed once folded, leaving the original the only row stored', async () => {
        const stores = config.createStore();
        const original = await stores.players.create({ username: 'User1', roomId: 'start' });

        // The exact spelling included: creating 'User1' again is as much a
        // collision on the folded name as 'user1' or 'USER1' is.
        for (const attempt of ['User1', 'user1', 'USER1']) {
          await expect(
            stores.players.create({ username: attempt, roomId: 'start' }),
          ).rejects.toThrow();
        }

        const all = await stores.players.listAll();
        expect(all).toHaveLength(1);
        expect(all[0]?.id).toBe(original.id);
        // The row's own casing survives every rejected attempt at a different
        // one: a create() that fails never touches the row that already
        // exists, so what is stored is exactly what the first call wrote.
        expect(all[0]?.username).toBe('User1');

        await stores.close();
      });

      it('carries a username with quotes, a percent sign and characters outside ASCII through create and findByUsername unchanged', async () => {
        const stores = config.createStore();

        const created = await stores.players.create({ username: HOSTILE_TEXT, roomId: 'start' });
        expect(created.username).toBe(HOSTILE_TEXT);

        await expect(stores.players.findByUsername(HOSTILE_TEXT)).resolves.toEqual(created);

        await stores.close();
      });

      it('setRoom moves a stored player, and listAll reflects a room id carrying quotes, a percent sign and characters outside ASCII', async () => {
        const stores = config.createStore();
        const created = await stores.players.create({ username: 'Traveler', roomId: 'start' });

        await stores.players.setRoom(created.id, HOSTILE_TEXT);

        const all = await stores.players.listAll();
        expect(all.find((row) => row.id === created.id)?.roomId).toBe(HOSTILE_TEXT);

        await stores.close();
      });

      it('setRoom against an id nothing stores answers with no error, and stores no row for it', async () => {
        const stores = config.createStore();

        await expect(
          stores.players.setRoom('no-such-player', 'anywhere'),
        ).resolves.toBeUndefined();
        await expect(stores.players.listAll()).resolves.toEqual([]);

        await stores.close();
      });

      it('touch on a stored player id succeeds silently', async () => {
        const stores = config.createStore();
        const created = await stores.players.create({ username: 'Punctual', roomId: 'start' });

        await expect(stores.players.touch(created.id)).resolves.toBeUndefined();

        await stores.close();
      });

      it('touch against an id nothing stores answers with no error, and stores no row for it', async () => {
        const stores = config.createStore();

        await expect(stores.players.touch('no-such-player')).resolves.toBeUndefined();
        await expect(stores.players.listAll()).resolves.toEqual([]);

        await stores.close();
      });

      // listValues() promises no order, so every case below sorts or looks a
      // row up by what it holds rather than by where it landed in the answer.
      it('listValues answers an empty list before any value has been stored', async () => {
        const stores = config.createStore();

        await expect(stores.players.listValues()).resolves.toEqual([]);

        await stores.close();
      });

      it('setValue stores a value under a key, and listValues answers it with the player and key it was stored under', async () => {
        const stores = config.createStore();
        const player = await stores.players.create({ username: 'Collector', roomId: 'start' });

        await stores.players.setValue(player.id, 'gold', 25);

        await expect(stores.players.listValues()).resolves.toEqual([
          { playerId: player.id, key: 'gold', value: 25 },
        ]);

        await stores.close();
      });

      it('setValue on a key that already holds a value replaces it: one row is left, carrying the new value', async () => {
        const stores = config.createStore();
        const player = await stores.players.create({ username: 'Fickle', roomId: 'start' });

        await stores.players.setValue(player.id, 'mood', 'calm');
        await stores.players.setValue(player.id, 'mood', { state: 'angry', level: 3 });

        await expect(stores.players.listValues()).resolves.toEqual([
          { playerId: player.id, key: 'mood', value: { state: 'angry', level: 3 } },
        ]);

        await stores.close();
      });

      it('carries nested objects, arrays, strings, numbers, booleans and null through setValue and listValues unchanged', async () => {
        const stores = config.createStore();
        const player = await stores.players.create({ username: 'Archivist', roomId: 'start' });
        const nested: JsonValue = {
          text: 'plain',
          count: 42,
          ratio: -0.5,
          flag: true,
          off: false,
          nothing: null,
          list: [1, 'two', false, null, { deep: [[], {}] }],
          inner: { a: { b: { c: 'bottom' } } },
        };
        // Scalars and empty containers at the top level, because a value is
        // not required to be an object, and falsy ones are what a store that
        // tests truthiness instead of presence loses.
        const stored: Record<string, JsonValue> = {
          nested,
          string: 'hello',
          number: 7,
          zero: 0,
          boolean: true,
          no: false,
          nothing: null,
          emptyString: '',
          emptyList: [],
          emptyObject: {},
        };

        for (const [key, value] of Object.entries(stored)) {
          await stores.players.setValue(player.id, key, value);
        }

        const rows = await stores.players.listValues();
        expect(rows).toHaveLength(Object.keys(stored).length);
        for (const [key, value] of Object.entries(stored)) {
          const row = rows.find((candidate) => candidate.key === key);
          expect(row?.playerId).toBe(player.id);
          expect(row?.value).toEqual(value);
        }

        await stores.close();
      });

      it('carries quotes, a percent sign and characters outside ASCII through setValue and listValues unchanged, as a key and as a value', async () => {
        const stores = config.createStore();
        const player = await stores.players.create({ username: 'Scribe', roomId: 'start' });

        await stores.players.setValue(player.id, HOSTILE_TEXT, HOSTILE_TEXT);
        await stores.players.setValue(player.id, 'plain', { [HOSTILE_TEXT]: [HOSTILE_TEXT] });

        const rows = await stores.players.listValues();
        expect(rows).toHaveLength(2);
        expect(rows.find((row) => row.key === HOSTILE_TEXT)).toEqual({
          playerId: player.id,
          key: HOSTILE_TEXT,
          value: HOSTILE_TEXT,
        });
        expect(rows.find((row) => row.key === 'plain')?.value).toEqual({
          [HOSTILE_TEXT]: [HOSTILE_TEXT],
        });

        await stores.close();
      });

      it('keeps values apart per player: the same key holds two separate values, and writing one leaves the other alone', async () => {
        const stores = config.createStore();
        const first = await stores.players.create({ username: 'First', roomId: 'start' });
        const second = await stores.players.create({ username: 'Second', roomId: 'start' });

        await stores.players.setValue(first.id, 'title', 'knight');
        await stores.players.setValue(second.id, 'title', 'bard');
        await stores.players.setValue(first.id, 'only-first', true);

        // Overwriting the first player's key must not reach the second's.
        await stores.players.setValue(first.id, 'title', 'king');

        const rows = await stores.players.listValues();
        expect(rows).toHaveLength(3);
        expect(rows.find((row) => row.playerId === first.id && row.key === 'title')?.value).toBe(
          'king',
        );
        expect(rows.find((row) => row.playerId === second.id && row.key === 'title')?.value).toBe(
          'bard',
        );
        expect(
          rows.find((row) => row.playerId === first.id && row.key === 'only-first')?.value,
        ).toBe(true);
        expect(rows.filter((row) => row.playerId === second.id)).toHaveLength(1);

        await stores.close();
      });

      it('delete removes the row: findByUsername, in any case of the name, and listAll no longer return it', async () => {
        const stores = config.createStore();
        const ada = await stores.players.create({ username: 'Ada', roomId: 'start' });

        await stores.players.delete(ada.id);

        await expect(stores.players.findByUsername('Ada')).resolves.toBeUndefined();
        await expect(stores.players.findByUsername('ADA')).resolves.toBeUndefined();
        await expect(stores.players.findByUsername('ada')).resolves.toBeUndefined();
        await expect(stores.players.listAll()).resolves.toEqual([]);

        await stores.close();
      });

      it("delete removes that player's values and leaves other players' rows and values untouched", async () => {
        const stores = config.createStore();
        const gone = await stores.players.create({ username: 'Gone', roomId: 'start' });
        const kept = await stores.players.create({ username: 'Kept', roomId: 'start' });
        await stores.players.setValue(gone.id, 'title', 'knight');
        await stores.players.setValue(gone.id, 'gold', 5);
        await stores.players.setValue(kept.id, 'title', 'bard');

        await stores.players.delete(gone.id);

        const rows = await stores.players.listValues();
        expect(rows.filter((row) => row.playerId === gone.id)).toEqual([]);
        expect(rows).toHaveLength(1);
        expect(rows[0]?.playerId).toBe(kept.id);
        expect(rows[0]?.key).toBe('title');
        expect(rows[0]?.value).toBe('bard');
        const players = await stores.players.listAll();
        expect(players.map((player) => player.id)).toEqual([kept.id]);
        await expect(stores.players.findByUsername('Kept')).resolves.toBeDefined();

        await stores.close();
      });

      it('delete against an id nothing stores answers with no error and removes nothing', async () => {
        const stores = config.createStore();
        const ada = await stores.players.create({ username: 'Ada', roomId: 'start' });
        await stores.players.setValue(ada.id, 'title', 'knight');

        await expect(stores.players.delete('no-such-id')).resolves.toBeUndefined();

        await expect(stores.players.listAll()).resolves.toHaveLength(1);
        await expect(stores.players.listValues()).resolves.toHaveLength(1);

        await stores.close();
      });

      it('a name can be created again after its player is deleted, as a new player with a new id', async () => {
        const stores = config.createStore();
        const first = await stores.players.create({ username: 'Ada', roomId: 'start' });
        await stores.players.setValue(first.id, 'title', 'knight');

        await stores.players.delete(first.id);
        const second = await stores.players.create({ username: 'ADA', roomId: 'elsewhere' });

        expect(second.id).not.toBe(first.id);
        const found = await stores.players.findByUsername('ada');
        expect(found?.id).toBe(second.id);
        expect(found?.roomId).toBe('elsewhere');
        await expect(stores.players.listValues()).resolves.toEqual([]);

        await stores.close();
      });
    });

    describe('items', () => {
      it('answers an empty list before anything has been stored', async () => {
        const stores = config.createStore();

        await expect(stores.items.listAll()).resolves.toEqual([]);

        await stores.close();
      });

      it('create mints an id and returns the row it stored, holder included', async () => {
        const stores = config.createStore();
        const holder: ItemHolder = { kind: 'room', id: 'start' };
        const item: INewItem = { prototypeId: 'sword', holder, data: {} };

        const stored = await stores.items.create(item);

        expect(typeof stored.id).toBe('string');
        expect(stored.id.length).toBeGreaterThan(0);
        expect(stored.prototypeId).toBe('sword');
        expect(stored.holder).toEqual(holder);

        await stores.close();
      });

      it('carries a prototype id and a holder id with quotes, a percent sign and characters outside ASCII through create unchanged', async () => {
        const stores = config.createStore();
        const holder: ItemHolder = { kind: 'player', id: HOSTILE_TEXT };

        const created = await stores.items.create({ prototypeId: HOSTILE_TEXT, holder, data: {} });

        expect(created.prototypeId).toBe(HOSTILE_TEXT);
        expect(created.holder).toEqual(holder);
        await expect(stores.items.listAll()).resolves.toEqual([created]);

        await stores.close();
      });

      it('setHolder moves a stored instance, and listAll reflects the new holder', async () => {
        const stores = config.createStore();
        const created = await stores.items.create({
          prototypeId: 'sword',
          holder: { kind: 'room', id: 'start' },
          data: {},
        });
        const newHolder: ItemHolder = { kind: 'player', id: 'player-1' };

        await stores.items.setHolder(created.id, newHolder);

        const all = await stores.items.listAll();
        expect(all.find((row) => row.id === created.id)?.holder).toEqual(newHolder);

        await stores.close();
      });

      it('setHolder against an id nothing stores answers with no error, and stores no row for it', async () => {
        const stores = config.createStore();

        await expect(
          stores.items.setHolder('no-such-item', { kind: 'room', id: 'start' }),
        ).resolves.toBeUndefined();
        await expect(stores.items.listAll()).resolves.toEqual([]);

        await stores.close();
      });

      it('delete removes a stored instance from listAll', async () => {
        const stores = config.createStore();
        const created = await stores.items.create({
          prototypeId: 'sword',
          holder: { kind: 'room', id: 'start' },
          data: {},
        });

        await stores.items.delete(created.id);

        await expect(stores.items.listAll()).resolves.toEqual([]);

        await stores.close();
      });

      it('delete against an id that does not exist answers with no error rather than an exception', async () => {
        const stores = config.createStore();

        await expect(stores.items.delete('no-such-item')).resolves.toBeUndefined();

        await stores.close();
      });

      it('insert stores the row exactly as given, the caller id included', async () => {
        const stores = config.createStore();
        const item: IStoredItem = {
          id: 'minted-by-the-caller',
          prototypeId: 'sword',
          holder: { kind: 'room', id: 'start' },
          data: {},
        };

        await expect(stores.items.insert(item)).resolves.toBeUndefined();

        await expect(stores.items.listAll()).resolves.toEqual([item]);

        await stores.close();
      });

      it('carries an id, a prototype id and a holder id with quotes, a percent sign and characters outside ASCII through insert unchanged', async () => {
        const stores = config.createStore();
        const item: IStoredItem = {
          id: HOSTILE_TEXT,
          prototypeId: HOSTILE_TEXT,
          holder: { kind: 'player', id: HOSTILE_TEXT },
          data: {},
        };

        await stores.items.insert(item);

        await expect(stores.items.listAll()).resolves.toEqual([item]);

        await stores.close();
      });

      it('an inserted row is moved by setHolder like a created one', async () => {
        const stores = config.createStore();
        await stores.items.insert({
          id: 'item-1',
          prototypeId: 'sword',
          holder: { kind: 'room', id: 'start' },
          data: {},
        });
        const newHolder: ItemHolder = { kind: 'player', id: 'player-1' };

        await stores.items.setHolder('item-1', newHolder);

        await expect(stores.items.listAll()).resolves.toEqual([
          { id: 'item-1', prototypeId: 'sword', holder: newHolder, data: {} },
        ]);

        await stores.close();
      });

      it('an inserted row is removed by delete like a created one', async () => {
        const stores = config.createStore();
        await stores.items.insert({
          id: 'item-1',
          prototypeId: 'sword',
          holder: { kind: 'room', id: 'start' },
          data: {},
        });

        await stores.items.delete('item-1');

        await expect(stores.items.listAll()).resolves.toEqual([]);

        await stores.close();
      });

      it('insert of an id that already exists is rejected and leaves the original row as the only one', async () => {
        const stores = config.createStore();
        const original: IStoredItem = {
          id: 'item-1',
          prototypeId: 'sword',
          holder: { kind: 'room', id: 'start' },
          data: {},
        };
        await stores.items.insert(original);

        await expect(
          stores.items.insert({
            id: 'item-1',
            prototypeId: 'shield',
            holder: { kind: 'player', id: 'player-1' },
            data: {},
          }),
        ).rejects.toThrow();

        await expect(stores.items.listAll()).resolves.toEqual([original]);

        await stores.close();
      });
      it('create and insert persist data, and listAll answers it: nested objects, arrays and hostile text as key and value', async () => {
        const stores = config.createStore();
        const data: JsonObject = {
          nested: { deep: { list: [1, 'two', null, true, { x: [] }] } },
          [HOSTILE_TEXT]: HOSTILE_TEXT,
          empty: {},
        };

        const created = await stores.items.create({
          prototypeId: 'sword',
          holder: { kind: 'room', id: 'start' },
          data,
        });
        const inserted: IStoredItem = {
          id: 'inserted',
          prototypeId: 'sword',
          holder: { kind: 'room', id: 'start' },
          data,
        };
        await stores.items.insert(inserted);

        expect(created.data).toEqual(data);
        const all = await stores.items.listAll();
        expect(all.find((row) => row.id === created.id)?.data).toEqual(data);
        expect(all.find((row) => row.id === 'inserted')).toEqual(inserted);

        await stores.close();
      });

      it('answers an empty data object for a row created or inserted with {}', async () => {
        const stores = config.createStore();
        const created = await stores.items.create({
          prototypeId: 'sword',
          holder: { kind: 'room', id: 'start' },
          data: {},
        });

        const all = await stores.items.listAll();
        expect(all.find((row) => row.id === created.id)?.data).toEqual({});

        await stores.close();
      });

      it('setData replaces the whole bag: keys absent from the new one are gone', async () => {
        const stores = config.createStore();
        const created = await stores.items.create({
          prototypeId: 'sword',
          holder: { kind: 'room', id: 'start' },
          data: { charges: 3, owner: 'ada', [HOSTILE_TEXT]: [1, 2] },
        });

        await expect(
          stores.items.setData(created.id, { charges: 2, note: { a: HOSTILE_TEXT } }),
        ).resolves.toBeUndefined();

        const row = (await stores.items.listAll()).find((candidate) => candidate.id === created.id);
        expect(row?.data).toEqual({ charges: 2, note: { a: HOSTILE_TEXT } });
        expect(row?.holder).toEqual({ kind: 'room', id: 'start' });

        await stores.items.setData(created.id, {});
        const emptied = (await stores.items.listAll()).find((candidate) => candidate.id === created.id);
        expect(emptied?.data).toEqual({});

        await stores.close();
      });

      it('setData against an id nothing stores answers with no error, and stores no row for it', async () => {
        const stores = config.createStore();

        await expect(stores.items.setData('no-such-item', { a: 1 })).resolves.toBeUndefined();
        await expect(stores.items.listAll()).resolves.toEqual([]);

        await stores.close();
      });

      it('setData after delete stores no row for the deleted id', async () => {
        const stores = config.createStore();
        const created = await stores.items.create({
          prototypeId: 'sword',
          holder: { kind: 'room', id: 'start' },
          data: { a: 1 },
        });
        await stores.items.delete(created.id);

        await expect(stores.items.setData(created.id, { a: 2 })).resolves.toBeUndefined();

        await expect(stores.items.listAll()).resolves.toEqual([]);

        await stores.close();
      });
    });

    describe('close()', () => {
      it('leaves both stores unusable: an operation attempted afterwards is rejected rather than hanging or quietly succeeding', async () => {
        const stores = config.createStore();

        await stores.close();

        await expect(stores.players.listAll()).rejects.toThrow();
        await expect(stores.items.listAll()).rejects.toThrow();
      });
    });
  });
}
