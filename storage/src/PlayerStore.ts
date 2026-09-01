import { randomUUID } from 'node:crypto';
import type { SQLOutputValue } from 'node:sqlite';

import type { INewPlayer, IPlayerStore, IStoredPlayer } from '@mudloom/server';

import type { Database } from './Database.ts';

// The engine's IPlayerStore over SQLite. Five methods, each one prepared
// statement with every value bound: a name a player typed reaches the database
// as a parameter and never as part of the SQL, which is the whole of what stands
// between this file and an injection.
//
// The statements are constants below and are fetched through Database.prepare(),
// which prepares each once per connection and hands the same object back
// afterwards. Held there rather than in fields here because a store outlives
// several connections — the engine closes its stores when it stops and opens
// them again when it starts — and a field assigned at construction would be
// pointing at a connection that has since been released.
//
// Four columns are read and six are written. created_at is written once and
// never read back, because nothing in the engine asks how long somebody has been
// playing; it is here because the answer is unrecoverable if it is not recorded
// at the one moment it is known.
const LIST_ALL = 'SELECT id, username, room_id, last_seen_at FROM players';

const FIND_BY_USERNAME =
  'SELECT id, username, room_id, last_seen_at FROM players WHERE username_folded = ?';

const INSERT =
  'INSERT INTO players (id, username, username_folded, room_id, created_at, last_seen_at) ' +
  'VALUES (?, ?, ?, ?, ?, ?)';

const SET_ROOM = 'UPDATE players SET room_id = ? WHERE id = ?';

const TOUCH = 'UPDATE players SET last_seen_at = ? WHERE id = ?';

export class PlayerStore implements IPlayerStore {
  private readonly database: Database;

  constructor(database: Database) {
    this.database = database;
  }

  async listAll(): Promise<readonly IStoredPlayer[]> {
    const rows = this.database.prepare(LIST_ALL).all();
    return rows.map(toStoredPlayer);
  }

  // Matched on the folded name, which is what the UNIQUE index is on, so Ada and
  // ada find the same row. Folded here with toLowerCase() because that is what
  // wrote the column — SQLite's own LOWER() is ASCII-only, so asking the database
  // to fold would give two different answers for the same name depending on which
  // side did it.
  async findByUsername(username: string): Promise<IStoredPlayer | undefined> {
    const row = this.database.prepare(FIND_BY_USERNAME).get(fold(username));
    return row === undefined ? undefined : toStoredPlayer(row);
  }

  // The id is minted here rather than accepted, which is what makes it the
  // record's own: the caller has no id to offer, and learns this one from the row
  // handed back.
  //
  // A name already claimed makes SQLite reject this on the UNIQUE index, and the
  // rejection is left to travel. Nothing is repaired here — the caller asked to
  // create a player who does not exist, and the truth is that they do — and the
  // session that asked is where a failed join is contained.
  async create(player: INewPlayer): Promise<IStoredPlayer> {
    const stored: IStoredPlayer = {
      id: randomUUID(),
      username: player.username,
      roomId: player.roomId,
      lastSeenAt: Date.now(),
    };

    this.database
      .prepare(INSERT)
      .run(
        stored.id,
        stored.username,
        fold(stored.username),
        stored.roomId,
        stored.lastSeenAt,
        stored.lastSeenAt,
      );

    return stored;
  }

  // No answer, and no check that a row was actually updated: the engine has
  // already moved the player in memory, and a row that is not there is a row this
  // call cannot conjure. An id that matches nothing updates nothing, which is the
  // same silence SQLite gives it.
  async setRoom(playerId: string, roomId: string): Promise<void> {
    this.database.prepare(SET_ROOM).run(roomId, playerId);
  }

  async touch(playerId: string): Promise<void> {
    this.database.prepare(TOUCH).run(Date.now(), playerId);
  }
}

// One name, folded the one way. A function rather than a call at each site so
// that the fold the UNIQUE index was built on and the fold a lookup uses can
// never drift apart.
function fold(username: string): string {
  return username.toLowerCase();
}

// A row as the driver answers it, turned into the shape the engine declared.
// Checked rather than cast: what comes back is Record<string, SQLOutputValue>,
// which is five types wide per column, and a value of the wrong one would
// otherwise travel as far as the room lookup that fails on it — a long way from
// the schema that is actually wrong.
function toStoredPlayer(row: Record<string, SQLOutputValue>): IStoredPlayer {
  return {
    id: requireText(row, 'id'),
    username: requireText(row, 'username'),
    roomId: requireText(row, 'room_id'),
    lastSeenAt: requireNumber(row, 'last_seen_at'),
  };
}

function requireText(row: Record<string, SQLOutputValue>, column: string): string {
  const value = row[column];
  if (typeof value !== 'string') {
    throw new Error(`The players table answered ${column} with ${describe(value)}, not text.`);
  }
  return value;
}

// bigint as well as number, because whether an INTEGER column comes back as one
// or the other is a setting on the connection rather than a fact about the
// column. Both are epoch milliseconds here, which is far inside what a double
// counts exactly, so the widening loses nothing.
function requireNumber(row: Record<string, SQLOutputValue>, column: string): number {
  const value = row[column];
  if (typeof value === 'number') {
    return value;
  }
  if (typeof value === 'bigint') {
    return Number(value);
  }
  throw new Error(`The players table answered ${column} with ${describe(value)}, not a number.`);
}

function describe(value: SQLOutputValue | undefined): string {
  return value === null ? 'null' : typeof value;
}
