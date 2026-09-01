import type { IItemStore, INewItem, IStoredItem, ItemHolder } from '@mudloom/server';

// The engine's IItemStore over SQLite, on the terms PlayerStore.ts already
// meets: four methods that will each be one prepared statement with every value
// bound, and none of them can be yet, because the schema declares no table for
// an item instance to live in. The migration that brings one is what turns the
// bodies below into the four statements, and the connection arrives with them.
//
// The pair kept for each instance is a prototype id and a holder, and neither
// will be a foreign key when the table arrives: a prototype is a file in game/,
// and a holder is either a room, which is also a file, or a player, which is a
// row. Half of every reference lives outside the database, so what keeps them
// honest is reconciliation at load rather than a constraint.
export class ItemStore implements IItemStore {
  // Nothing has been made yet, and with no table nothing can have been: a load
  // that finds no instances is a load with nothing to reconcile and nothing to
  // put in anybody's hands.
  async listAll(): Promise<readonly IStoredItem[]> {
    return [];
  }

  // The three writes below keep the full signature of the method they will be,
  // so the day the table lands the change is a body rather than a shape.
  async create(item: INewItem): Promise<IStoredItem> {
    return refuse('items.create');
  }

  async setHolder(itemId: string, holder: ItemHolder): Promise<void> {
    refuse('items.setHolder');
  }

  async delete(itemId: string): Promise<void> {
    refuse('items.delete');
  }
}

// A write with no table to write to. It throws rather than returning quietly,
// because quiet is the one answer that would be a lie: the caller would carry on
// believing the change is stored, and would find out at the next start, when
// storage wins. Nothing calls these — the engine makes no items yet — so this is
// what the seam does until the migration that gives them a table, not a gap left
// in a working store.
function refuse(operation: string): never {
  throw new Error(
    `${operation} has nowhere to write: the schema declares no table yet, ` +
      'and one arrives with the first migration.',
  );
}
