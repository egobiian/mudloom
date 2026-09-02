import type { IItemDef, IItemPublic } from '@mudloom/shared';

import type { IStoredItem } from '../persistence/stores.js';

// One concrete object in the world, as the engine holds it — the sword on this
// floor, never the sword in general. It is built from two halves that live in
// two places: the stored row says which instance this is, and the prototype in
// game/items/ says everything a player reads about it. Nothing here is written
// back anywhere; where the instance is at any moment is its holder's business —
// a Room's list or a Player's — the same way a room carries its occupants.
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

  // Both halves by name, so pairing them is a visible decision at every call
  // site — and a checked one, because nothing in the two types stops a caller
  // handing over a row beside the wrong file's definition. An instance wearing
  // another prototype's name would be wrong on every screen that lists it and
  // wrong again at the next boot, when the row pairs with the right one; a
  // throw here is a bug in the engine's own load, never in a world.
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
    this.portable = proto.portable ?? true;
  }

  // Built as a fresh literal rather than spread from `this`, the way every
  // entity here builds its own projection. portable stays behind: it is what
  // takeItem refuses, and the refusal already crosses the wire as its own
  // answer — not-portable — so the client never needs the flag to render one.
  toPublic(): IItemPublic {
    const item: IItemPublic = {
      id: this.id,
      name: this.name,
      // What lets a client group interchangeable copies under the definition
      // they came from, which is the whole of what IItemPublic adds.
      protoId: this.protoId,
    };

    // This literal is the last place absence can still be decided: a key set to
    // undefined outlives every reader that does not go through JSON.
    if (this.description !== undefined) {
      item.description = this.description;
    }
    if (this.image !== undefined) {
      item.image = this.image;
    }

    return item;
  }
}
