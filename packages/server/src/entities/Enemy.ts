import type { IEnemyDef, IEnemyPublic } from '@mudloom/shared';

import { NPC } from './NPC.js';

// An enemy is a character first. IEnemyDef extends INPCDef in the contract, so
// a creature has a name, a room, dialogue and an onInteract before anything
// about it differs, and one that talks before it fights costs a world nothing
// to write — it inherits all three tiers of interact() unchanged. What is left
// here is the two fields that differ and the projection that says which of the
// two kinds this is.
//
// Two things this class deliberately does not have, both worth stating where a
// reader would otherwise go looking for them:
//
// No aggro(), no onAggro, no threat state, no combat. Whether a creature turns
// on somebody — what provokes it, how likely it is, which of several players it
// picks — is a rule about one particular game, and the engine holds no game
// mechanics. A world writes that out of getRoom() plus its own source, and an
// engine that shipped the rule would ship one game's answer to it for every
// world. If something needs a mechanic here, the question is which primitive is
// missing, not which mechanic to build in (§8).
//
// No onDefeat. The contract declares none, and the engine has no notion of a
// defeat: a world that fights keeps its own numbers, publishes what it wants
// shown and takes the creature out with removeCharacter. A hook arrives only if
// combat enters the engine, as a visible change to IEnemyDef — wired here first
// it would be a field nothing reads, and nobody reviewing the contract would
// see that it exists.
// The two numbers an enemy keeps, apart from the definition so that a loader
// which has already read and checked them can hand over exactly what it checked.
export interface IEnemyNumbers {
  health?: number;
  damage?: number;
}

export class Enemy extends NPC {
  // Server-side, like every other field a definition brings that the client has
  // no use for. The engine holds no combat rules, so nothing here moves either
  // number. A health bar on screen is drawn from what the world publishes as
  // stats, which need not be these numbers at all.
  readonly health?: number;
  readonly damage?: number;

  constructor(def: IEnemyDef, id: string = def.id, numbers: IEnemyNumbers = def) {
    super(def, id);
    // Read once each: on a definition with a getter, a second read could answer
    // something other than the value just tested.
    const { health, damage } = numbers;
    // exactOptionalPropertyTypes, as in every constructor here: an optional
    // property does not accept an undefined, so each is assigned only when the
    // definition carried a value.
    if (health !== undefined) {
      this.health = health;
    }
    if (damage !== undefined) {
      this.damage = damage;
    }
  }

  // The line that keeps a failure report honest: an onInteract that throws on a
  // goblin is logged as entity=Enemy, which sends the creator to the file they
  // wrote rather than to the class this one inherits its hook handling from
  // (§8.1). Overriding the label is the whole of what this costs, which is why
  // the label is a method on NPC in the first place.
  protected override hookEntityLabel(): string {
    return 'Enemy';
  }

  // Overridden rather than inherited, because IEnemyPublic is a sibling of
  // INPCPublic and not an extension of it: the two are told apart by `kind`, so
  // returning the parent's projection would file an enemy under the wrong
  // category with the compiler agreeing.
  //
  // Past which character this is and which definition made it, `kind` is the
  // one claim the engine itself makes about an enemy — enough for a client to
  // draw a threat differently from a shopkeeper. Anything more on the wire is
  // what the world put in stats. The authored health and damage stay behind, as
  // dialogue and the hook do.
  override toPublic(): IEnemyPublic {
    const enemy: IEnemyPublic = {
      id: this.id,
      name: this.name,
      kind: 'enemy',
      protoId: this.protoId,
    };

    // Absence decided here for the last time, as in NPC.toPublic(): a key set
    // to undefined outlives every reader that does not go through JSON.
    if (this.description !== undefined) {
      enemy.description = this.description;
    }
    if (this.image !== undefined) {
      enemy.image = this.image;
    }
    // As in NPC.toPublic(): no stats, no key.
    const stats = this.getStats();
    if (stats.length > 0) {
      enemy.stats = stats;
    }

    return enemy;
  }
}
