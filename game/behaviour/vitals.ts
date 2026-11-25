import type {
  IEngineAPI,
  JsonObject,
  JsonValue,
  SetStatsResult,
  SetValueResult,
} from '@mudloom/shared';

// How alive a player is, which is this world's idea and none of the engine's.
// The engine stores an opaque value under a key and draws a stat it was handed;
// that the two are the same number, and that a body has a ceiling, is written
// here so that the hook that sets them up and the command that reads them back
// cannot come to disagree about either.
//
// Here and not in game/commands/, for the reason reportMove is in this directory
// too: the loader expects every file in that one to default-export an
// ICommandDef.

// A `type` and not an `I`-prefixed interface, and the exception is forced: a
// TypeScript interface is not assignable to JsonValue's index signature, so
// setPlayerValue would refuse this shape if it were declared as one.
export type Vitals = { health: number; maxHealth: number };

// What a body starts with. Two constants rather than one, although they agree
// today: the first is how hurt a newcomer is and the second is how much they can
// take, and a world that starts people wounded changes only the first.
export const STARTING_HEALTH = 100;
export const STARTING_MAX_HEALTH = 100;

// What a body mends each time the world's tick comes round. Counted per tick and
// never per second, so that slowing the engine slows healing along with
// everything else. Small against the ceiling on purpose: getting back from
// nothing takes many ticks, which is what keeps a wound worth avoiding.
export const HEALTH_PER_TICK = 5;

// Named once because a key is a promise between sessions: a value stored under
// it has to be found under it again, by a process that has since restarted.
export const VITALS_KEY = 'vitals';

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// The stored value is checked rather than believed. It outlives the code that
// wrote it, so an older shape of this world, or a mistake that has since been
// fixed, can still be sitting in a player's row, and the compiler has no say
// over anything read back at runtime.
export function isVitals(value: JsonValue | undefined): value is Vitals {
  if (!isJsonObject(value)) {
    return false;
  }

  const { health, maxHealth } = value;

  return (
    typeof health === 'number' &&
    typeof maxHealth === 'number' &&
    Number.isFinite(health) &&
    Number.isFinite(maxHealth) &&
    maxHealth > 0 &&
    health >= 0 &&
    health <= maxHealth
  );
}

// Undefined covers a player who is gone, one who never had vitals and one whose
// stored value fails the guard. Every caller answers those the same way at this
// point, by not trusting a number, and the two that care tell them apart with
// getPlayer or with the result of the write that follows.
//
// Rebuilt rather than handed through: what getPlayerValue returns is frozen,
// and Vitals says its fields can be assigned, so passing the stored object along
// would be a type promising a write that throws. Copying the two fields also
// leaves behind anything else an older shape kept beside them.
export function readVitals(playerId: string, engine: IEngineAPI): Vitals | undefined {
  const stored = engine.getPlayerValue(playerId, VITALS_KEY);

  if (!isVitals(stored)) {
    return undefined;
  }

  return { health: stored.health, maxHealth: stored.maxHealth };
}

export function writeVitals(
  playerId: string,
  vitals: Vitals,
  engine: IEngineAPI,
): SetValueResult {
  return engine.setPlayerValue(playerId, VITALS_KEY, vitals);
}

// Stats belong to the session and are never stored, so this has to run again on
// every join for a returning player's client to show what their value says.
//
// The whole list, because setPlayerStats replaces rather than merges: the day
// this world has a second stat, it goes here, or publishing health wipes it.
export function publishVitals(
  playerId: string,
  vitals: Vitals,
  engine: IEngineAPI,
): SetStatsResult {
  return engine.setPlayerStats(playerId, [
    { id: 'health', label: 'Health', value: vitals.health, max: vitals.maxHealth },
  ]);
}
