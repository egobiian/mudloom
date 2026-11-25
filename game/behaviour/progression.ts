import type {
  IEnemyDef,
  IEngineAPI,
  IStat,
  JsonValue,
  SetStatsResult,
  SetValueResult,
} from '@mudloom/shared';

import { readGold } from './purse.ts';
import { readVitals, STARTING_HEALTH, STARTING_MAX_HEALTH, writeVitals } from './vitals.ts';
import type { Vitals } from './vitals.ts';

// How a player grows, which is this world's idea and none of the engine's. The
// engine stores a number under a key and draws the stats it is handed; that the
// number is experience, that it adds up to a level and that a level makes a body
// harder to put down are all written here.
//
// Here and not in game/commands/, for the reason combat.ts is in this directory
// too: the loader expects every file in that one to default-export an
// ICommandDef.
//
// Above vitals.ts in the import graph and never beside it. A level-up has to
// raise a body's ceiling, so this file reads and writes vitals; the stat list has
// to carry both health and level, so it is built here, the one module that sees
// both. Built in vitals.ts instead, it would need the level from this file while
// this file needs the body from that one, and the two would import each other.
// vitals.ts stays the body and nothing else, knowing nothing of how it grows.
//
// Above purse.ts for the same reason: the list carries gold too, so this file
// reads it, and economy.ts, which changes gold and publishes the list again,
// sits above this one rather than beside it.

// The world extending the contract for itself, as ILootBearer and IReactive do.
// The loader takes the fields IEnemyDef declares and leaves the rest untouched,
// so a creature carries what felling it is worth in its own file and the engine
// never learns experience exists.
//
// On the creature and not in a table here, for loot's reason: what one creature
// is worth is a fact about that creature. combat.ts reads it once at load with
// the creature's health, damage and loot, because by the time anyone is owed it
// the creature is out of every room's list.
export interface IExperienceBearer extends IEnemyDef {
  experience: number;
}

// The level curve, as the experience each level starts at: level 1 at 0, level 2
// at 50 and so on, the last entry being the last level there is. Cumulative, so a
// player's one number is read against it directly and nothing per level has to
// be added up. One table, because the level is derived from it everywhere and
// stored nowhere: two copies of a curve are two answers to "what level am I".
//
// Each step is wider than the one before it, so a level is never the same number
// of goblins twice and the rats a newcomer learns on stop being worth the walk.
const LEVEL_THRESHOLDS: readonly number[] = [
  0, 50, 150, 300, 500, 750, 1050, 1400, 1800, 2250,
];

export const MAX_LEVEL = LEVEL_THRESHOLDS.length;

// What a level adds to a body's ceiling, and to the health inside it. Small
// against the hundred everybody starts with, so a level is a few more blows
// survived and never a different kind of fight.
export const HEALTH_PER_LEVEL = 10;

// Named once for the reason VITALS_KEY is: a value stored under it has to be
// found under it again, by a process that has since restarted.
export const EXPERIENCE_KEY = 'experience';

// Checked rather than believed, for the reason isVitals gives: the stored value
// outlives the code that wrote it. A safe integer, because experience only ever
// grows by whole amounts, and one past the safe range would stop adding up.
export function isExperience(value: JsonValue | undefined): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// Three answers in two shapes. Nothing stored is 0, and believed: a newcomer has
// earned nothing, and so has a player saved before this world counted, which is
// the truth about both rather than a number made up for them. A stored value the
// guard refuses is undefined, as readVitals answers it, because reading it as 0
// would let the next kill write a small number over whatever the real one was.
//
// A player who is gone also reads as 0, since the engine answers nothing for
// them as it does for a key never set. Every caller that acts on the number asks
// getPlayer first, or writes and is told no-target.
export function readExperience(playerId: string, engine: IEngineAPI): number | undefined {
  const stored = engine.getPlayerValue(playerId, EXPERIENCE_KEY);

  if (stored === undefined) {
    return 0;
  }

  return isExperience(stored) ? stored : undefined;
}

function writeExperience(
  playerId: string,
  experience: number,
  engine: IEngineAPI,
): SetValueResult {
  return engine.setPlayerValue(playerId, EXPERIENCE_KEY, experience);
}

// The last level whose threshold this much experience has reached. Found from the
// end, so the answer is the highest one, and never below 1, since the guard
// admits nothing below the first threshold of 0.
export function levelFor(experience: number): number {
  return Math.max(1, LEVEL_THRESHOLDS.findLastIndex((threshold) => experience >= threshold) + 1);
}

// Where the level after this one starts, or undefined at the last level, where
// there is nothing left to count towards. Level n's own threshold is at n - 1, so
// the next one is at n.
export function nextThreshold(level: number): number | undefined {
  return LEVEL_THRESHOLDS[level];
}

// The body a player of this level is given when they have none readable: a
// newcomer's, with every level-up they have earned applied to it the way a
// level-up applies, ceiling and health together. At level 1 it is exactly the
// starting values, so a newcomer is told nothing new.
export function freshVitals(level: number): Vitals {
  const raise = HEALTH_PER_LEVEL * (level - 1);

  return { health: STARTING_HEALTH + raise, maxHealth: STARTING_MAX_HEALTH + raise };
}

// The whole list a player's client is shown, in the one order it is ever shown
// in. Every place that publishes goes through here, because setPlayerStats
// replaces rather than merges: a site building its own list would wipe whatever
// it left out, and the first stat added after it would be missing from it.
//
// Only what can be read is listed. A value the guard refuses leaves its stats
// out rather than in at a made-up number, for the reason score shows no 100/100
// it cannot back: a bar that says something is fine must be true. The experience
// bar fills towards the next level's threshold, and loses its ceiling at the last
// level, where there is no next one to fill towards. Gold has no ceiling at all,
// since there is no amount a purse fills up to.
//
// Every value a required parameter, so a site that forgets one fails to compile
// rather than publishing a list with that stat quietly missing.
export function statsFor(
  vitals: Vitals | undefined,
  experience: number | undefined,
  gold: number | undefined,
): IStat[] {
  const stats: IStat[] = [];

  if (vitals !== undefined) {
    stats.push({ id: 'health', label: 'Health', value: vitals.health, max: vitals.maxHealth });
  }

  if (experience !== undefined) {
    const level = levelFor(experience);
    const next = nextThreshold(level);

    stats.push({ id: 'level', label: 'Level', value: level });
    stats.push(
      next === undefined
        ? { id: 'experience', label: 'Experience', value: experience }
        : { id: 'experience', label: 'Experience', value: experience, max: next },
    );
  }

  if (gold !== undefined) {
    stats.push({ id: 'gold', label: 'Gold', value: gold });
  }

  return stats;
}

// Stats belong to the session and are never stored, so this runs again on every
// join and after every change to any value in it. Read from what is stored
// rather than handed the numbers, so that no site can publish a value it did not
// write.
export function publishStats(playerId: string, engine: IEngineAPI): SetStatsResult {
  return engine.setPlayerStats(
    playerId,
    statsFor(
      readVitals(playerId, engine),
      readExperience(playerId, engine),
      readGold(playerId, engine),
    ),
  );
}

// How one engine call ended, as every file in this directory carries its own.
type Step =
  | { status: 'settled' }
  | { status: 'gone' }
  | { status: 'faulty'; message: string };

function stepAfterWrite(subject: string, result: SetValueResult): Step {
  switch (result.status) {
    case 'set':
      return { status: 'settled' };

    case 'no-target':
      return { status: 'gone' };

    case 'invalid-key':
    case 'invalid-value':
      // The keys and the shapes are this world's own, so neither is anything a
      // player did.
      return { status: 'faulty', message: `Could not store ${subject}: ${result.status}` };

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

// What a join found, for world.ts to act on. `replaced` is its own member and not
// folded into `settled`, because the player carries on the same either way but the
// creator has to hear about it: what was lost is progress, which unlike a wound
// does not come back on its own.
export type SettleExperienceResult =
  | { status: 'settled'; experience: number }
  | { status: 'replaced'; experience: number }
  | { status: 'gone' }
  | { status: 'faulty'; message: string };

// The experience this player enters with. Nothing stored costs no write, since 0
// is what it already reads as. A value the guard refuses is replaced with 0 here,
// as settleVitals replaces a body it cannot read, and for its reason: left in
// place it would refuse every grant for as long as the row survives, and the
// player would earn nothing for the rest of their time here. Only the join
// replaces it; anywhere else an unreadable value is left exactly as it is, since
// the guard refusing one is no licence to write over it.
export function settleExperience(playerId: string, engine: IEngineAPI): SettleExperienceResult {
  const stored = readExperience(playerId, engine);

  if (stored !== undefined) {
    return { status: 'settled', experience: stored };
  }

  const step = stepAfterWrite(
    `experience for ${playerId}`,
    writeExperience(playerId, 0, engine),
  );

  switch (step.status) {
    case 'settled':
      return { status: 'replaced', experience: 0 };

    case 'gone':
    case 'faulty':
      return step;

    default: {
      const unreported: never = step;
      return { status: 'faulty', message: `Unhandled step: ${JSON.stringify(unreported)}` };
    }
  }
}

// One member per answer a caller acts on differently. A fault in the body or the
// publish rides on `granted` rather than replacing it, as it rides on consume's
// `used`, because by then the experience is stored and the player is owed the
// line saying so. Both levels are carried so the caller can tell a level-up, and
// a jump of several, from a grant that crossed nothing.
export type GrantResult =
  | {
      status: 'granted';
      gained: number;
      experience: number;
      previousLevel: number;
      level: number;
      fault: string | undefined;
    }
  | { status: 'no-player' }
  | { status: 'no-experience' }
  | { status: 'no-vitals' }
  | { status: 'faulty'; message: string };

// Adding experience to one player, and whatever levels it carries them across.
// One recipient and one amount, so that whoever decides who is owed what — today
// combat.ts, dividing a kill with splitReward below — calls this once for each
// share and nothing here knows how many there are.
//
// Everything that can refuse is checked before anything is written, so a refusal
// leaves both values as they were and the two can never come to disagree about
// how far this player has come. Several levels crossed at once are all applied in
// the one write, for the same reason.
//
// The raise is added to the body and never fills it: a level-up is a bigger body,
// not a rest, and a player who levels mid-fight is exactly as hurt as before.
export function grantExperience(
  playerId: string,
  amount: number,
  engine: IEngineAPI,
): GrantResult {
  // The caller's mistake rather than the player's: a creature's worth is checked
  // at load, so only this world's own code can hand over something else.
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    return {
      status: 'faulty',
      message: `Could not grant ${amount} experience to ${playerId}: not a positive whole number`,
    };
  }

  if (engine.getPlayer(playerId) === undefined) {
    return { status: 'no-player' };
  }

  const before = readExperience(playerId, engine);

  if (before === undefined) {
    return { status: 'no-experience' };
  }

  const experience = before + amount;

  // Past the safe range the guard would refuse what was written, and the player
  // would read as unreadable from the next join on.
  if (!Number.isSafeInteger(experience)) {
    return {
      status: 'faulty',
      message: `Could not grant ${amount} experience to ${playerId}: the total is out of range`,
    };
  }

  const previousLevel = levelFor(before);
  const level = levelFor(experience);
  let raised: Vitals | undefined;

  if (level > previousLevel) {
    const vitals = readVitals(playerId, engine);

    // A level-up that could not raise the body would leave a level and a ceiling
    // disagreeing for good, so the grant is refused whole instead.
    if (vitals === undefined) {
      return { status: 'no-vitals' };
    }

    const raise = HEALTH_PER_LEVEL * (level - previousLevel);
    raised = { health: vitals.health + raise, maxHealth: vitals.maxHealth + raise };
  }

  const written = stepAfterWrite(
    `experience for ${playerId}`,
    writeExperience(playerId, experience, engine),
  );

  if (written.status === 'gone') {
    return { status: 'no-player' };
  }

  if (written.status === 'faulty') {
    return written;
  }

  // From here the experience is stored, so a fault is carried to the end. The
  // body second, since it is what the experience bought. A body write refused
  // after an experience write accepted takes a mistake in this world's shapes,
  // since both go to the same player in the same synchronous call.
  const body: Step =
    raised === undefined
      ? { status: 'settled' }
      : stepAfterWrite(`vitals for ${playerId}`, writeVitals(playerId, raised, engine));
  const published = stepAfterPublish(playerId, publishStats(playerId, engine));
  const faults = [body, published].flatMap((step) =>
    step.status === 'faulty' ? [step.message] : [],
  );

  return {
    status: 'granted',
    gained: amount,
    experience,
    previousLevel,
    level,
    fault: faults.length > 0 ? faults.join('; ') : undefined,
  };
}

// What one creature is worth, read once at load by combat.ts as it reads health,
// damage and loot. Checked rather than believed, because a creature's file runs
// type-stripped: anything but a positive whole number is worth nothing, as a
// damage combat.ts cannot roll is no damage, so one mistake in a creature's file
// costs that creature its reward and never a kill.
export function experienceOf(enemy: IEnemyDef): number {
  const { experience } = enemy as Partial<IExperienceBearer>;

  return experience !== undefined && Number.isSafeInteger(experience) && experience > 0
    ? experience
    : 0;
}

// One player's part of something shared out.
export interface IShare {
  readonly playerId: string;
  readonly amount: number;
}

// How one whole amount is divided between the players owed it, written for no
// one kind of amount: a kill's experience and its gold are each divided through
// it, one total at a time, and anything else a kill comes to be worth can be
// divided the same way without this changing. The killer is always one of the
// recipients and always the first, whether or not the list handed in names
// them, and a name listed twice is counted once.
//
// Each recipient gets the same whole part, rounded down, and whatever rounding
// down left over goes to the killer. Down, because a share rounded up would pay
// out more than there was; the leftover goes somewhere, because a share rounded
// down and nothing else would pay out less. What is paid therefore adds up to the
// total exactly. The killer is the one it goes to because theirs was the blow
// that made the kill. It is always less than the number of recipients, so it
// only ever tips the killer's share by a little.
//
// A recipient whose part comes to nothing is left off rather than listed at 0, so
// a reward smaller than the group costs those players no write and no line. A
// total that is not a positive whole number shares out nothing: every amount this
// world divides is checked where it is read, so there is nothing to divide.
export function splitReward(
  total: number,
  killerId: string,
  recipientIds: readonly string[],
): IShare[] {
  if (!Number.isSafeInteger(total) || total <= 0) {
    return [];
  }

  const recipients = [...new Set([killerId, ...recipientIds])];
  const part = Math.floor(total / recipients.length);
  const leftover = total - part * recipients.length;

  return recipients.flatMap((playerId) => {
    const amount = playerId === killerId ? part + leftover : part;
    return amount > 0 ? [{ playerId, amount }] : [];
  });
}

// Who shares in a kill made in this room: the killer, then every member of their
// party standing in it, in the order they joined. A member anywhere else was not
// in the fight and is owed nothing, and a player fighting beside the killer
// without being in their party is not on this list at all. A member held for
// reconnection is still in the party and still in their room, so they count.
//
// The room is the caller's, read before the creature leaves the world, since
// where it fell is the one place that decides this. A killer in no party, or with
// no room to read, shares with nobody.
export function rewardRecipients(
  killerId: string,
  roomId: string | undefined,
  engine: IEngineAPI,
): string[] {
  const group = engine.getGroup(killerId);

  if (group === undefined || roomId === undefined) {
    return [killerId];
  }

  return [
    killerId,
    ...group.members
      .filter((member) => member.id !== killerId && engine.getPlayerRoomId(member.id) === roomId)
      .map((member) => member.id),
  ];
}
