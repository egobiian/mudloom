import { matchByName } from '@mudloom/shared';
import type {
  DestroyItemResult,
  IEngineAPI,
  IItemDef,
  IItemPublic,
  SetStatsResult,
  SetValueResult,
} from '@mudloom/shared';

import healingDraught from '../items/healing-draught.ts';
import { isRecovering } from './combat.ts';
import { publishStats } from './progression.ts';
import { readVitals, writeVitals } from './vitals.ts';
import type { Vitals } from './vitals.ts';

// What a player can use up, written where a rule about one game belongs. The
// engine knows how to make an instance and how to destroy one, and nothing about
// either meaning a body mends: which things are spent on use, what spending one
// does and in which order the two happen are this world's, and the whole of it
// is a player's vitals and the inventory.
//
// Here and not in game/commands/, for the reason equipment.ts is in this
// directory: the loader expects every file in that one to default-export an
// ICommandDef.

// The world extending the contract for itself, as IWeaponDef does. The loader
// takes the fields IItemDef declares and leaves the rest untouched, so a draught
// can carry what it mends in its own file and the engine never learns healing
// exists.
//
// A healing amount and not an effect with a kind, because mending is the only
// thing this world lets a player use something for: a kind field would be a
// choice with one answer, declared before anything reads it.
export interface IConsumableDef extends IItemDef {
  // The health one use gives back, before the body's ceiling caps it.
  heals: number;
}

// The world's consumables by import, as equipment.ts lists its weapons and for
// its reason: a second walk of game/items/ would be a loader to keep in step
// with the engine's.
const supplies: readonly IItemDef[] = [healingDraught];

// What every consumable made from one definition has in common.
interface IConsumable {
  // The definition's id, which is an instance's protoId.
  readonly protoId: string;
  readonly heals: number;
}

// Only what can be used gets an entry, so a missing one is the whole answer to
// "can this be used". Checked rather than believed, because this file runs
// type-stripped: an amount that is not a whole number would leave a health
// isVitals still accepts but no bar draws cleanly, and one of zero or less would
// spend the item for nothing or wound the player who drank it.
const consumables = new Map<string, IConsumable>(
  supplies.flatMap((def): Array<[string, IConsumable]> => {
    const { heals } = def as Partial<IConsumableDef>;

    if (heals === undefined || !Number.isInteger(heals) || heals <= 0) {
      return [];
    }

    return [[def.id, { protoId: def.id, heals }]];
  }),
);

// One member per answer the use command words differently. A fault in the
// publish or the destroy rides on `used` rather than replacing it, because by
// then the health is stored and the player is owed the line saying so.
export type UseResult =
  | {
      status: 'used';
      item: IItemPublic;
      restored: number;
      vitals: Vitals;
      fault: string | undefined;
    }
  | { status: 'not-carried'; carried: string[] }
  | { status: 'not-usable'; item: IItemPublic }
  | { status: 'full-health'; item: IItemPublic }
  | { status: 'player-down'; item: IItemPublic }
  | { status: 'no-vitals'; item: IItemPublic }
  | { status: 'no-player' }
  | { status: 'faulty'; message: string };

// How one engine call ended, as equipment.ts and combat.ts carry their own. The
// key, the shape and the instance are all this file's, so a refusal is no
// mistake of the player's and is carried as a fault for the command to raise.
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
        message: `Could not store vitals for ${playerId}: ${result.status}`,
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

function stepAfterPublish(playerId: string, result: SetStatsResult): Step {
  switch (result.status) {
    case 'set':
      return { status: 'settled' };

    case 'no-target':
      return { status: 'gone' };

    case 'invalid-stats':
      return {
        status: 'faulty',
        message: `Could not publish stats for ${playerId}: ${result.status}`,
      };

    default: {
      const unreported: never = result;
      return {
        status: 'faulty',
        message: `Unhandled stats result: ${JSON.stringify(unreported)}`,
      };
    }
  }
}

function stepAfterDestroy(item: IItemPublic, result: DestroyItemResult): Step {
  switch (result.status) {
    case 'destroyed':
      return { status: 'settled' };

    // Not connected any more, so their pack cannot be reached. The health is
    // already stored, and the instance stays in the stored pack: one free use,
    // owed to a disconnect in the middle of one synchronous command, and not
    // worth a second record to prevent.
    case 'no-place':
      return { status: 'gone' };

    // Matched out of this same inventory a moment ago, with nothing in between
    // that runs a hook, so only a mistake in this world reaches here.
    case 'not-found':
      return {
        status: 'faulty',
        message: `Could not use up ${item.id}: ${result.status}`,
      };

    default: {
      const unreported: never = result;
      return {
        status: 'faulty',
        message: `Unhandled destroy result: ${JSON.stringify(unreported)}`,
      };
    }
  }
}

// Spending one thing the player is carrying, matched by name the way the engine
// matches a take or a drop, so a fragment that finds the draught in a drop finds
// the same draught here. The whole pack and not only what is out of hand: a
// wielded sword is matched like anything else and refused as not usable, since
// holding a thing has no bearing on whether it can be spent.
//
// Everything that can refuse is checked before anything is written, so a
// refusal leaves the item in the pack. Then the effect, then the destroy, and
// never the other way round: an item spent on an effect that could not be
// stored is an item the player lost for nothing, while an effect stored ahead of
// a destroy that failed is at worst one use given away.
export function consume(playerId: string, target: string, engine: IEngineAPI): UseResult {
  const carried = engine.getInventory(playerId);

  if (carried === undefined) {
    return { status: 'no-player' };
  }

  const item = matchByName(carried, target);

  if (item === undefined) {
    return { status: 'not-carried', carried: carried.map((held) => held.name) };
  }

  const consumable = consumables.get(item.protoId);

  if (consumable === undefined) {
    return { status: 'not-usable', item };
  }

  const vitals = readVitals(playerId, engine);

  // Present with nothing readable, which takes a join hook that failed or a
  // stored value that stopped passing the guard. A health made up here would be
  // written over whatever the real one was.
  if (vitals === undefined) {
    return { status: 'no-vitals', item };
  }

  // Knocked down and on the way to the recovery room, or at nothing by a value
  // set by hand, as startFight refuses both. A defeat already restores health,
  // so a draught used in that one pulse would stack a second recovery on the
  // first.
  if (isRecovering(playerId, engine) || vitals.health <= 0) {
    return { status: 'player-down', item };
  }

  if (vitals.health >= vitals.maxHealth) {
    return { status: 'full-health', item };
  }

  const mended: Vitals = {
    health: Math.min(vitals.maxHealth, vitals.health + consumable.heals),
    maxHealth: vitals.maxHealth,
  };

  const written = stepAfterWrite(playerId, writeVitals(playerId, mended, engine));

  if (written.status === 'gone') {
    return { status: 'no-player' };
  }

  if (written.status === 'faulty') {
    return written;
  }

  // From here the effect is stored, so a fault is carried to the end and the
  // item is spent regardless: the next join publishes the stored health, and
  // leaving the item behind would hand the player the same mending twice.
  const published = stepAfterPublish(playerId, publishStats(playerId, engine));
  const destroyed = stepAfterDestroy(
    item,
    engine.destroyItem({ kind: 'player', id: playerId }, item.id),
  );

  if (destroyed.status === 'gone') {
    return { status: 'no-player' };
  }

  const faults = [published, destroyed].flatMap((step) =>
    step.status === 'faulty' ? [step.message] : [],
  );

  return {
    status: 'used',
    item,
    restored: mended.health - vitals.health,
    vitals: mended,
    fault: faults.length > 0 ? faults.join('; ') : undefined,
  };
}
