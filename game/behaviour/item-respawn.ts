import type { CreateItemResult, IEngineAPI, IItemDef, IItemPublic, ItemPlace } from '@mudloom/shared';

import rustySword from '../items/rusty-sword.ts';

// What puts an object back where a room keeps one, once somebody has carried it
// off. The engine seeds a prototype that declares spawn only at boot, and only
// when no instance of it is left anywhere, so without this a sword taken from
// the cave leaves the cave bare until the server restarts. Whether a room's
// object comes back, and how soon, is a rule about this game: the engine knows
// how to read a floor and how to make an instance on one, and the whole of this
// file is getRoom and createItem.
//
// Here and not in game/commands/, for the reason loot.ts is in this directory:
// the loader expects every file in that one to default-export an ICommandDef.

// How long a floor waits when the item's own field is there but unusable: five
// minutes at the engine's default rate of four pulses a second. Longer than
// anything a file in this world asks for on purpose, so a mistake errs toward
// scarcity. The opposite of respawn.ts's fallback, and for a reason: a creature
// coming back early costs nobody anything, while a free object coming back early
// is something to pick up and sell that much more often.
export const RESTOCK_PULSES = 1200;

// The world extending the contract for itself, as IRespawning extends IEnemyDef.
// The loader takes the fields IItemDef declares and leaves the rest untouched,
// so an object that should come back says so in its own file and the engine
// never learns a respawn exists.
//
// The field is the opt-in. A prototype without it is seeded at boot and never
// again, which is what every item in this world did before this file. One with
// it is put back on the floor of each room its spawn names, so the rooms are
// spawn's and not a second list here: where an object starts is where it comes
// back, and two lists of rooms would be two places for one to drift.
export interface IRespawningItem extends IItemDef {
  // In pulses, as returnPulses is, so a slower engine stretches it too.
  respawnPulses: number;
}

// The period one prototype's floors wait, or undefined for one that never comes
// back. Checked as returnPulsesOf checks returnPulses because the file runs
// type-stripped: a field that is there but is not a positive whole number of
// pulses is the default, so a mistake in an item's file costs it its short wait
// and never its return.
export function respawnPulsesOf(item: IItemDef): number | undefined {
  const { respawnPulses } = item as Partial<IRespawningItem>;

  if (respawnPulses === undefined) {
    return undefined;
  }

  return Number.isSafeInteger(respawnPulses) && respawnPulses > 0
    ? respawnPulses
    : RESTOCK_PULSES;
}

// The prototypes that may come back, by import, as loot.ts lists its drops and
// for its reason: a second walk of game/items/ would be a loader to keep in step
// with the engine's. A new item that should come back declares respawnPulses in
// its own file and goes here as well, or nothing ever reads the field.
const stocked: readonly IItemDef[] = [rustySword];

// One prototype and the rooms it comes back to. Each room once, whatever spawn
// repeats: the rule is that a room with none gets one, and a room named twice
// is still only one floor to look at.
interface IStock {
  readonly protoId: string;
  readonly roomIds: readonly string[];
  readonly period: number;
}

// Read once at load, as combat.ts reads its foes. A prototype with the field and
// no spawn has nowhere to come back to, and is left out rather than refused: it
// is an object that is never put anywhere, which is spawn's absence and not this
// file's mistake.
const stocks: readonly IStock[] = stocked.flatMap((def): IStock[] => {
  const period = respawnPulsesOf(def);

  if (period === undefined || def.spawn === undefined) {
    return [];
  }

  return [{ protoId: def.id, roomIds: [...new Set(def.spawn)], period }];
});

// The pulse each bare floor is due its object on, per engine and held weakly, as
// respawn.ts holds its returns. Keyed by prototype and then by room, so each
// floor keeps its own countdown and an object coming back to one room leaves the
// other rooms' countdowns where they were.
//
// The last pulse read is kept for respawn.ts's reason: a count going backwards
// is a new run, and a countdown from the old one would measure against a number
// that has started again. Discarded rather than carried, which costs nothing
// worse than a wait started over, since a run begins with its floors seeded or
// already holding what they held.
//
// Nothing here is what stops a duplicate. The floor is read again on the pulse a
// countdown ends, so a stale entry, a lost one or one from another run can at
// worst put an object back late, never put a second one beside the first.
interface ICountdowns {
  readonly entries: Map<string, Map<string, number>>;
  lastPulse: number;
}

const countdowns = new WeakMap<IEngineAPI, ICountdowns>();

function countdownsFor(pulse: number, engine: IEngineAPI): ICountdowns {
  const known = countdowns.get(engine);

  if (known === undefined) {
    const fresh: ICountdowns = { entries: new Map(), lastPulse: pulse };
    countdowns.set(engine, fresh);
    return fresh;
  }

  if (pulse < known.lastPulse) {
    known.entries.clear();
  }

  known.lastPulse = pulse;
  return known;
}

// How one engine call ended, as every file in this directory carries its own.
type Step = { status: 'settled' } | { status: 'faulty'; message: string };

type Created = { status: 'created'; item: IItemPublic } | { status: 'faulty'; message: string };

function afterCreate(protoId: string, roomId: string, result: CreateItemResult): Created {
  switch (result.status) {
    case 'created':
      return result;

    // The id is one of this world's own imports, and the room is one its spawn
    // names, which the loader has already checked against the rooms it read, so
    // either is a mistake in this world and not anything a player did.
    case 'no-prototype':
    case 'no-place':
      return {
        status: 'faulty',
        message: `Could not put ${protoId} back in ${roomId}: ${result.status}`,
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

// One object back on one floor. The room is told only once it is really lying
// there, as loot.ts tells it of a drop.
//
// No expiry is set on it, which is what keeps it out of the loot sweep's way: the
// sweep clears what carries an expiry and stamps one only on a droppable
// prototype, and a prototype that declares spawn is never droppable. So what
// comes back here lies until somebody takes it, as the one seeded at boot does.
function restockOne(protoId: string, roomId: string, engine: IEngineAPI): Step {
  const place: ItemPlace = { kind: 'room', id: roomId };
  const created = afterCreate(protoId, roomId, engine.createItem(protoId, place));

  if (created.status === 'faulty') {
    return created;
  }

  // narrative, as a creature's return and a drop are: the world reporting that
  // something is now on the floor, to everyone standing over it.
  engine.broadcastToRoom(roomId, {
    type: 'narrative',
    content: `The ${created.item.name} lies here once more.`,
  });

  return { status: 'settled' };
}

// Run from the world's pulse on every beat, as returns are, since a countdown
// falls on no period of its own. Cheap enough to: it reads only the floors
// opted-in prototypes spawn on, which in this world is one cave.
//
// The rule, per prototype and per room in its spawn: a floor with none of it on
// starts a countdown, a floor that has one again before the countdown ends
// cancels it, and a countdown that ends on a floor still bare makes one. Only the
// floor counts. A copy in somebody's pack, or lying in another room, is not this
// room's, so carrying the sword out of the cave is exactly what brings the next
// one in.
//
// A countdown whose create fails starts again from this pulse, which is what
// spaces a retry a whole period from the last, as a creature's failed return is
// queued again. A fault is held to the end and raised once, as the loot sweep
// raises its own, so one floor that fails costs no other floor its check.
export function restockFloors(pulse: number, engine: IEngineAPI): void {
  const { entries } = countdownsFor(pulse, engine);
  const faults: string[] = [];

  for (const { protoId, roomIds, period } of stocks) {
    const rooms = entries.get(protoId) ?? new Map<string, number>();
    entries.set(protoId, rooms);

    for (const roomId of roomIds) {
      const room = engine.getRoom(roomId);

      // Only before a world is loaded, since spawn names a room the loader
      // checked. Nothing to count down on, and nothing to cancel either.
      if (room === undefined) {
        continue;
      }

      if (room.items.some((item) => item.protoId === protoId)) {
        rooms.delete(roomId);
        continue;
      }

      const duePulse = rooms.get(roomId);

      if (duePulse === undefined) {
        rooms.set(roomId, pulse + period);
        continue;
      }

      if (duePulse > pulse) {
        continue;
      }

      let step: Step;

      // Caught here, as combat.ts catches a return, so a throw from one floor
      // cannot leave this loop and cost every floor behind it its check.
      try {
        step = restockOne(protoId, roomId, engine);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        step = { status: 'faulty', message: `Could not put ${protoId} back in ${roomId}: ${message}` };
      }

      if (step.status === 'faulty') {
        rooms.set(roomId, pulse + period);
        faults.push(step.message);
      } else {
        rooms.delete(roomId);
      }
    }
  }

  if (faults.length > 0) {
    throw new Error(`Item respawn failed: ${faults.join('; ')}`);
  }
}
