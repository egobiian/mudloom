import type {
  IEngineAPI,
  IWorldDef,
  SetStatsResult,
  SetValueResult,
} from '@mudloom/shared';

import {
  endFight,
  resumeRecovery,
  runCombatRound,
  runDueReturns,
  settleRecoveries,
} from './behaviour/combat.ts';
import { settleGold } from './behaviour/economy.ts';
import { restockFloors } from './behaviour/item-respawn.ts';
import { sweepExpiredLoot } from './behaviour/loot.ts';
import {
  freshVitals,
  levelFor,
  publishStats,
  settleExperience,
} from './behaviour/progression.ts';
import {
  announceDeparture,
  forgetInvitations,
  recordPulse,
  stopFollowing,
  sweepLapsedInvitations,
} from './behaviour/party.ts';
import { completesPeriod, ROUND_PULSES, TICK_PULSES } from './behaviour/rhythm.ts';
import { HEALTH_PER_TICK, readVitals, writeVitals } from './behaviour/vitals.ts';
import type { Vitals } from './behaviour/vitals.ts';

// What this world does about its people as a whole, as opposed to what one room
// does about whoever is standing in it: every body here has vitals, wherever it
// wakes up, and mends on the same tick, wherever it has got to.

// How one attempt on a player's vitals ended, in the three answers its callers
// act on. A fault is carried rather than thrown because they need different
// things from it: a join has one player and raises it at once, while a tick
// still has everybody else to heal and has to hold it until the walk is over.
type VitalsStep =
  | { status: 'settled' }
  | { status: 'gone' }
  | { status: 'faulty'; message: string };

function stepAfterWrite(playerId: string, result: SetValueResult): VitalsStep {
  switch (result.status) {
    case 'set':
      return { status: 'settled' };

    case 'no-target':
      // They disconnected before this reached them, which is ordinary. There is
      // nobody left to set anything up for.
      return { status: 'gone' };

    case 'invalid-key':
    case 'invalid-value':
      // Nothing a player did can produce either: the key and the shape are both
      // this world's own. Reported so the engine's hook containment logs it with
      // the hook's name, where the creator will see it.
      return {
        status: 'faulty',
        message: `Could not store vitals for ${playerId}: ${result.status}`,
      };

    default: {
      // Unreachable while every member has a case above, and the assignment is
      // what turns the next member added to the contract into a compile error
      // here rather than somebody quietly left without health. A fault and not a
      // throw, because this file runs type-stripped and a tick must survive it.
      const unreported: never = result;
      return {
        status: 'faulty',
        message: `Unhandled value result: ${JSON.stringify(unreported)}`,
      };
    }
  }
}

function stepAfterPublish(playerId: string, result: SetStatsResult): VitalsStep {
  switch (result.status) {
    case 'set':
      return { status: 'settled' };

    case 'no-target':
      // Gone before the publish. Their value is kept and the next join publishes
      // it, so nothing is lost by stopping here.
      return { status: 'gone' };

    case 'invalid-stats':
      // The guard admits only what the engine accepts, so reaching this means
      // the two have drifted apart, which is a mistake in this world's code.
      return {
        status: 'faulty',
        message: `Could not publish stats for ${playerId}: ${result.status}`,
      };

    default: {
      // The same compile-time check as the write above, for this union.
      const unreported: never = result;
      return {
        status: 'faulty',
        message: `Unhandled stats result: ${JSON.stringify(unreported)}`,
      };
    }
  }
}

// What this player has earned on entering, and whether finding out cost them an
// unreadable record, or undefined if they left first. A fault is thrown, as
// settleVitals throws one, since a join has one player and nothing to hold it for.
function enterExperience(
  playerId: string,
  engine: IEngineAPI,
): { experience: number; replaced: boolean } | undefined {
  const result = settleExperience(playerId, engine);

  switch (result.status) {
    case 'settled':
      return { experience: result.experience, replaced: false };

    case 'replaced':
      return { experience: result.experience, replaced: true };

    case 'gone':
      return undefined;

    case 'faulty':
      throw new Error(result.message);

    default: {
      const unreported: never = result;
      throw new Error(`Unhandled experience result: ${JSON.stringify(unreported)}`);
    }
  }
}

// The gold this player enters with, in enterExperience's shape and for its
// reasons: whether settling it cost them an unreadable record, or undefined if
// they left first, with a fault thrown at once.
function enterGold(
  playerId: string,
  engine: IEngineAPI,
): { gold: number; replaced: boolean } | undefined {
  const result = settleGold(playerId, engine);

  switch (result.status) {
    case 'settled':
      return { gold: result.gold, replaced: false };

    case 'replaced':
      return { gold: result.gold, replaced: true };

    case 'gone':
      return undefined;

    case 'faulty':
      throw new Error(result.message);

    default: {
      const unreported: never = result;
      throw new Error(`Unhandled gold result: ${JSON.stringify(unreported)}`);
    }
  }
}

// The vitals this player enters with, or undefined if they left before any could
// be settled. A returning player keeps what is stored, wounds included, because
// logging out is not a way to heal. Anything else gets a fresh body: a newcomer
// has nothing stored, and a value the guard refuses is no use to anyone, so
// replacing it is what lets that player carry on instead of having no health for
// as long as the bad row survives.
//
// Fresh at the level they have earned, which for a newcomer is the starting
// values. A replaced body is the one place a ceiling is set without a level-up
// to raise it, so it is set to what the level-ups so far would have made it.
function settleVitals(playerId: string, level: number, engine: IEngineAPI): Vitals | undefined {
  const stored = readVitals(playerId, engine);

  if (stored !== undefined) {
    return stored;
  }

  const fresh = freshVitals(level);
  const step = stepAfterWrite(playerId, writeVitals(playerId, fresh, engine));

  if (step.status === 'faulty') {
    throw new Error(step.message);
  }

  return step.status === 'settled' ? fresh : undefined;
}

// One player's share of a tick. A player with no readable vitals is left alone:
// the guard refusing a value is no licence to invent one, and the next join is
// what replaces it.
//
// Compared after the ceiling is applied rather than checked against it first, so
// the one test covers a body at full health and a number too large for the
// addition to change it. Either way nothing moved, and nothing moved must cost no
// write: a set marks the value for the next autosave, so healing the healthy
// would have an idle world saving every player forever.
function regenerate(playerId: string, engine: IEngineAPI): VitalsStep {
  const vitals = readVitals(playerId, engine);

  if (vitals === undefined) {
    return { status: 'settled' };
  }

  const health = Math.min(vitals.maxHealth, vitals.health + HEALTH_PER_TICK);

  if (health === vitals.health) {
    return { status: 'settled' };
  }

  const healed: Vitals = { health, maxHealth: vitals.maxHealth };
  const written = stepAfterWrite(playerId, writeVitals(playerId, healed, engine));

  if (written.status !== 'settled') {
    return written;
  }

  return stepAfterPublish(playerId, publishStats(playerId, engine));
}

// Silent: the health bar moving is the whole of what a player needs to see,
// and a line every tick for as long as they are hurt would bury everything
// else in their log.
function regenerateEveryone(engine: IEngineAPI): void {
  const faultyIds: string[] = [];
  const messages: string[] = [];

  for (const { id } of engine.getPlayers()) {
    const step = regenerate(id, engine);

    if (step.status === 'faulty') {
      faultyIds.push(id);
      messages.push(step.message);
    }
  }

  // Once and after the walk, so that a mistake showing up on one player costs
  // nobody else their healing and the log gets one line per tick, not one each.
  if (faultyIds.length > 0) {
    throw new Error(
      `Could not regenerate health for ${faultyIds.join(', ')}: ${messages.join('; ')}`,
    );
  }
}

// Runs one of the world's periodic steps and hands back what it threw, so that
// the step after it still gets its beat.
function attempt(run: () => void): string | undefined {
  try {
    run();
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

const world: IWorldDef = {
  onPlayerJoin(playerId, engine) {
    // A new session starts out of any fight. The leave hook has normally ended
    // it already, but a stopping engine can clear a session without running one.
    endFight(playerId, engine);

    // Experience before the body, because a body made fresh is made at the level
    // the experience says.
    const earned = enterExperience(playerId, engine);

    if (earned === undefined) {
      return;
    }

    const vitals = settleVitals(playerId, levelFor(earned.experience), engine);

    if (vitals === undefined) {
      return;
    }

    // Before the publish, so the list a player first sees carries a purse that
    // has been settled.
    const purse = enterGold(playerId, engine);

    if (purse === undefined) {
      return;
    }

    const step = stepAfterPublish(playerId, publishStats(playerId, engine));

    if (step.status === 'faulty') {
      throw new Error(step.message);
    }

    resumeRecovery(playerId, engine);

    // Raised last, once the player is wholly set up, so a replaced record costs
    // them nothing more than the record and the engine's hook containment still
    // logs it with the hook's name. A body replaced at the join goes unreported
    // because a body mends; experience and gold lost do not come back by
    // themselves. Both in the one throw, so losing one hides nothing of the other.
    const replaced = [
      ...(earned.replaced ? [`Replaced unreadable experience for ${playerId} with 0`] : []),
      ...(purse.replaced ? [`Replaced unreadable gold for ${playerId} with 0`] : []),
    ];

    if (replaced.length > 0) {
      throw new Error(replaced.join('; '));
    }
  },

  // The session is over, so whatever it was fighting stops being fought by it,
  // their party hears that they have gone and whatever they had offered or been
  // offered goes with them. A held connection does not reach this until its hold
  // runs out, which is what keeps a closed tab in the fight and in the party.
  onPlayerLeave(playerId, engine) {
    const failures: string[] = [];

    const fightFailure = attempt(() => endFight(playerId, engine));

    if (fightFailure !== undefined) {
      failures.push(fightFailure);
    }

    // Here and not later: the engine takes them out of their party once this
    // hook returns, and after that there is no party left to read.
    const departureFailure = attempt(() => announceDeparture(playerId, engine));

    if (departureFailure !== undefined) {
      failures.push(departureFailure);
    }

    const invitationFailure = attempt(() => forgetInvitations(playerId, engine));

    if (invitationFailure !== undefined) {
      failures.push(invitationFailure);
    }

    // Their following goes too, or it would carry into the next party they join.
    const followFailure = attempt(() => stopFollowing(playerId, engine));

    if (followFailure !== undefined) {
      failures.push(followFailure);
    }

    // Raised once each step has run, so a fight that fails to end costs nobody
    // their goodbye, and the engine's hook containment still logs it.
    if (failures.length > 0) {
      throw new Error(failures.join('; '));
    }
  },

  onPulse(pulse, engine) {
    const failures: string[] = [];

    // Before anything else, and on every beat, because a command run between
    // this pulse and the next stamps an invitation's lapse from it.
    recordPulse(pulse, engine);

    // First, so nobody whose move has landed is still refused a fight this beat.
    const recoveryFailure = attempt(() => settleRecoveries(engine));

    if (recoveryFailure !== undefined) {
      failures.push(recoveryFailure);
    }

    // Every pulse, since a creature's return falls on no period of its own.
    const returnFailure = attempt(() => runDueReturns(pulse, engine));

    if (returnFailure !== undefined) {
      failures.push(returnFailure);
    }

    // Every pulse as well, for the same reason, and its own attempt so a floor
    // that fails to restock costs no creature its return. Where it falls against
    // the loot sweep makes no difference: the sweep never touches what this puts
    // down, and what the sweep clears is loot, which this never counts.
    const restockFailure = attempt(() => restockFloors(pulse, engine));

    if (restockFailure !== undefined) {
      failures.push(restockFailure);
    }

    // Healing before blows, so that somebody defeated on a beat both periods
    // share comes back with exactly what a defeat restores and no tick on top.
    if (completesPeriod(pulse, TICK_PULSES)) {
      const failure = attempt(() => regenerateEveryone(engine));

      if (failure !== undefined) {
        failures.push(failure);
      }

      // Its own attempt, so a floor that fails to clear costs nobody their
      // healing and healing that fails costs no floor its sweep. Ahead of the
      // round or behind it makes no difference: whatever a kill drops this beat
      // is not due for minutes.
      const sweepFailure = attempt(() => sweepExpiredLoot(engine));

      if (sweepFailure !== undefined) {
        failures.push(sweepFailure);
      }
    }

    if (completesPeriod(pulse, ROUND_PULSES)) {
      const failure = attempt(() => runCombatRound(pulse, engine));

      if (failure !== undefined) {
        failures.push(failure);
      }

      // Its own attempt beside the round, so a fight that fails costs no
      // invitation its lapse and the other way round.
      const invitationFailure = attempt(() => sweepLapsedInvitations(pulse, engine));

      if (invitationFailure !== undefined) {
        failures.push(invitationFailure);
      }
    }

    // Raised after each has had its beat, so the engine's hook containment still
    // logs it.
    if (failures.length > 0) {
      throw new Error(failures.join('; '));
    }
  },
};

export default world;
