import type { IEngineAPI, IWorldDef } from '@mudloom/shared';

import {
  publishVitals,
  readVitals,
  STARTING_HEALTH,
  STARTING_MAX_HEALTH,
  writeVitals,
} from './behaviour/vitals.ts';
import type { Vitals } from './behaviour/vitals.ts';

// What this world does about a person arriving, as opposed to a person arriving
// in one particular room: every body in it has vitals, wherever it wakes up.

// The vitals this player enters with, or undefined if they left before any could
// be settled. A returning player keeps what is stored, wounds included, because
// logging out is not a way to heal. Anything else gets the starting values: a
// newcomer has nothing stored, and a value the guard refuses is no use to anyone,
// so replacing it is what lets that player carry on instead of having no health
// for as long as the bad row survives.
function settleVitals(playerId: string, engine: IEngineAPI): Vitals | undefined {
  const stored = readVitals(playerId, engine);

  if (stored !== undefined) {
    return stored;
  }

  const fresh: Vitals = { health: STARTING_HEALTH, maxHealth: STARTING_MAX_HEALTH };
  const result = writeVitals(playerId, fresh, engine);

  switch (result.status) {
    case 'set':
      return fresh;

    case 'no-target':
      // They disconnected before the hook reached them, which is ordinary.
      // There is nobody left to set anything up for.
      return undefined;

    case 'invalid-key':
    case 'invalid-value':
      // Nothing a player did can produce either: the key and the shape are both
      // this world's own. Thrown so the engine's hook containment logs it with
      // the hook's name, where the creator will see it, and the join carries on.
      throw new Error(`Could not store vitals for ${playerId}: ${result.status}`);

    default: {
      // Unreachable while every member has a case above, and the assignment is
      // what turns the next member added to the contract into a compile error
      // here rather than a join that quietly leaves somebody without health.
      const unreported: never = result;
      throw new Error(`Unhandled value result: ${JSON.stringify(unreported)}`);
    }
  }
}

const world: IWorldDef = {
  onPlayerJoin(playerId, engine) {
    const vitals = settleVitals(playerId, engine);

    if (vitals === undefined) {
      return;
    }

    const result = publishVitals(playerId, vitals, engine);

    switch (result.status) {
      case 'set':
        return;

      case 'no-target':
        // Gone between the write and the publish. Their value is kept and the
        // next join publishes it, so nothing is lost by stopping here.
        return;

      case 'invalid-stats':
        // The guard admits only what the engine accepts, so reaching this means
        // the two have drifted apart, which is a mistake in this world's code.
        throw new Error(`Could not publish vitals for ${playerId}: ${result.status}`);

      default: {
        // The same compile-time check as the write above, for this union.
        const unreported: never = result;
        throw new Error(`Unhandled stats result: ${JSON.stringify(unreported)}`);
      }
    }
  },
};

export default world;
