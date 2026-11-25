import type { IEngineAPI } from '@mudloom/shared';

// When a defeated creature is due back. Only the timetable: what coming back
// involves needs a creature's health and home, which are combat.ts's, and that
// file already imports this one.

// 60 seconds at the engine's default rate. Counted in pulses so that slowing the
// engine slows this along with everything else.
export const RETURN_PULSES = 240;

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

export function queueReturn(
  characterId: string,
  protoId: string,
  pulse: number,
  engine: IEngineAPI,
): void {
  const queue = queues.get(engine) ?? {
    entries: new Map<string, IQueuedReturn>(),
    lastPulse: pulse,
  };

  queue.entries.set(characterId, { protoId, duePulse: pulse + RETURN_PULSES });
  queues.set(engine, queue);
}

// Removes what has come due and hands it over. A caller whose return fails
// queues it again, which is what spaces a retry a whole period from the last.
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
