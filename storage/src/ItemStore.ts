import type { IItemStore, INewItem, IStoredItem, ItemHolder } from '@mudloom/server';

// The engine's IItemStore over SQLite, on exactly the terms PlayerStore.ts sets
// out: four methods that will each be one prepared statement with every value
// bound, and none of them can be yet, because the schema declares no table for
// an item instance to live in.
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

// The same refusal PlayerStore.ts makes, for the same reason: a write that
// returned quietly would leave the caller believing something is stored, and
// nothing calls these until there is a schema for them to write into.
function refuse(operation: string): never {
  throw new Error(
    `${operation} has nowhere to write: the schema declares no table yet, ` +
      'and one arrives with the first migration.',
  );
}
