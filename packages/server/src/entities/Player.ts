import type { IPlayerPublic, IStat } from '@mudloom/shared';

import type { IPlayerConnection } from '../net/transport.js';
import type { IStoredPlayer } from '../persistence/stores.js';
import type { Item } from './Item.js';

// A connected player, internal to the server like Room: the client only ever
// sees the IPlayerPublic that toPublic() builds.
export class Player {
  // The store's, read off the row the session was handed and never generated
  // here. That is what makes it survive a restart: the same person typing the
  // same name comes back with this id, so an id a client remembers from a
  // previous run still names them.
  readonly id: string;
  readonly username: string;
  // The one thing about a player that is not fixed for life, which is why it is
  // the one field of the three that is not readonly: a reconnection hands the
  // same player a different connection. Private, so the rebinding goes through
  // attach() instead of being a write anybody can make in passing.
  private currentConnection: IPlayerConnection;
  // Absent until the player is placed, because that moment is real: both '' and
  // a guessed room id would be lies about it. Not taken from the row either,
  // even though the row has one — a stored room id is where they were, and where
  // they are is settled by the session that puts them in a room object.
  currentRoomId: string | undefined;
  // What this player is carrying: the in-memory mirror of the rows whose
  // stored holder is this player, the same mirror a Room keeps for its floor.
  // Empty at construction for the reason currentRoomId is absent — the row
  // does not travel with its items, and the engine hands them over when it
  // seats the session, out of the keeping it holds them in while their owner
  // is offline. An object like this one lives exactly as long as its
  // connection does, so the engine takes them back at teardown too.
  private readonly items: Item[] = [];
  // What the world last published about this player. It lives on this object
  // because it lasts exactly as long as the session does: a reconnection keeps
  // the Player and so keeps the list, and a departure drops both. Nothing stores
  // it, so the next session starts empty until the world publishes again.
  private stats: IStat[] = [];

  // The whole row rather than an id and a name side by side: two strings in a
  // row is an order the compiler cannot check, and the row is what the session
  // is holding at this point anyway.
  constructor(stored: IStoredPlayer, connection: IPlayerConnection) {
    this.id = stored.id;
    this.username = stored.username;
    this.currentConnection = connection;
  }

  // A getter and not a method, so every call site keeps reading
  // `player.connection.send(...)`: whoever wants to talk to a player has no
  // reason to know that which connection they hold can change.
  get connection(): IPlayerConnection {
    return this.currentConnection;
  }

  // What a reconnection does: the player keeps their identity and gets a new
  // connection, and nothing else about them changes — same id, same username,
  // same room. The room is not told, because from its side nothing happened.
  attach(connection: IPlayerConnection): void {
    this.currentConnection = connection;
  }

  addItem(item: Item): void {
    this.items.push(item);
  }

  // By id and quiet on one this player does not hold, exactly as Room's own
  // pair works and for its reasons.
  removeItem(itemId: string): void {
    const index = this.items.findIndex((item) => item.id === itemId);
    if (index !== -1) {
      this.items.splice(index, 1);
    }
  }

  // A fresh array each call, so the player's own list never leaves the player.
  getItems(): readonly Item[] {
    return [...this.items];
  }

  // Replaces the list with a copy, so a caller keeping the array it passed in
  // holds nothing that reaches this one.
  setStats(stats: readonly IStat[]): void {
    this.stats = stats.map(copyStat);
  }

  // Fresh objects and not only a fresh array, unlike getItems: a stat is plain
  // data with public fields, so a shallow copy would still let whoever read it
  // rewrite the number the next reader is told.
  getStats(): IStat[] {
    return this.stats.map(copyStat);
  }

  // A fresh literal rather than a spread of `this`, the way Room.toState()
  // builds its own: the connection must not be reachable from what crosses the
  // wire, and which room a player is in is the room's to report. The inventory
  // and the stats stay behind too — IPlayerPublic is what everybody else in a
  // room sees, and both of those are answered to the player alone.
  toPublic(): IPlayerPublic {
    return {
      id: this.id,
      username: this.username,
    };
  }
}

// Field by field, with max assigned only when there is one: under
// exactOptionalPropertyTypes an absent max and one holding undefined are
// different things, and only the first is an IStat.
function copyStat(stat: IStat): IStat {
  const copy: IStat = { id: stat.id, label: stat.label, value: stat.value };
  if (stat.max !== undefined) {
    copy.max = stat.max;
  }
  return copy;
}
