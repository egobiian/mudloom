import { randomUUID } from 'node:crypto';
import type { SQLOutputValue } from 'node:sqlite';

import type { IItemStore, INewItem, IStoredItem, ItemHolder } from '@mudloom/server';
import type { JsonObject, JsonValue } from '@mudloom/shared';

import type { Database } from './Database.ts';

// The engine's IItemStore over SQLite, on the terms PlayerStore.ts already
// meets: six methods, each one prepared statement with every value bound. No
// name a player typed ever reaches this table — an item's name lives in its
// prototype file — but the rule is kept whole anyway, because a rule with a
// "does not apply here" is a rule the next column change quietly repeals.
//
// The statements are constants below and are fetched through Database.prepare(),
// which prepares each once per connection and hands the same object back
// afterwards; they are not fields here because a store outlives several
// connections, exactly as PlayerStore's comment lays out.
//
// data is the instance's values as JSON text, serialized here on the way in and
// parsed here on the way out, as PlayerStore does with player_values.value.
const LIST_ALL = 'SELECT id, proto_id, holder_kind, holder_id, data FROM item_instances';

const INSERT =
  'INSERT INTO item_instances (id, proto_id, holder_kind, holder_id, data) ' +
  'VALUES (?, ?, ?, ?, ?)';

const SET_HOLDER = 'UPDATE item_instances SET holder_kind = ?, holder_id = ? WHERE id = ?';

const DELETE = 'DELETE FROM item_instances WHERE id = ?';

const SET_DATA = 'UPDATE item_instances SET data = ? WHERE id = ?';

export class ItemStore implements IItemStore {
  private readonly database: Database;

  constructor(database: Database) {
    this.database = database;
  }

  async listAll(): Promise<readonly IStoredItem[]> {
    const rows = this.database.prepare(LIST_ALL).all();
    return rows.map(toStoredItem);
  }

  // The id is minted here, as PlayerStore.create mints its own: this caller has
  // no id to offer, and learns this one from the row handed back. A caller that
  // does hold one already uses insert() instead, and both end in the same
  // statement.
  async create(item: INewItem): Promise<IStoredItem> {
    const stored: IStoredItem = {
      id: randomUUID(),
      prototypeId: item.prototypeId,
      holder: item.holder,
      data: item.data,
    };

    await this.insert(stored);
    return stored;
  }

  // The id is accepted rather than minted: the engine chose it, because the
  // synchronous createItem it serves could not wait for this store to choose
  // one. Nothing is answered, for the reason setHolder answers nothing.
  async insert(item: IStoredItem): Promise<void> {
    this.database
      .prepare(INSERT)
      .run(
        item.id,
        item.prototypeId,
        item.holder.kind,
        item.holder.id,
        JSON.stringify(item.data),
      );
  }

  // No answer, and no check that a row was actually updated, for the reason
  // setRoom gives on the player side: the engine has already moved the item in
  // memory and is writing that through, so an id that matches nothing updates
  // nothing, which is the same silence SQLite gives it.
  async setHolder(itemId: string, holder: ItemHolder): Promise<void> {
    this.database.prepare(SET_HOLDER).run(holder.kind, holder.id, itemId);
  }

  async delete(itemId: string): Promise<void> {
    this.database.prepare(DELETE).run(itemId);
  }

  // An UPDATE and never an upsert, unlike PlayerStore.setValue: the values live
  // on the instance's own row, so an id that matches nothing — an instance
  // deleted before this write's turn came — updates nothing, and no row is made
  // for an instance that no longer exists.
  async setData(itemId: string, data: JsonObject): Promise<void> {
    this.database.prepare(SET_DATA).run(JSON.stringify(data), itemId);
  }
}

// A row as the driver answers it, turned into the shape the engine declared —
// checked rather than cast, for the reason PlayerStore.toStoredPlayer checks:
// a value of the wrong type would otherwise travel as far as the room or
// prototype lookup that fails on it, a long way from the schema that is wrong.
function toStoredItem(row: Record<string, SQLOutputValue>): IStoredItem {
  const kind = requireText(row, 'holder_kind');

  // The CHECK on the table already refuses anything else, so this branch is
  // about a schema this code does not know rather than a row it should repair:
  // a kind the union does not name cannot become an ItemHolder, and inventing
  // one would put the instance in a place nothing can reach.
  if (kind !== 'room' && kind !== 'player') {
    throw new Error(
      `The item_instances table answered holder_kind with '${kind}', which is neither ` +
        "'room' nor 'player'.",
    );
  }

  const id = requireText(row, 'id');

  return {
    id,
    prototypeId: requireText(row, 'proto_id'),
    holder: { kind, id: requireText(row, 'holder_id') },
    data: parseData(id, requireText(row, 'data')),
  };
}

// Checked on PlayerStore.toStoredPlayerValue's terms, with one more way to be
// wrong: JSON that parses but is not an object, which no JsonObject can be. The
// error names the instance because the parser's own message cannot, and the id
// is what somebody needs to find the row; what the parser said travels as the
// cause. Each value inside is the engine's to check when it loads them, as it
// checks each player value — this only promises the shape the row declares.
function parseData(itemId: string, text: string): JsonObject {
  let data: JsonValue;
  try {
    data = JSON.parse(text);
  } catch (cause) {
    throw new Error(`The item_instances table holds unparseable JSON data for item ${itemId}.`, {
      cause,
    });
  }

  if (typeof data !== 'object' || data === null || isJsonArray(data)) {
    throw new Error(
      `The item_instances table holds data for item ${itemId} that is not a JSON object.`,
    );
  }

  return data;
}

// Array.isArray, under a signature that can narrow a JsonValue. Its own
// predicate is `any[]`, which a readonly array is not assignable to, so on the
// false branch the compiler would still count readonly JsonValue[] among what
// data might be and refuse it as a JsonObject.
function isJsonArray(value: JsonValue): value is readonly JsonValue[] {
  return Array.isArray(value);
}

function requireText(row: Record<string, SQLOutputValue>, column: string): string {
  const value = row[column];
  if (typeof value !== 'string') {
    throw new Error(
      `The item_instances table answered ${column} with ${describe(value)}, not text.`,
    );
  }
  return value;
}

function describe(value: SQLOutputValue | undefined): string {
  return value === null ? 'null' : typeof value;
}
