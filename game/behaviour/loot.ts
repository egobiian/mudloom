import type {
  CreateItemResult,
  DestroyItemResult,
  IEnemyDef,
  IEngineAPI,
  IItemDef,
  IItemPublic,
  IRoomDef,
  ItemPlace,
  SetValueResult,
} from '@mudloom/shared';

import healingDraught from '../items/healing-draught.ts';
import thighboneClub from '../items/thighbone-club.ts';
import bonePassage from '../rooms/bone-passage.ts';
import darkCave from '../rooms/dark-cave.ts';
import forestPath from '../rooms/forest-path.ts';
import greatHollow from '../rooms/great-hollow.ts';
import stillPool from '../rooms/still-pool.ts';
import tavern from '../rooms/tavern.ts';
import townSquare from '../rooms/town-square.ts';

// What a fallen creature leaves behind, and for how long, written where a rule
// about one game belongs. The engine knows how to make an instance on a floor,
// how to keep a value on it and how to destroy it, and nothing about any of the
// three being a drop: which creatures carry what, how likely it is to fall and
// when it is gone again are this world's, and the whole of it is createItem,
// setItemValue and destroyItem.
//
// Here and not in game/commands/, for the reason combat.ts is in this directory
// too: the loader expects every file in that one to default-export an
// ICommandDef.

// The world extending the contract for itself, as IReactive extends IEnemyDef.
// The loader takes the fields IEnemyDef declares and leaves the rest untouched,
// so a goblin can carry what it drops in its own file and the engine never
// learns a drop exists.
//
// On the creature and not in a table here keyed by its id, for the reason the
// goblin's provocation odds are on the goblin: what one creature carries is a
// fact about that creature, and a second table would be a second place for its
// id to be spelled and to drift. combat.ts already reads each definition once
// into the foe every creature from it shares, so the table is read there with
// its health and its damage, and travels with the creature after that. It has
// to travel: by the time anything drops, the creature is out of the world and
// in no room's list, which is the only place its protoId could be read again.
//
// Its gold is declared here beside its loot, because a creature's purse is part
// of what it leaves. Unlike the loot it is never rolled and never lies on a
// floor: it is a fixed amount, shared out by combat.ts the moment the creature
// falls, between the same players and by the same rule as its experience. There
// is no item for it, so there is nothing for anybody to pick up or for the sweep
// below to clear.
export interface ILootBearer extends IEnemyDef {
  loot: readonly ILootEntry[];
  gold: number;
}

// One thing a creature may leave, rolled on its own each time one falls, so a
// creature with two entries can leave both, either or neither.
export interface ILootEntry {
  // The id of an item definition, which becomes the instance's protoId.
  readonly item: string;
  // Between 0 and 1, the odds this one falls: 1 always, 0.5 half the time.
  readonly chance: number;
}

// Under one key, epoch milliseconds. A wall clock and not a pulse count, because
// the count starts again from zero with every run and the value is stored with
// the instance: a pulse written before a restart would mean nothing after it,
// while a time means the same thing to every run that reads it.
const EXPIRES_KEY = 'expiresAt';

// Long enough to finish the fight, mend and come back for it; short enough that
// a floor nobody clears does not fill up with what the cave gave out all day.
const LOOT_LIFETIME_MS = 5 * 60 * 1000;

// What a creature may drop, by import, as consumables.ts lists its supplies and
// for its reason: a second walk of game/items/ would be a loader to keep in step
// with the engine's. A new item a creature should be able to leave goes here as
// well as in its table, or the entry naming it is skipped.
const drops: readonly IItemDef[] = [healingDraught, thighboneClub];

// Only a prototype that declares no `spawn` can be loot. The engine seeds one
// that does whenever it has no instance anywhere at boot, so a drop of it that
// expired would be back in its spawn rooms on the next restart: a creature
// would be restocking the world rather than leaving something behind.
//
// The set names prototypes, not where an instance came from, and the sweep
// below treats every instance of one as loot once it lies on a floor. A draught
// bought from the merchant is one of them, and set down it expires like one a
// goblin left: nothing records who made an instance, and a floor is a floor.
const droppable = new Set(drops.filter((def) => def.spawn === undefined).map((def) => def.id));

// The floors expiry is enforced on, by import, as combat.ts lists its enemies
// and for its reason. A new room has to be added here, or loot dropped in it
// lies there for good.
//
// Floors only. A carried item is never swept, whatever it carries: what a player
// picked up or paid for is theirs to keep for as long as they hold it. One put
// down again keeps the expiry it was dropped with, since its values travel with
// it, so taking a drop and setting it back down is not a way to wind its clock
// back. One that never had an expiry, a bought draught, is given one by the
// sweep the first time it finds it down here.
const floors: readonly IRoomDef[] = [
  darkCave,
  forestPath,
  tavern,
  townSquare,
  stillPool,
  bonePassage,
  greatHollow,
];

// Checked rather than believed, because a creature's file runs type-stripped:
// an id that names no droppable item would answer no-prototype at every kill,
// or seed the world on every boot, and odds outside 0 to 1 are no odds at all.
// A chance of 0 is refused with them, since it can never drop, and NaN fails
// both comparisons and goes the same way.
function isUsableEntry(entry: unknown): entry is ILootEntry {
  if (typeof entry !== 'object' || entry === null) {
    return false;
  }

  const { item, chance } = entry as Partial<ILootEntry>;

  return (
    typeof item === 'string' &&
    droppable.has(item) &&
    typeof chance === 'number' &&
    chance > 0 &&
    chance <= 1
  );
}

// The usable part of one definition's table, read once at load by combat.ts as
// it reads health and damage. A creature with no table, or with nothing usable
// in it, drops nothing, which is ordinary: most of what a world puts in a room
// leaves nothing behind. A bad entry is skipped rather than thrown on, as
// equipment.ts skips a weapon it cannot roll, so one mistake in a creature's
// file costs that entry and never a kill.
export function lootTableOf(enemy: IEnemyDef): readonly ILootEntry[] {
  const loot: unknown = (enemy as Partial<ILootBearer>).loot;

  if (!Array.isArray(loot)) {
    return [];
  }

  return loot.flatMap((entry: unknown): ILootEntry[] =>
    isUsableEntry(entry) ? [{ item: entry.item, chance: entry.chance }] : [],
  );
}

// What one creature carries, read once at load by combat.ts with its loot and
// checked as experienceOf checks experience: anything but a positive whole number
// is no gold, so one mistake in a creature's file costs that creature its purse
// and never a kill.
export function goldOf(enemy: IEnemyDef): number {
  const { gold } = enemy as Partial<ILootBearer>;

  return gold !== undefined && Number.isSafeInteger(gold) && gold > 0 ? gold : 0;
}

// How a drop ended, for combat.ts to carry with the rest of a round. Never
// thrown, so a drop that fails costs no other blow in the round its kill was in.
export type LootStep = { status: 'settled' } | { status: 'faulty'; message: string };

// How one engine call ended, as every file in this directory carries its own.
type Step =
  | { status: 'settled' }
  | { status: 'gone' }
  | { status: 'faulty'; message: string };

type Created = { status: 'created'; item: IItemPublic } | { status: 'faulty'; message: string };

function afterCreate(protoId: string, roomId: string, result: CreateItemResult): Created {
  switch (result.status) {
    case 'created':
      return result;

    // The id was checked against this world's items at load, and the room is
    // one a creature was standing in a moment ago, so either is a mistake in
    // this world and not anything a player did.
    case 'no-prototype':
    case 'no-place':
      return {
        status: 'faulty',
        message: `Could not drop ${protoId} in ${roomId}: ${result.status}`,
      };

    default: {
      const unreported: never = result;
      return {
        status: 'faulty',
        message: `Unhandled create result: ${JSON.stringify(unreported)}`,
      };
    }
  }
}

function stepAfterExpiry(item: IItemPublic, result: SetValueResult): Step {
  switch (result.status) {
    case 'set':
      return { status: 'settled' };

    // Made or read off its floor a moment ago, with nothing in between that
    // runs a hook, so an instance that is not there and a key or value refused
    // are all this world's mistake.
    case 'no-target':
    case 'invalid-key':
    case 'invalid-value':
      return {
        status: 'faulty',
        message: `Could not set an expiry on ${item.id}: ${result.status}`,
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

function stepAfterDestroy(item: IItemPublic, roomId: string, result: DestroyItemResult): Step {
  switch (result.status) {
    case 'destroyed':
      return { status: 'settled' };

    // Already off that floor, which is where the destroy was putting it.
    case 'not-found':
      return { status: 'gone' };

    // A room this world declares, so only a stopping engine or a mistake here.
    case 'no-place':
      return {
        status: 'faulty',
        message: `Could not destroy ${item.id} in ${roomId}: ${result.status}`,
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

// One entry that came up. The expiry is set before the room is told, so the line
// only ever names something that is really lying there with a clock on it.
//
// A drop whose expiry could not be set is destroyed again rather than left. The
// sweep would find it with no expiry and try to stamp one on every tick, and
// the set that just failed is the one it would be retrying: a drop nobody can
// put a clock on is better not dropped.
function dropOne(protoId: string, foeName: string, roomId: string, engine: IEngineAPI): Step {
  const place: ItemPlace = { kind: 'room', id: roomId };
  const created = afterCreate(protoId, roomId, engine.createItem(protoId, place));

  if (created.status === 'faulty') {
    return created;
  }

  const { item } = created;
  const expiry = stepAfterExpiry(
    item,
    engine.setItemValue(place, item.id, EXPIRES_KEY, Date.now() + LOOT_LIFETIME_MS),
  );

  if (expiry.status === 'settled') {
    // narrative, as a creature's return is: the world reporting that something
    // is now on the floor, to everyone standing over it.
    engine.broadcastToRoom(roomId, {
      type: 'narrative',
      content: `Something rolls free where the ${foeName} fell: the ${item.name}.`,
    });
    return { status: 'settled' };
  }

  const destroyed = stepAfterDestroy(item, roomId, engine.destroyItem(place, item.id));
  const faults = [expiry, destroyed].flatMap((step) =>
    step.status === 'faulty' ? [step.message] : [],
  );

  return { status: 'faulty', message: faults.join('; ') };
}

// Called by combat.ts once a creature is really out of the world, with the room
// read before it left. Each entry is rolled on its own, in the order the table
// lists them, and a fault on one is held so the next still gets its roll.
export function dropLoot(
  table: readonly ILootEntry[],
  foeName: string,
  roomId: string,
  engine: IEngineAPI,
): LootStep {
  const faults: string[] = [];

  for (const { item, chance } of table) {
    if (Math.random() >= chance) {
      continue;
    }

    const step = dropOne(item, foeName, roomId, engine);

    if (step.status === 'faulty') {
      faults.push(step.message);
    }
  }

  return faults.length > 0
    ? { status: 'faulty', message: faults.join('; ') }
    : { status: 'settled' };
}

// One instance read off a floor in the walk below, gone. The room is told only
// when this destroy is what took it, since that is the moment it left the floor.
function clearOne(item: IItemPublic, roomId: string, engine: IEngineAPI): Step {
  const place: ItemPlace = { kind: 'room', id: roomId };
  const step = stepAfterDestroy(item, roomId, engine.destroyItem(place, item.id));

  if (step.status === 'settled') {
    engine.broadcastToRoom(roomId, {
      type: 'narrative',
      content: `The ${item.name} that lay here is gone.`,
    });
  }

  return step;
}

// A drop found on a floor with no expiry it can read, given a whole lifetime
// from now. From now and not from when it fell, because when it fell is exactly
// what was lost: a crash costs whoever is nearby a few more minutes to find it,
// never a drop that lingers for good. Destroyed if even this set fails, for the
// reason dropOne destroys one: a drop with no clock on it is one the sweep can
// only keep restamping, and a stamp that never takes is a drop that never goes.
function restamp(item: IItemPublic, roomId: string, engine: IEngineAPI): Step {
  const place: ItemPlace = { kind: 'room', id: roomId };
  const expiry = stepAfterExpiry(
    item,
    engine.setItemValue(place, item.id, EXPIRES_KEY, Date.now() + LOOT_LIFETIME_MS),
  );

  if (expiry.status === 'settled') {
    return expiry;
  }

  const cleared = clearOne(item, roomId, engine);
  const faults = [expiry, cleared].flatMap((step) =>
    step.status === 'faulty' ? [step.message] : [],
  );

  return { status: 'faulty', message: faults.join('; ') };
}

// What has outlived its time on a floor, destroyed. Run from the world's pulse on
// the tick and not on every beat: a lifetime counted in minutes loses nothing to
// being checked every thirty seconds, and walking every floor four times a
// second would cost that much for nothing. It works after a restart because the
// expiry is a time stored with the instance, so the first tick of a new run
// clears whatever lapsed while the server was down.
//
// Item values are stored by autosave while the instance itself is written at
// once, so a crash in the interval after a drop can leave the drop on its floor
// with no expiry. That is closed here rather than left to linger: an instance
// of a droppable prototype found on a floor without a readable expiry is given
// a whole lifetime from now, whoever made it. Most are a drop whose value was
// lost. The rest are draughts the merchant sold, which carry no expiry because
// nothing sets one on a purchase, and the rule is the same for them on purpose:
// a draught set down on a floor goes the way of loot, so a bought one is the
// buyer's for as long as they carry it and no longer than any other once they
// let it go. Telling the two apart would take a record of where each instance
// came from, for a difference no player standing over one could see.
//
// Anything else with no expiry is not loot and is left where it is: the sword in
// the cave, an iron sword somebody bought and put down, and the fountain in the
// square are never touched. A fault is held to
// the end and raised once, as a tick holds its healing, so one floor that fails
// costs no other floor its sweep.
export function sweepExpiredLoot(engine: IEngineAPI): void {
  const now = Date.now();
  const faults: string[] = [];

  for (const { id: roomId } of floors) {
    const room = engine.getRoom(roomId);

    if (room === undefined) {
      continue;
    }

    const place: ItemPlace = { kind: 'room', id: roomId };

    for (const item of room.items) {
      const expiresAt = engine.getItemValue(place, item.id, EXPIRES_KEY);
      const readable = typeof expiresAt === 'number' && Number.isFinite(expiresAt);
      let step: Step;

      if (readable) {
        if (expiresAt > now) {
          continue;
        }

        step = clearOne(item, roomId, engine);
      } else if (droppable.has(item.protoId)) {
        step = restamp(item, roomId, engine);
      } else {
        continue;
      }

      if (step.status === 'faulty') {
        faults.push(step.message);
      }
    }
  }

  if (faults.length > 0) {
    throw new Error(`Loot sweep failed: ${faults.join('; ')}`);
  }
}
