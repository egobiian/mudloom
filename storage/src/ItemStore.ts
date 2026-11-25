import { randomUUID } from 'node:crypto';
import type { SQLOutputValue } from 'node:sqlite';

import type { IItemStore, INewItem, IStoredItem, ItemHolder } from '@mudloom/server';

import type { Database } from './Database.ts';

// The engine's IItemStore over SQLite, on the terms PlayerStore.ts already
// meets: five methods, each one prepared statement with every value bound. No
// name a player typed ever reaches this table — an item's name lives in its
// prototype file — but the rule is kept whole anyway, because a rule with a
// "does not apply here" is a rule the next column change quietly repeals.
//
// The statements are constants below and are fetched through Database.prepare(),
// which prepares each once per connection and hands the same object back
// afterwards; they are not fields here because a store outlives several
// connections, exactly as PlayerStore's comment lays out.
const LIST_ALL = 'SELECT id, proto_id, holder_kind, holder_id FROM item_instances';

const INSERT =
  'INSERT INTO item_instances (id, proto_id, holder_kind, holder_id) VALUES (?, ?, ?, ?)';

const SET_HOLDER = 'UPDATE item_instances SET holder_kind = ?, holder_id = ? WHERE id = ?';

const DELETE = 'DELETE FROM item_instances WHERE id = ?';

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
      .run(item.id, item.prototypeId, item.holder.kind, item.holder.id);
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

  return {
    id: requireText(row, 'id'),
    prototypeId: requireText(row, 'proto_id'),
    holder: { kind, id: requireText(row, 'holder_id') },
  };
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
