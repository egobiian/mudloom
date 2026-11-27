import { matchByName } from '@mudloom/shared';
import type { IEngineAPI, IItemDef, IItemPublic, SetValueResult } from '@mudloom/shared';

import ironSword from '../items/iron-sword.ts';
import rustySword from '../items/rusty-sword.ts';
import thighboneClub from '../items/thighbone-club.ts';

// What a player has in hand, written where a rule about one game belongs. The
// engine knows an item instance by its id, its name and the prototype it came
// from, and nothing about any of them being held in a fist: which things can be
// wielded, what they do to a fight and where the fact of holding one is kept are
// this world's, and the whole of it is a player value and the inventory.
//
// Here and not in game/commands/, for the reason combat.ts is in this directory
// too: the loader expects every file in that one to default-export an
// ICommandDef, and three commands read this.

// The world extending the contract for itself, as IReactive extends IEnemyDef.
// The loader takes the fields IItemDef declares and leaves the rest untouched,
// so a sword can carry its range in its own file and the engine never learns a
// range exists.
//
// A weapon and not an equippable with a slot, because a weapon is the only
// thing this world lets a player hold: a slot field would be a choice with one
// answer, declared before anything reads it.
export interface IWeaponDef extends IItemDef {
  // The low and the high end of one blow, both included.
  minDamage: number;
  maxDamage: number;
}

// The instance in hand, by its id, or null for an empty one. The id and not the
// prototype, because two swords are two objects and dropping the other one must
// leave this one held. Null rather than a deleted key because the engine has no
// call to delete a value, and an empty hand is a fact worth writing anyway.
const WIELDING_KEY = 'wielding';

// The world's weapons by import, as combat.ts and provoke.ts list enemies and
// for their reason: a second walk of game/items/ would be a loader to keep in
// step with the engine's. A new blade goes here as well as in game/items/, or
// it is carried and never wielded.
const arms: readonly IItemDef[] = [ironSword, rustySword, thighboneClub];

// What every weapon made from one definition has in common.
export interface IWeapon {
  // The definition's id, which is an instance's protoId.
  readonly protoId: string;
  readonly minDamage: number;
  readonly maxDamage: number;
}

// Only what can be wielded gets an entry, so a missing one is the whole answer
// to "can this be held as a weapon". Checked rather than believed, because this
// file runs type-stripped: a range that is not two whole numbers in order cannot
// be rolled, and a weapon whose low end is zero could hold a fight open that no
// blow from it ever finishes.
const weapons = new Map<string, IWeapon>(
  arms.flatMap((def): Array<[string, IWeapon]> => {
    const { minDamage, maxDamage } = def as Partial<IWeaponDef>;

    if (
      minDamage === undefined ||
      maxDamage === undefined ||
      !Number.isInteger(minDamage) ||
      !Number.isInteger(maxDamage) ||
      minDamage <= 0 ||
      maxDamage < minDamage
    ) {
      return [];
    }

    return [[def.id, { protoId: def.id, minDamage, maxDamage }]];
  }),
);

// One instance in hand, beside the weapon it was made from. Carried whole
// because a command names the instance and a fight rolls the weapon.
export interface IWielded {
  readonly item: IItemPublic;
  readonly weapon: IWeapon;
}

// A stored id the inventory no longer backs, set back to an empty hand so that
// the same instance coming back by some other road is not held again without
// the player having raised it. Nothing here is thrown, because a read must
// never throw: the answer is unarmed whatever this write does, and the next
// read tries again.
function forget(playerId: string, engine: IEngineAPI): void {
  const result = engine.setPlayerValue(playerId, WIELDING_KEY, null);

  switch (result.status) {
    case 'set':
    // Gone between the read and this, with nothing left to repair.
    case 'no-target':
    // The key and the value are both this file's, so neither is anything a
    // player did, and either leaves them as unarmed as the repair would have.
    case 'invalid-key':
    case 'invalid-value':
      return;

    default: {
      const unreported: never = result;
      return unreported;
    }
  }
}

// What this player is wielding, resolved against what they are really carrying.
// Stored values outlive code and outlive instances: one destroyed, carried off
// by something other than a drop, or no longer made from a weapon reads as an
// empty hand, and is repaired on being found.
export function readWielded(playerId: string, engine: IEngineAPI): IWielded | undefined {
  const carried = engine.getInventory(playerId);

  // Gone, and nobody to be holding anything.
  if (carried === undefined) {
    return undefined;
  }

  const stored = engine.getPlayerValue(playerId, WIELDING_KEY);

  // Never set, which is every new player, or set empty.
  if (stored === undefined || stored === null) {
    return undefined;
  }

  const item = typeof stored === 'string' ? carried.find((held) => held.id === stored) : undefined;
  const weapon = item === undefined ? undefined : weapons.get(item.protoId);

  if (item === undefined || weapon === undefined) {
    forget(playerId, engine);
    return undefined;
  }

  return { item, weapon };
}

// One member per answer the equip command words differently.
export type WieldResult =
  | { status: 'wielded'; item: IItemPublic }
  | { status: 'switched'; item: IItemPublic; previous: IItemPublic }
  | { status: 'already-wielding'; item: IItemPublic }
  | { status: 'not-carried'; carried: string[] }
  | { status: 'not-wieldable'; item: IItemPublic }
  | { status: 'no-player' }
  | { status: 'faulty'; message: string };

// How one write ended, as combat.ts carries its own. The key and the shape are
// both this file's, so a refused write is no mistake of the player's and is
// carried as a fault for the command to raise.
type Step =
  | { status: 'settled' }
  | { status: 'gone' }
  | { status: 'faulty'; message: string };

function stepAfterWrite(playerId: string, result: SetValueResult): Step {
  switch (result.status) {
    case 'set':
      return { status: 'settled' };

    case 'no-target':
      return { status: 'gone' };

    case 'invalid-key':
    case 'invalid-value':
      return {
        status: 'faulty',
        message: `Could not store what ${playerId} is wielding: ${result.status}`,
      };

    default: {
      const unreported: never = result;
      return {
        status: 'faulty',
        message: `Unhandled value result: ${JSON.stringify(unreported)}`,
      };
    }
  }
}

// Raising one thing the player is carrying, matched by name the way the engine
// matches a take or a drop, so a fragment that finds the sword in a drop finds
// the same sword here. One hand, so raising a second weapon puts the first away.
export function wield(playerId: string, target: string, engine: IEngineAPI): WieldResult {
  const carried = engine.getInventory(playerId);

  if (carried === undefined) {
    return { status: 'no-player' };
  }

  const item = matchByName(carried, target);

  if (item === undefined) {
    return { status: 'not-carried', carried: carried.map((held) => held.name) };
  }

  if (!weapons.has(item.protoId)) {
    return { status: 'not-wieldable', item };
  }

  const current = readWielded(playerId, engine);

  // The instance and not the prototype: a second sword is a different blade,
  // and taking it up is a switch.
  if (current?.item.id === item.id) {
    return { status: 'already-wielding', item };
  }

  const step = stepAfterWrite(playerId, engine.setPlayerValue(playerId, WIELDING_KEY, item.id));

  if (step.status === 'gone') {
    return { status: 'no-player' };
  }

  if (step.status === 'faulty') {
    return step;
  }

  return current === undefined
    ? { status: 'wielded', item }
    : { status: 'switched', item, previous: current.item };
}

export type LowerResult =
  | { status: 'lowered'; item: IItemPublic }
  | { status: 'empty-handed' }
  | { status: 'no-player' }
  | { status: 'faulty'; message: string };

// Putting away whatever is in hand. Read through readWielded, so a stale id has
// already been repaired by the time this answers empty-handed.
export function lower(playerId: string, engine: IEngineAPI): LowerResult {
  if (engine.getInventory(playerId) === undefined) {
    return { status: 'no-player' };
  }

  const current = readWielded(playerId, engine);

  if (current === undefined) {
    return { status: 'empty-handed' };
  }

  const step = stepAfterWrite(playerId, engine.setPlayerValue(playerId, WIELDING_KEY, null));

  if (step.status === 'gone') {
    return { status: 'no-player' };
  }

  if (step.status === 'faulty') {
    return step;
  }

  return { status: 'lowered', item: current.item };
}
