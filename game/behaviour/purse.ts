import type { IEngineAPI, JsonValue } from '@mudloom/shared';

// What a player is carrying in coin, read and nothing more. The engine stores a
// number under a key; that it is gold, that it is never below nothing and what
// it buys are this world's.
//
// Here and not in game/commands/, for the reason combat.ts is in this directory
// too: the loader expects every file in that one to default-export an
// ICommandDef.
//
// A file of its own, below progression.ts in the import graph, as vitals.ts is,
// and for vitals.ts's reason. The one stat list is built in progression.ts and
// has to carry gold, so that file reads it from here. Changing gold has to
// publish that list again, so economy.ts, which changes it, imports
// progression.ts. Were the reading in economy.ts with the changing, the two
// files would import each other; split this way, purse.ts imports nothing of
// this world's, progression.ts reads it and economy.ts sits above both.

// Named once for the reason VITALS_KEY is: a value stored under it has to be
// found under it again, by a process that has since restarted.
export const GOLD_KEY = 'gold';

// Checked rather than believed, for the reason isExperience gives: the stored
// value outlives the code that wrote it. A safe integer, because gold only ever
// changes by whole coins, and never below 0, since nobody here can owe any.
export function isGold(value: JsonValue | undefined): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// Read as readExperience reads experience, and for its reasons. Nothing stored
// is 0, a newcomer's purse and the truth about a player saved before this world
// counted coin. A stored value the guard refuses is undefined, because reading
// it as 0 would let the next coin earned write a small number over whatever the
// real one was. A player who is gone also reads as 0, and every caller that acts
// on the number asks getPlayer first, or writes and is told no-target.
export function readGold(playerId: string, engine: IEngineAPI): number | undefined {
  const stored = engine.getPlayerValue(playerId, GOLD_KEY);

  if (stored === undefined) {
    return 0;
  }

  return isGold(stored) ? stored : undefined;
}
