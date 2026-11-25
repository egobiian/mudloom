// Every schema change this store has ever made, in the order it was made.
// `PRAGMA user_version` records how many of these a given database has run, and
// Database.ts applies the tail on open, so this array is the single declaration
// of the schema: there is no .sql file to locate at runtime and nothing a deploy
// can leave behind.
//
// It is append-only. A change is a new entry at the end, never an edit to one
// that has already shipped: `user_version` counts entries rather than describing
// them, so an existing database is recorded as having run whatever this array
// held at the time. Edit an entry and it applies to new databases only, while
// every old one is counted as having run the new text it never saw — two schemas
// under one number, with nothing at all to show for it.
//
// A migration is written by hand and reviewed like the code it is. SQLite
// expresses many alterations as a table rebuild — create the new shape, copy the
// rows, drop the old table, rename the new one — and the copy is where a column
// loses its data in silence, because a column left out of a SELECT list is not
// an error anywhere.
//
// Four entries so far: the first brought who a player is and where they were
// standing, the second brought which concrete items exist and who holds each
// one — appended when the engine gained something that makes instances, exactly
// as the first entry's comment promised — the third brought the values a player
// holds under keys of their own, and the fourth the values an item instance
// carries with it.
export const MIGRATIONS: readonly string[] = [
  // Two columns for one name, which is the only part of this table that is not
  // obvious. The UNIQUE is on the folded name, so User1, user1 and USER1 are one
  // player rather than three strangers nobody can tell apart in a room; the
  // unfolded one is what goes on other players' screens and into the log, so the
  // capitals somebody typed survive the round trip.
  //
  // No password column, and its absence is the identity model rather than a
  // column left for later: a name belongs to whoever types it first, and
  // afterwards to whoever types it. A credential is what changes that, and it
  // arrives with the account row that would let one person own several
  // characters — a table this one would then point at.
  //
  // room_id names a file in game/ rather than a row here, so there is no foreign
  // key to declare: the rooms are authored and re-read at every boot, and what
  // keeps this honest is reconciliation at load rather than a constraint.
  //
  // Both timestamps are epoch milliseconds in an INTEGER, which SQLite stores as
  // a 64-bit signed value — room enough for a date nobody reading this will see.
  `CREATE TABLE players (
    id              TEXT    PRIMARY KEY,
    username        TEXT    NOT NULL,
    username_folded TEXT    NOT NULL UNIQUE,
    room_id         TEXT    NOT NULL,
    created_at      INTEGER NOT NULL,
    last_seen_at    INTEGER NOT NULL
  )`,

  // One row per concrete object in the world: the sword on this floor, not the
  // sword in general. The definitions stay in game/items/, so this table
  // records only what changes — which instances exist and who holds each one.
  //
  // proto_id references a file, not a table. Prototypes are authored and
  // re-read at every boot, exactly as players.room_id's rooms are, so the
  // database holds no copy of a name or a description that could drift from
  // the file that defines it; an instance whose file is gone is deleted by
  // reconciliation at load.
  //
  // holder_kind and holder_id are a deliberate pair without a foreign key: a
  // holder is a room, which exists only as a file in game/, or a player, which
  // is a row in players, and no foreign key can point at both. The CHECK is
  // what constrains the pair — it is the whole of what the database can
  // enforce about a reference half of whose targets live outside it.
  //
  // The index matches how this table is addressed: writes go by id, which the
  // primary key covers, and everything else asks what one holder holds.
  `CREATE TABLE item_instances (
    id          TEXT PRIMARY KEY,
    proto_id    TEXT NOT NULL,
    holder_kind TEXT NOT NULL CHECK (holder_kind IN ('room', 'player')),
    holder_id   TEXT NOT NULL
  );
  CREATE INDEX item_instances_by_holder ON item_instances (holder_kind, holder_id)`,

  // One row per value a player holds, addressed by whose it is and under which
  // key. That pair is the only way this table is ever reached, so WITHOUT ROWID
  // makes the primary key the table itself instead of an index kept beside a
  // rowid nothing would read.
  //
  // value is JSON in a TEXT column, and the database never looks inside it: the
  // shape of a value belongs to whoever stored it, and PlayerStore is what
  // serializes it on the way in and checks it on the way out.
  //
  // player_id names a row in players and deliberately declares no foreign key,
  // because a reference here is what would make rebuilding players dangerous.
  // Database.ts turns enforcement on and runs every migration inside a
  // transaction, where PRAGMA foreign_keys is a silent no-op, so a migration has
  // no way to suspend it. The DROP TABLE in a rebuild then deletes every player
  // implicitly: a plain reference makes the rebuild fail, and ON DELETE CASCADE
  // lets it succeed with every stored value gone.
  `CREATE TABLE player_values (
    player_id TEXT NOT NULL,
    key       TEXT NOT NULL,
    value     TEXT NOT NULL,
    PRIMARY KEY (player_id, key)
  ) WITHOUT ROWID`,

  // An instance's values as one JSON object in a column of its own row, rather
  // than a table of rows keyed like player_values. An instance is written by id
  // and only ever as a whole — the engine coalesces a burst of sets into one
  // write of the latest bag — and a delete then takes the values with the
  // instance in the same statement, with no second table to keep in step and no
  // reference for a rebuild to trip over.
  //
  // An ADD COLUMN and not a rebuild, so no row is copied and none can lose a
  // column on the way. The DEFAULT is what lets the column be NOT NULL at all —
  // SQLite refuses to add one without a default — and it gives every instance
  // already stored an empty object, which is exactly the values it carried
  // before this column existed. The database never looks inside the text, as
  // with player_values.value; ItemStore is what checks it on the way out.
  `ALTER TABLE item_instances ADD COLUMN data TEXT NOT NULL DEFAULT '{}'`,
];
