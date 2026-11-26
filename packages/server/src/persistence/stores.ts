import type { ItemPlace, JsonObject, JsonValue } from '@mudloom/shared';

// What the engine needs from persistence, and the whole of it. The engine
// declares this and is handed an implementation, exactly as it declares its
// transports in net/transport.ts and is handed one: whoever constructs the
// engine chooses where the state lives, and the engine never learns what was
// chosen.
//
// Nothing here names a database, a table or a column type, and that is the line
// this file draws. It is what somebody bringing another engine implements — the
// game this is being built for will run on Postgres — so a name borrowed from
// the implementation that ships beside game/ today would be a decision they
// inherit instead of make.
//
// Server-owned, for the reason the logger is: a stored row never crosses the
// socket. The client is sent *Public and *State shapes, and what those are
// assembled from is nobody's business on the far side of the wire.
//
// Every method below is async, and that is the seam rather than a courtesy. The
// implementation beside game/ waits for nothing — its driver is synchronous, so
// the promise is already resolved when it is handed back — and making one method
// synchronous because today's driver happens to be would shut the door on the
// one with a network in the middle. Thirteen asynchronous methods is what the
// swap costs, and it is what lets IEngineAPI stay synchronous through a change
// of database engine.

// A player as stored: who they are, and where they were when the server last
// heard from them. Nothing about a run appears here — a connection and the room
// object they stand in belong to the session, not to the record.
export interface IStoredPlayer {
  // Minted by the store rather than accepted from the caller, which is what
  // makes it the record's own identity: whether it is a uuid, a sequence or
  // something else is the implementation's business, and the engine learns it
  // from the row create() hands back.
  id: string;
  // As the player typed it, because it is what everybody else reads.
  username: string;
  // The room this player was last standing in. A room id and never a room: the
  // rooms are authored in game/ and read from there at every boot, so a stored
  // copy of one could only drift from the file that defines it.
  roomId: string;
  // Epoch milliseconds, and what touch() writes. Here so that the record touch()
  // keeps can be read back at all; the engine needs none of it to run the world.
  lastSeenAt: number;
}

// What create() is given, which is a player who has no id yet — that being the
// one thing create() is for. An object rather than two arguments: two strings in
// a row is an order the compiler cannot check.
export interface INewPlayer {
  username: string;
  roomId: string;
}

// One value a player holds under one key. Apart from IStoredPlayer because a
// player has any number of these and the record has a fixed shape, and because
// writing one value should not mean rewriting who the player is.
export interface IStoredPlayerValue {
  playerId: string;
  // Unique per player rather than across players: two players holding the same
  // key hold two separate values.
  key: string;
  value: JsonValue;
}

// Where an item instance is, as stored: the contract's ItemPlace under the name
// this file has always used for it. An alias and not a second declaration,
// because createItem and destroyItem take a place from world code and the engine
// hands that same value to insert() and setHolder() — two shapes that merely
// agreed today would be free to drift apart, and a row could then record a place
// the world had never been able to name. Shared rather than server-owned on the
// strength of that one use: the client never sees a stored row, but world code
// does have to spell where an item goes.
export type ItemHolder = ItemPlace;

// One particular object in the world, as stored.
export interface IStoredItem {
  // Unlike a player's, not always the store's to mint. An instance seeded at
  // load gets its id from create(), the way a player does; one made while the
  // world runs arrives through insert() with an id the engine already chose.
  // Either way it is an opaque string the engine only compares, so who minted it
  // changes nothing about how it is read.
  id: string;
  // The definition in game/ this instance was made from. The name of something
  // authored, not of another row: prototypes are never stored, so nothing here
  // holds a copy of a name or a description that the world could move out from
  // under.
  prototypeId: string;
  holder: ItemHolder;
  // Every value the world keeps on this instance, as one object under the
  // world's own keys. Whole and on the row, unlike a player's values, because
  // an instance's values only ever travel with it: they are read with the row at
  // load, written as a whole by setData(), and gone with the row on delete(). An
  // instance nobody has set anything on carries an empty object, never a missing
  // field, so a reader has one shape to handle.
  data: JsonObject;
}

// data is required here too, although a new instance always starts without
// values: an explicit {} is what the row records, and a field the caller could
// leave out is one an implementation would have to invent a default for.
export interface INewItem {
  prototypeId: string;
  holder: ItemHolder;
  data: JsonObject;
}

export interface IPlayerStore {
  // Every stored player, for loadWorld(): the room each one names is checked
  // against the world that was just read, and a player whose room the world no
  // longer has is put back at the start. readonly, because it is the store's
  // answer and not a collection the caller may edit in place.
  listAll(): Promise<readonly IStoredPlayer[]>;

  // The player behind a name, or undefined when nobody has claimed it — one way
  // to be absent, so a nullable rather than a union. Matched without regard to
  // case, because two names differing only in case are one name to this engine:
  // `Ada` and `ada` are the same person resuming, never two players in a room
  // together whom nobody can tell apart.
  findByUsername(username: string): Promise<IStoredPlayer | undefined>;

  // Claims a name for somebody who has never played here, and answers the row
  // that now exists — id included, since the caller has no other way to learn
  // it.
  create(player: INewPlayer): Promise<IStoredPlayer>;

  // Where the player is now. Nothing is answered: the engine has already moved
  // them in memory and is writing that through, so there is no outcome left for
  // it to react to.
  setRoom(playerId: string, roomId: string): Promise<void>;

  // Records that this player was seen just now. Separate from setRoom because
  // the two answer different questions — where somebody is, and whether they
  // have been here lately — and somebody who joins, stands still and leaves
  // makes the second true without ever changing the first.
  touch(playerId: string): Promise<void>;

  // Every value of every player in one answer, because asking player by player
  // would cost a round trip each on a store with a network in the middle.
  // readonly for the reason listAll's answer is.
  listValues(): Promise<readonly IStoredPlayerValue[]>;

  // Makes this the value under this key, whether or not the key held one: a
  // write states what is true now, so the caller never has to learn what was
  // there first. Nothing is answered, for the reason setRoom answers nothing.
  setValue(playerId: string, key: string, value: JsonValue): Promise<void>;

  // Removes the player and every value stored for them, so their name finds
  // nobody afterwards and the next join under it creates a new player. The
  // items they carried are not this method's: the engine deletes those itself,
  // one by one, as it does any item it destroys. An id that matches nobody
  // removes nothing, for the reason setRoom answers nothing.
  delete(playerId: string): Promise<void>;
}

export interface IItemStore {
  // Every instance, for loadWorld(): what the world still has a prototype and a
  // holder for becomes in-memory state, and what it does not is deleted.
  listAll(): Promise<readonly IStoredItem[]>;

  // Stores an instance that has no id yet, and answers the row with the id the
  // store minted — the counterpart of IPlayerStore.create, and what seeding at
  // load uses, which is async already and can wait for the answer.
  create(item: INewItem): Promise<IStoredItem>;

  // Stores an instance whose id the caller has already minted, and answers
  // nothing. Here beside create() because IEngineAPI is synchronous: a
  // createItem called from a command has to hand the new item back on the spot,
  // and cannot wait for a store to tell it what the item is called. So the
  // engine mints the id with randomUUID, puts the item in the world, and this
  // only records the row — a write-through like setHolder, with no outcome left
  // for the engine to react to.
  insert(item: IStoredItem): Promise<void>;

  // Who holds it now — the one write that a take and a drop both are.
  setHolder(itemId: string, holder: ItemHolder): Promise<void>;

  // Removes one instance for good. It is the write behind destroyItem, and also
  // reconciliation's answer to an instance whose prototype or whose room the
  // world no longer has: the object has nowhere left to be, and a row nothing
  // can point at is worse than none. Its values go with it, being part of it.
  delete(itemId: string): Promise<void>;

  // Makes this the whole of the instance's values, replacing whatever was there:
  // the engine holds the complete bag in memory and writes it as one, so there
  // is no merge for an implementation to get wrong. Nothing is answered, for the
  // reason setHolder answers nothing, and an id that matches nothing updates
  // nothing — an instance destroyed after this write was queued has no row left
  // for it to land on, and none should be made.
  setData(itemId: string, data: JsonObject): Promise<void>;
}

// The pair, as GameEngineConfig takes them, with the two calls that bracket a
// run. Named together because they are opened and closed together: two handles
// to one database is a decision an implementation may make, never one the engine
// makes for it.
export interface IStores {
  readonly players: IPlayerStore;
  readonly items: IItemStore;

  // Makes the stores usable, and does nothing when they already are — which is
  // the ordinary case, since loadWorld() reads them before anything is started
  // and an implementation therefore hands them over ready. What this call is
  // really for is the second run: stop() closes the stores, so open() is what
  // makes a stopped engine startable rather than merely restartable-looking.
  //
  // Rejects when they cannot be made usable, the way a transport's start()
  // rejects on a port it cannot bind: a caller holding a resolved promise is
  // entitled to write.
  open(): Promise<void>;

  // Releases whatever open() took. Safe on stores that were never opened by this
  // engine and safe called twice, so a startup that failed halfway unwinds
  // through the same path a running engine does.
  close(): Promise<void>;
}
