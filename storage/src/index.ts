import type { ILogger, IStores } from '@mudloom/server';

import { Database } from './Database.ts';
import { ItemStore } from './ItemStore.ts';
import { PlayerStore } from './PlayerStore.ts';

// The entry point of this store implementation. Whoever wires a world to the
// engine imports from here, exactly as they import a transport from
// transports/socketio/: what the directory holds inside stays its own business,
// and the engine is handed an IStores that names no database.
//
// The .ts extensions above are the real ones, because Node runs this side of the
// repository as authored — it erases the types and never rewrites a specifier.
// Nothing here imports an npm package: the driver is node:sqlite, which ships
// with the Node this project already requires, which is what lets this directory
// run as source with nothing installed for it.

export interface SqliteStoresOptions {
  // A filesystem path, or ':memory:' for a database that lives as long as the
  // connection and writes nothing to disk — which is what a test passes, and
  // what nothing pointed at real data ever should.
  //
  // Resolved by the caller from its own module rather than from the working
  // directory, which differs between launch modes.
  dbPath: string;
  // Required, and not defaulted to console. This directory is a library like the
  // engine is: where its output goes is the caller's decision, and the caller
  // already has a logger — the one it gave the engine. Requiring it is also what
  // keeps this directory free of any runtime import, since the type is erased
  // and nothing here has to reach into a built package to find a default.
  logger: ILogger;
}

// Opens the database, applies whatever migrations it has not run, and hands back
// both stores ready to use.
//
// Migrating here rather than in the engine is the point of the function: the
// engine's loadWorld() reads the stores before anything is started, so what it
// is handed has to work already. An engine that had to migrate first would need
// to know what a migration is.
export function makeSqliteStores(options: SqliteStoresOptions): IStores {
  const database = new Database({ dbPath: options.dbPath, logger: options.logger });

  // Opened here rather than at the engine's first start(), so the stores this
  // returns are usable the moment the caller holds them.
  database.open();

  // The player store takes the database, because it has statements to prepare
  // against it; the item store still has none, since the schema declares no table
  // for an instance to live in, and a reference nothing reads is a reference that
  // quietly goes stale. It gets one with the migration that gives it a table.
  //
  // The Database and not a connection: a store that held the handle would hold
  // the one this factory opened, and the engine closes its stores when it stops
  // and opens them again when it starts.
  const players = new PlayerStore(database);
  const items = new ItemStore();

  return {
    players,
    items,
    // Both are async because the seam is: the engine awaits them, and the day
    // this is a driver with a network in the middle the interface does not move.
    // Under DatabaseSync the promise is resolved before it is handed back.
    //
    // open() does nothing on a database that is already open, which is the
    // ordinary case — this factory opened it — and reopens the one a stop()
    // closed, which is what makes a stopped engine startable. On ':memory:' the
    // reopened database is a new and empty one, because an in-memory database
    // lives exactly as long as its connection: a test that means to outlive a
    // restart takes a file.
    async open(): Promise<void> {
      database.open();
    },
    async close(): Promise<void> {
      database.close();
    },
  };
}
