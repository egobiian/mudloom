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
// The list is empty, and that is the schema: nothing is stored yet, so there is
// nothing to store it in. The first entry arrives with the first thing the
// engine has to remember, and brings its table with it.
export const MIGRATIONS: readonly string[] = [];
