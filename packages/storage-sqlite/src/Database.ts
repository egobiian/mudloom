import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { StatementSync } from 'node:sqlite';

import type { ILogger } from '@mudloom/server';

import { MIGRATIONS } from './migrations.js';

// The path that means no file at all: a database that lives as long as the
// connection and touches no disk.
const IN_MEMORY = ':memory:';

// The connection, and the only thing in this repository that opens one. The
// driver is node:sqlite's DatabaseSync, which ships with the Node this project
// already requires: no package to install, no native binding to match a platform
// and an ABI, and nothing here that a `npm install` could fail to provide.
//
// Opening is where migrations happen, rather than in the engine, which is what
// lets a store be handed over already usable — loadWorld() reads it before
// anything is started, and by then the tables it reads are there.

export interface DatabaseOptions {
  // A filesystem path, or ':memory:' for a database that lives exactly as long
  // as the connection and touches no disk at all. Absolute, and resolved by the
  // caller from its own module: the working directory differs between launch
  // modes, and a relative path would put the database somewhere different in
  // each of them.
  dbPath: string;
  // Handed in and never chosen here, exactly as the engine's is: a library that
  // writes to stdout has taken a decision that was not its to take, and the
  // process this runs in already has a logger — the one it gave the engine.
  logger: ILogger;
}

export class Database {
  private readonly dbPath: string;
  private readonly logger: ILogger;
  // Absent means closed, which is a state this class is allowed to be in: the
  // engine closes its stores when it stops and opens them again when it starts,
  // so the handle outlives neither.
  private handle: DatabaseSync | undefined = undefined;
  // Every statement prepared against the handle above, by its own SQL. A
  // prepared statement belongs to the connection it was prepared on, so this map
  // is emptied by close() and refilled by the first call after the next open():
  // a store holding one across a restart would be holding a statement whose
  // connection is gone. Keyed by the text because the text is what identifies a
  // statement — a store asks for the same constant every time and is handed back
  // the same object, which is what "prepared once and reused" means here.
  private readonly statements = new Map<string, StatementSync>();

  constructor(options: DatabaseOptions) {
    this.dbPath = options.dbPath;
    this.logger = options.logger;
  }

  // Opens, applies the pragmas and runs whatever migrations this database has
  // not run yet. Nothing at all on a connection that is already open, because
  // that is the ordinary case: the factory opens one so the stores it returns are
  // usable, and the engine calls this again at every start().
  //
  // Throws when the file cannot be opened or a migration fails, and the engine
  // unwinds through its own shutdown path: stores that could not be migrated are
  // stores nothing may be written to, and carrying on would read rows in a shape
  // this code does not have.
  open(): void {
    if (this.handle !== undefined) {
      return;
    }

    // SQLite creates the database file and refuses to create the directory it
    // sits in, so a first boot against data/mudloom.db on a fresh clone would
    // fail on a directory the repository deliberately does not track. Made here
    // rather than asked of the caller, because opening a database at a path is
    // this class's whole job; recursive, so an existing directory costs nothing.
    if (this.dbPath !== IN_MEMORY) {
      mkdirSync(dirname(this.dbPath), { recursive: true });
    }

    const handle = new DatabaseSync(this.dbPath);

    let applied: number;
    try {
      // Both before any migration and both outside a transaction, which is where
      // SQLite requires them. WAL lets a reader and the writer work at once and
      // survives a crash without the reader's copy of the file; on ':memory:' it
      // is quietly ignored, since a database with no file has no journal to keep.
      handle.exec('PRAGMA journal_mode = WAL');
      // Off by default in SQLite, every time, per connection. Set here so that the
      // day the schema declares a reference, the reference is enforced rather than
      // decorative.
      handle.exec('PRAGMA foreign_keys = ON');

      applied = this.migrate(handle);
    } catch (error) {
      // The field below is still unassigned, which is right for state — the
      // next open() starts over — but unassigned does not release the
      // connection: leaked, it keeps the file's WAL locks, and the retry that
      // "starts over" would stack a second connection against a file the first
      // never let go of.
      try {
        handle.close();
      } catch {
        // Nothing: a close that fails on a connection this broken has nothing
        // to add, and an error thrown here would replace the one below, which
        // is the one that says what actually failed.
      }
      throw error;
    }

    // Assigned last, so a database that threw halfway through its migrations
    // leaves this closed rather than half-open: the next open() then starts from
    // the beginning instead of trusting a handle nothing finished with.
    this.handle = handle;

    this.logger.debug('Database opened', { path: this.dbPath, schema: MIGRATIONS.length });

    // Only when something actually ran. A boot that migrates is a boot whose
    // shape changed, which is worth an info line; a boot that finds the schema
    // current has nothing to report at that level.
    if (applied > 0) {
      this.logger.info('Applied database migrations', {
        path: this.dbPath,
        applied,
        schema: MIGRATIONS.length,
      });
    }
  }

  // Releases the connection. Nothing on one already closed, so a shutdown that
  // runs twice and one that runs on a database that never opened take the same
  // path.
  close(): void {
    if (this.handle === undefined) {
      return;
    }

    // Before the handle goes, so nothing can hand a store a statement whose
    // connection has already been released.
    this.statements.clear();

    this.handle.close();
    this.handle = undefined;

    this.logger.debug('Database closed', { path: this.dbPath });
  }

  // The statement for this SQL, prepared the first time it is asked for and
  // handed back on every call after that. Statements are cached rather than held
  // as fields on the stores for one reason: a store built once outlives several
  // connections — the engine closes its stores when it stops and opens them
  // again when it starts — so a field assigned at construction would be stale
  // from the first restart, and one assigned lazily would need each store to
  // notice the reopen for itself.
  //
  // Throws on a closed database rather than opening one, because an implicit
  // open here would be this class deciding that a write arriving after shutdown
  // is worth reviving a connection for. The engine's own queue is what refuses
  // those, and it reports the operation and its arguments when it does.
  prepare(sql: string): StatementSync {
    const handle = this.handle;
    if (handle === undefined) {
      throw new Error(`The database at ${this.dbPath} is closed, so nothing can be prepared on it.`);
    }

    const cached = this.statements.get(sql);
    if (cached !== undefined) {
      return cached;
    }

    const statement = handle.prepare(sql);
    this.statements.set(sql, statement);
    return statement;
  }

  // Runs the entries this database has not run, inside one transaction, and
  // answers how many that was. All or nothing on purpose: a schema half applied
  // and then counted is a database whose `user_version` describes tables it does
  // not have.
  private migrate(handle: DatabaseSync): number {
    const applied = readSchemaVersion(handle);

    // A database written by a later version of this code, whose extra statements
    // this build has no idea about. Refused rather than migrated: running
    // nothing and carrying on would mean reading rows in a shape this code does
    // not know, which is a data loss that looks like a working server.
    if (applied > MIGRATIONS.length) {
      throw new Error(
        `The database at ${this.dbPath} is at schema version ${applied}, ` +
          `and this build knows ${MIGRATIONS.length}. It was written by a newer version.`,
      );
    }

    const pending = MIGRATIONS.slice(applied);
    if (pending.length === 0) {
      return 0;
    }

    handle.exec('BEGIN');
    try {
      for (const statement of pending) {
        // exec() rather than a prepared statement, because a migration is DDL
        // that may hold several statements and takes no values at all. Every
        // statement that carries a value is prepared with placeholders, and a
        // name a player typed is always a bound parameter.
        handle.exec(statement);
      }

      // The one place in this directory where a value is written into SQL text
      // instead of bound, and SQLite's own grammar is what decides it: PRAGMA
      // takes no parameter. What goes in is the length of an array declared in
      // source a few lines away — never anything that arrived from outside this
      // process — and it is inside the transaction, so a migration that fails
      // takes the count back down with it.
      handle.exec(`PRAGMA user_version = ${MIGRATIONS.length}`);
      handle.exec('COMMIT');
    } catch (error) {
      // The ROLLBACK can itself throw — SQLite rolls some failures back on its
      // own and then has no transaction left to undo — and a throw here would
      // replace the migration's error with a transaction complaint, sending
      // the creator hunting the wrong bug. Swallowed, so what propagates is
      // what the failed statement actually said.
      try {
        handle.exec('ROLLBACK');
      } catch {
        // Nothing: either the transaction is already gone and there is nothing
        // to undo, or the connection is broken and the rethrow below says so.
      }
      throw error;
    }

    return pending.length;
  }
}

// How many migrations this database has run. SQLite answers 0 for a file it has
// just created, which is exactly right: a new database has run none of them.
function readSchemaVersion(handle: DatabaseSync): number {
  const row = handle.prepare('PRAGMA user_version').get();
  const version = row?.['user_version'];

  // Checked rather than asserted, because a driver answers a row of values and
  // the type says so: a shape that is not a number is not a version, and
  // starting from zero would re-run migrations against tables that already
  // exist, which fails loudly instead of quietly.
  if (typeof version !== 'number') {
    throw new Error('SQLite did not answer PRAGMA user_version with a number.');
  }

  return version;
}
