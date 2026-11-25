import type { IEngineAPI, SetStatsResult, SetValueResult } from '@mudloom/shared';

import { publishStats } from './progression.ts';
import { GOLD_KEY, readGold } from './purse.ts';

// How a player's gold changes, which is this world's idea and none of the
// engine's. Every change to it goes through changeGold below, whoever makes it
// — a kill paying out, a counter taking coin or giving it back — so the rule
// that a purse never goes below nothing is held in one place and every one of
// them publishes the same list afterwards.
//
// Here and not in game/commands/, for the reason combat.ts is in this directory
// too: the loader expects every file in that one to default-export an
// ICommandDef.
//
// Above progression.ts in the import graph, since a change has to publish the
// stat list built there, and that list reads gold from purse.ts rather than from
// here. Nothing in this world imports this file but what changes gold.

function writeGold(playerId: string, gold: number, engine: IEngineAPI): SetValueResult {
  return engine.setPlayerValue(playerId, GOLD_KEY, gold);
}

// How one engine call ended, as every file in this directory carries its own.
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
      // The key and the shape are this world's own, so neither is anything a
      // player did.
      return {
        status: 'faulty',
        message: `Could not store gold for ${playerId}: ${result.status}`,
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
      // Gone before the publish. The gold is stored and the next join publishes
      // it, so nothing is lost by stopping here.
      return { status: 'gone' };

    case 'invalid-stats':
      // statsFor builds only what the engine accepts, so reaching this means the
      // two have drifted apart, which is a mistake in this world's code.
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

// One member per answer a caller acts on differently.
//
// `insufficient` carries what the player has, because the one who asked for more
// than that is about to tell them so, and a refusal that cannot say how short
// they fell sends them off to type score to find out. Nothing is written for it.
//
// `no-gold` is the player's purse failing the guard, which is no mistake of the
// caller's and nothing the player can fix by trying again; the value is left
// exactly as it is, as a refused grant leaves experience, and the next join is
// what replaces it.
//
// A fault in the publish rides on `changed` rather than replacing it, as it rides
// on grantExperience's `granted`, because by then the gold is stored and the
// player is owed whatever line the caller says about it.
//
// `faulty` alone is this world's own code getting it wrong: a delta that is not a
// whole number of coins, or none at all, or a total past the safe range.
export type ChangeGoldResult =
  | { status: 'changed'; gold: number; fault: string | undefined }
  | { status: 'insufficient'; gold: number }
  | { status: 'no-player' }
  | { status: 'no-gold' }
  | { status: 'faulty'; message: string };

// Adding to one player's gold, or taking from it, by a signed whole number of
// coins. One player and one delta, so that whoever decides who is owed what or
// who owes it calls this once for each and nothing here knows why.
//
// A delta of 0 is refused as faulty rather than answered as a change: a caller
// that asks to move nothing has worked something out wrong, and answering
// `changed` would hide that while costing a publish for nothing. A delta that is
// not a safe integer is refused the same way, since coins only come whole.
//
// Everything that can refuse is checked before anything is written, so a
// refusal leaves the purse as it was. A delta that would take it below zero is
// refused whole rather than clamped at zero: a counter charging five to somebody
// holding three has not been paid three, and saying `changed` would let it hand
// over the goods.
export function changeGold(playerId: string, delta: number, engine: IEngineAPI): ChangeGoldResult {
  if (!Number.isSafeInteger(delta) || delta === 0) {
    return {
      status: 'faulty',
      message: `Could not change gold for ${playerId} by ${delta}: not a non-zero whole number`,
    };
  }

  if (engine.getPlayer(playerId) === undefined) {
    return { status: 'no-player' };
  }

  const before = readGold(playerId, engine);

  if (before === undefined) {
    return { status: 'no-gold' };
  }

  const gold = before + delta;

  if (gold < 0) {
    return { status: 'insufficient', gold: before };
  }

  // Past the safe range the guard would refuse what was written, and the player
  // would read as unreadable from the next join on.
  if (!Number.isSafeInteger(gold)) {
    return {
      status: 'faulty',
      message: `Could not change gold for ${playerId} by ${delta}: the total is out of range`,
    };
  }

  const written = stepAfterWrite(playerId, writeGold(playerId, gold, engine));

  switch (written.status) {
    case 'settled':
      break;

    case 'gone':
      return { status: 'no-player' };

    case 'faulty':
      return written;

    default: {
      const unreported: never = written;
      return { status: 'faulty', message: `Unhandled step: ${JSON.stringify(unreported)}` };
    }
  }

  const published = stepAfterPublish(playerId, publishStats(playerId, engine));

  return {
    status: 'changed',
    gold,
    fault: published.status === 'faulty' ? published.message : undefined,
  };
}

// What a join found, for world.ts to act on, in settleExperience's shape and for
// its reason: `replaced` is its own member because the player carries on the
// same either way, but the creator has to hear that coin was lost.
export type SettleGoldResult =
  | { status: 'settled'; gold: number }
  | { status: 'replaced'; gold: number }
  | { status: 'gone' }
  | { status: 'faulty'; message: string };

// The gold this player enters with, settled as settleExperience settles
// experience. Nothing stored costs no write, since 0 is what it already reads
// as. A value the guard refuses is replaced with 0 here and only here: left in
// place it would refuse every coin earned or spent for as long as the row
// survives, and anywhere but the join the guard refusing one is no licence to
// write over it.
export function settleGold(playerId: string, engine: IEngineAPI): SettleGoldResult {
  const stored = readGold(playerId, engine);

  if (stored !== undefined) {
    return { status: 'settled', gold: stored };
  }

  const step = stepAfterWrite(playerId, writeGold(playerId, 0, engine));

  switch (step.status) {
    case 'settled':
      return { status: 'replaced', gold: 0 };

    case 'gone':
    case 'faulty':
      return step;

    default: {
      const unreported: never = step;
      return { status: 'faulty', message: `Unhandled step: ${JSON.stringify(unreported)}` };
    }
  }
}
