import type { IItemDef, IItemPublic, JsonObject, JsonValue } from '@mudloom/shared';

import type { IStoredItem } from '../persistence/stores.js';

// One concrete object in the world, as the engine holds it — the sword on this
// floor, never the sword in general. It is built from two halves that live in
// two places: the stored row says which instance this is and what the world has
// kept on it, and the prototype in game/items/ says everything a player reads
// about it. Where the instance is at any moment is its holder's business — a
// Room's list or a Player's — the same way a room carries its occupants. Its
// values are its own, so they move whenever the object itself does, and the
// engine is what writes them back.
//
// Internal to the server, like Room and Player: the client only ever sees the
// IItemPublic that toPublic() builds.
export class Item {
  readonly id: string;
  readonly protoId: string;
  readonly name: string;
  readonly description?: string;
  readonly image?: string;
  // Always answerable, unlike the optional flag on the definition, exactly as
  // Room resolves `start`: takeItem asks every item the same question, and
  // unset means yes — an item is a thing on a floor, and picking it up is the
  // ordinary case a creator opts out of.
  readonly portable: boolean;
  // The command word the definition proposes to whoever holds this — equip,
  // use. The engine gives it no meaning and runs nothing from it: it was
  // checked as one word at load, and it is carried only so toPublic() can pass
  // it on for a client to draw a button with. The command it names decides.
  readonly verb?: string;
  // The world's own state for this instance, under the world's own keys — the
  // charges left in it, the moment it crumbles. Never in toPublic(), for the
  // reason a character's values never are: what a world keeps on something is
  // often exactly what a player must not read. Every value is frozen before it
  // arrives, which is what lets getValue hand it out without a copy.
  private readonly values: Map<string, JsonValue>;

  // Both halves by name, so pairing them is a visible decision at every call
  // site — and a checked one, because nothing in the two types stops a caller
  // handing over a row beside the wrong file's definition. An instance wearing
  // another prototype's name would be wrong on every screen that lists it and
  // wrong again at the next boot, when the row pairs with the right one; a
  // throw here is a bug in the engine's own load, never in a world.
  //
  // stored.data is taken as it comes, each value already checked and frozen:
  // what a world may hold is decided by the engine, which logs what it refuses,
  // and an entity has no logger to say so with.
  constructor(stored: IStoredItem, proto: IItemDef) {
    if (stored.prototypeId !== proto.id) {
      throw new Error(
        `Item instance ${stored.id} was made from prototype '${stored.prototypeId}' and ` +
          `cannot be built against '${proto.id}'.`,
      );
    }

    this.id = stored.id;
    this.protoId = stored.prototypeId;
    this.name = proto.name;
    // exactOptionalPropertyTypes: `description?: string` does not accept an
    // undefined, so each optional string is assigned only when it has a value.
    if (proto.description !== undefined) {
      this.description = proto.description;
    }
    if (proto.image !== undefined) {
      this.image = proto.image;
    }
    if (proto.verb !== undefined) {
      this.verb = proto.verb;
    }
    this.portable = proto.portable ?? true;
    this.values = new Map(Object.entries(stored.data));
  }

  getValue(key: string): JsonValue | undefined {
    return this.values.get(key);
  }

  // Takes a value already validated and frozen, as a character's setValue does:
  // the check belongs to the one boundary world-authored code calls through.
  setValue(key: string, value: JsonValue): void {
    this.values.set(key, value);
  }

  // The whole bag as the store writes it, which is always the whole of it —
  // setData replaces rather than merges. A fresh object each call, so what one
  // write hands a store stays the bag as it stood when that write read it, even
  // if a set lands while a store with a network in the middle is still sending
  // it. fromEntries defines each property rather than assigning it, which keeps
  // a key named __proto__ an ordinary one.
  valuesAsObject(): JsonObject {
    return Object.fromEntries(this.values);
  }

  // Built as a fresh literal rather than spread from `this`, the way every
  // entity here builds its own projection. portable crosses only as false, and
  // only as a hint for drawing — a client hiding a take button on something
  // fixed in place. The rule stays here: takeItem still asks the entity, and a
  // refusal still crosses the wire as its own answer, not-portable. The
  // ordinary case sends no key at all, since absent already means portable.
  // verb crosses as declared, and only when declared, on the same terms: a hint
  // for a button, while the command it names still decides what happens.
  toPublic(): IItemPublic {
    const item: IItemPublic = {
      id: this.id,
      name: this.name,
      // What lets a client group interchangeable copies under the definition
      // they came from.
      protoId: this.protoId,
      // exactOptionalPropertyTypes: spread in rather than assigned, so a
      // portable item carries no key instead of one set to undefined.
      ...(this.portable ? {} : { portable: false }),
    };

    // This literal is the last place absence can still be decided: a key set to
    // undefined outlives every reader that does not go through JSON.
    if (this.description !== undefined) {
      item.description = this.description;
    }
    if (this.image !== undefined) {
      item.image = this.image;
    }
    if (this.verb !== undefined) {
      item.verb = this.verb;
    }

    return item;
  }
}
