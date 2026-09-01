import type { INewPlayer, IPlayerStore, IStoredPlayer } from '@mudloom/server';

// The engine's IPlayerStore over SQLite. Five methods, each of which will be one
// prepared statement — prepared once against the open connection and reused, with
// every value bound, so a name a player typed is a parameter and never part of
// the SQL.
//
// None of them can be that yet: there is no `players` table, because nothing has
// asked to store a player. The schema starts empty and grows an entry at a time
// (see migrations.ts), so the honest implementation of a store over no table is
// the one below — the two questions answer truthfully, and the three writes
// refuse. The connection is not held here for the same reason: with nothing to
// prepare, a reference to it would be a field nothing reads, and it arrives with
// the first statement that needs it.
export class PlayerStore implements IPlayerStore {
  // Nobody, which is the truth rather than a placeholder for it: with no table
  // there are no rows, so a load that reconciles nothing against the world it
  // just read is doing exactly the right amount of work.
  async listAll(): Promise<readonly IStoredPlayer[]> {
    return [];
  }

  // Nobody has claimed any name yet, so every name is free — which is what the
  // engine already assumes of a player it has never seen.
  async findByUsername(username: string): Promise<IStoredPlayer | undefined> {
    return undefined;
  }

  // The three writes below keep the full signature of the method they will be,
  // so the day the table lands the change is a body rather than a shape.
  async create(player: INewPlayer): Promise<IStoredPlayer> {
    return refuse('players.create');
  }

  async setRoom(playerId: string, roomId: string): Promise<void> {
    refuse('players.setRoom');
  }

  async touch(playerId: string): Promise<void> {
    refuse('players.touch');
  }
}

// A write with no table to write to. It throws rather than returning quietly,
// because quiet is the one answer that would be a lie: the caller would carry on
// believing the change is stored, and would find out at the next start, when
// storage wins. Nothing calls these yet — the engine has no reconciliation and no
// write path until there is a schema — so this is what the seam does until the
// first migration lands, not a gap left in a working store.
function refuse(operation: string): never {
  throw new Error(
    `${operation} has nowhere to write: the schema declares no table yet, ` +
      'and one arrives with the first migration.',
  );
}
