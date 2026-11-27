import type { IEnemyDef, IEngineAPI } from '@mudloom/shared';

// When a defeated creature is due back. Only the timetable: what coming back
// involves needs a creature's health and home, which are combat.ts's, and that
// file already imports this one.

// How long a creature is gone for when its own file says nothing: 60 seconds at
// the engine's default rate. Counted in pulses so that slowing the engine slows
// this along with everything else.
export const RETURN_PULSES = 240;

// The world extending the contract for itself, as ILootBearer and
// IExperienceBearer do. The loader takes the fields IEnemyDef declares and
// leaves the rest untouched, so a creature that should stay gone longer than
// the rest says so in its own file and the engine never learns a return exists.
//
// On the creature and not in a table here, for loot's reason: how long one
// creature's absence lasts is a fact about that creature. combat.ts reads it
// once at load with the rest of the definition, because the period is needed
// at the defeat, when the creature is already out of every room's list.
export interface IRespawning extends IEnemyDef {
  // In pulses, as RETURN_PULSES is, so a slower engine stretches it too.
  returnPulses: number;
}

// The period one creature's returns are queued for, checked as experienceOf
// checks experience because the file runs type-stripped: anything but a
// positive whole number of pulses is the default, so a mistake in a creature's
// file costs it its long absence and never its return.
export function returnPulsesOf(enemy: IEnemyDef): number {
  const { returnPulses } = enemy as Partial<IRespawning>;

  return returnPulses !== undefined && Number.isSafeInteger(returnPulses) && returnPulses > 0
    ? returnPulses
    : RETURN_PULSES;
}

// One creature due back. The definition's id travels with it because a creature
// out of the world is in no room's list, which is where it would be read from.
export interface IDueReturn {
  readonly characterId: string;
  readonly protoId: string;
}

interface IQueuedReturn {
  readonly protoId: string;
  readonly duePulse: number;
}

// Per engine, as fights are, and held weakly for the same reason. Keyed by the
// character's own id, so each creature keeps its own timer and one defeated
// again overwrites only its own entry.
//
// The last pulse read is kept because an entry can outlive a run, whose count
// starts again from zero. A count going backwards is a new run, which has put
// every character back itself, and an old entry would otherwise return a
// creature that run's world removed on purpose. Discarding is safe because no
// defeat can happen before a run's first pulse.
interface IReturnQueue {
  readonly entries: Map<string, IQueuedReturn>;
  lastPulse: number;
}

const queues = new WeakMap<IEngineAPI, IReturnQueue>();

// Due a whole period from this pulse. The period is the caller's, already
// checked by returnPulsesOf, so each creature is gone for as long as its own
// definition asks.
export function queueReturn(
  characterId: string,
  protoId: string,
  pulse: number,
  period: number,
  engine: IEngineAPI,
): void {
  const queue = queues.get(engine) ?? {
    entries: new Map<string, IQueuedReturn>(),
    lastPulse: pulse,
  };

  queue.entries.set(characterId, { protoId, duePulse: pulse + period });
  queues.set(engine, queue);
}

// Removes what has come due and hands it over. A caller whose return fails
// queues it again, which is what spaces a retry a whole period of that
// creature's from the last.
export function takeDueReturns(pulse: number, engine: IEngineAPI): IDueReturn[] {
  const queue = queues.get(engine);

  if (queue === undefined) {
    return [];
  }

  if (pulse < queue.lastPulse) {
    queue.entries.clear();
  }

  queue.lastPulse = pulse;

  const due: IDueReturn[] = [];

  for (const [characterId, { protoId, duePulse }] of queue.entries) {
    if (duePulse <= pulse) {
      queue.entries.delete(characterId);
      due.push({ characterId, protoId });
    }
  }

  return due;
}
