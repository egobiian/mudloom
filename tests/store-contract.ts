import { describe, expect, it } from 'vitest';

// Not exported from @mudloom/server's public entry point on purpose, the same
// reasoning every other suite in this repository gives for its own imports:
// straight from source by relative .ts path, so this file never depends on
// packages/server having been built.
import type {
  INewItem,
  INewPlayer,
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
        const item: INewItem = { prototypeId: 'sword', holder };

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

        const created = await stores.items.create({ prototypeId: HOSTILE_TEXT, holder });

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
