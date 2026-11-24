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
// An entry can outlive a run, whose pulse count starts again from zero. That
// needs no detecting: a new run has already put every character back, and a
// creature found standing when its entry comes due is left alone.
const queues = new WeakMap<IEngineAPI, Map<string, IQueuedReturn>>();

export function queueReturn(
  characterId: string,
  protoId: string,
  pulse: number,
  engine: IEngineAPI,
): void {
  const queue = queues.get(engine) ?? new Map<string, IQueuedReturn>();

  queue.set(characterId, { protoId, duePulse: pulse + RETURN_PULSES });
  queues.set(engine, queue);
}

// Removes what has come due and hands it over, so an entry is acted on once even
// if acting on it fails.
export function takeDueReturns(pulse: number, engine: IEngineAPI): IDueReturn[] {
  const queue = queues.get(engine);

  if (queue === undefined) {
    return [];
  }

  const due: IDueReturn[] = [];

  for (const [characterId, { protoId, duePulse }] of queue) {
    if (duePulse <= pulse) {
      queue.delete(characterId);
      due.push({ characterId, protoId });
    }
  }

  return due;
}
