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
// One entry so far, and it brought the first thing the engine has to remember:
// who a player is, and where they were standing. Item instances are not here,
// because nothing makes one yet — they arrive as a second entry, appended, when
// something does.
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
];
