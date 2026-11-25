import type { IEngineAPI, INPCDef, JsonValue, SetValueResult } from '@mudloom/shared';

import ogre from '../enemies/ogre.ts';
import { changeGold } from './economy.ts';
import { grantExperience } from './progression.ts';

// What a quest is in this world, which is none of the engine's business. The
// engine stores a value under a key and runs a character's onInteract; that the
// value is how far somebody has got with a job, that a kill moves it on and that
// the one who set the job pays for it are all written here.
//
// Here and not in game/commands/, for the reason combat.ts is in this directory
// too: the loader expects every file in that one to default-export an
// ICommandDef.
//
// Below combat.ts in the import graph and never above it. A kill is what moves a
// quest on, so combat.ts calls creditKill below once it knows who shared in one;
// were this file to import combat.ts back, the two would import each other. That
// is why the reward lines further down are written again here rather than taken
// from the functions combat.ts pays a kill with: they are that file's, and
// reaching them would close the loop. Above economy.ts and progression.ts, which
// change gold and experience for anybody who asks, and blind to the giver's own
// file, which imports this one: the giver hands itself over at every call
// instead, so the edge only ever points one way.

// The one quest there is, described once. Its target is the ogre's definition
// read through the import, so the name a player reads in every line about it is
// the one the creature's own file gives it, and a renamed creature is renamed
// here too.
//
// Paid on top of what the kill itself paid, and less than it: the ogre is worth
// 300 experience and 100 gold to whoever brings it down, split across a party,
// and this is what the tavern adds for each of them who took the job. Enough
// that a party member's share and the reward together are most of a level, and
// that the gold covers the draughts the fight is likely to have cost.
export const QUEST = {
  id: 'hollow',
  name: 'The Thing in the Hollow',
  target: ogre.id,
  targetName: ogre.name,
  experience: 200,
  gold: 150,
} as const;

// One value per quest, keyed by its id, so a second quest is a second key and
// never a field squeezed into this one's record. Not blank, which is all the
// engine asks of a key, and named once for the reason EXPERIENCE_KEY is: a value
// stored under it has to be found under it again, by a process that has since
// restarted.
export const QUEST_KEY = `quest:${QUEST.id}`;

// How far one player has got, as the word stored. Nothing stored is the fourth
// stage, not started, and is never written: a player who never spoke to the
// giver costs no row. Each stage is only ever written over the one before it, so
// the order below is the order a player passes through them.
//
// - accepted: they have been given the job.
// - slain: the target fell while they shared in the kill, after accepting.
// - rewarded: they have been paid, and there is nothing left to do.
//
// A plain string rather than an object, because a stage is all there is to
// keep: when the kill happened or who was in the party is nothing this world
// reads back.
const STAGES = ['accepted', 'slain', 'rewarded'] as const;

export type QuestStage = (typeof STAGES)[number];

// Checked rather than believed, for the reason isExperience gives: the stored
// value outlives the code that wrote it.
function isQuestStage(value: JsonValue | undefined): value is QuestStage {
  return typeof value === 'string' && (STAGES as readonly string[]).includes(value);
}

// Where one player stands, in the four answers a caller acts on differently.
//
// `unreadable` is a stored value the guard refuses, and it is kept apart from
// `not-started` on purpose, where readExperience and readGold make the same
// call for their own reasons. Reading it as not started would let the next
// interaction write `accepted` over it, and a player who had already brought the
// ogre down, or been paid for it, would find the job handed to them again with
// their progress gone and nobody told. Unlike a purse, nothing here is replaced
// at the join either: experience left unreadable would refuse every kill for the
// rest of the session, while a quest left unreadable refuses only itself. So it
// stays exactly as it was, every caller says there is no readable record, and
// the creator is told which player it was and what was stored.
export type QuestRead =
  | { status: 'not-started' }
  | { status: 'stage'; stage: QuestStage }
  | { status: 'unreadable'; stored: JsonValue }
  | { status: 'no-player' };

export function readQuest(playerId: string, engine: IEngineAPI): QuestRead {
  // Asked first because a player who is gone answers no value at all, which
  // would otherwise read as a player who never started.
  if (engine.getPlayer(playerId) === undefined) {
    return { status: 'no-player' };
  }

  const stored = engine.getPlayerValue(playerId, QUEST_KEY);

  if (stored === undefined) {
    return { status: 'not-started' };
  }

  return isQuestStage(stored) ? { status: 'stage', stage: stored } : { status: 'unreadable', stored };
}

// How one step of a quest ended. A fault is carried rather than thrown, as it is
// in every file in this directory, so that the one calling holds it to the end
// and raises it once: a kill still owes everybody else their credit, and an
// interaction still owes the player its answer.
export type QuestStep = { status: 'settled' } | { status: 'faulty'; message: string };

type WriteStep = { status: 'settled' } | { status: 'gone' } | { status: 'faulty'; message: string };

function writeStage(playerId: string, stage: QuestStage, engine: IEngineAPI): WriteStep {
  const result: SetValueResult = engine.setPlayerValue(playerId, QUEST_KEY, stage);

  switch (result.status) {
    case 'set':
      return { status: 'settled' };

    case 'no-target':
      return { status: 'gone' };

    case 'invalid-key':
    case 'invalid-value':
      // The key and the stage are both this world's own, so neither is anything
      // a player did.
      return {
        status: 'faulty',
        message: `Could not store ${QUEST_KEY} as ${stage} for ${playerId}: ${result.status}`,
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

function unreadableFault(playerId: string, stored: JsonValue): string {
  return `Unreadable ${QUEST_KEY} for ${playerId}: ${JSON.stringify(stored)}, left as it is`;
}

// ── The kill ──────────────────────────────────────────

// Credit for one creature falling, called by combat.ts with the definition it was
// made from and the players who shared in the kill: the killer and the members of
// their party standing beside them, the rule rewardRecipients already holds for
// experience and gold, so the players credited are exactly the players paid.
// Anything but the target is no business of this quest's and costs nothing.
//
// Only a player at `accepted` moves on. One who has not taken the job up gets no
// credit, so the giver's offer is the start of the quest and not a formality to
// be cashed in after the fact; one already at `slain` or `rewarded` has nothing
// further to earn from it, however many times the ogre comes back. Each credited
// player is told on their own, since nobody else's job moved, and as narrative,
// since it is the world remarking on what was just done rather than a part of
// the fight.
//
// Called after the kill is paid, so these are the last lines of it, behind what
// it was worth.
export function creditKill(
  protoId: string,
  recipientIds: readonly string[],
  engine: IEngineAPI,
): QuestStep {
  if (protoId !== QUEST.target) {
    return { status: 'settled' };
  }

  const faults: string[] = [];

  // Deduplicated, since the list a kill is shared out across names the killer
  // first and nothing promises they are not named again, and one player must
  // be told once.
  for (const playerId of new Set(recipientIds)) {
    const read = readQuest(playerId, engine);

    if (read.status === 'unreadable') {
      faults.push(unreadableFault(playerId, read.stored));
      continue;
    }

    if (read.status !== 'stage' || read.stage !== 'accepted') {
      continue;
    }

    const written = writeStage(playerId, 'slain', engine);

    if (written.status === 'faulty') {
      faults.push(written.message);
      continue;
    }

    if (written.status === 'settled') {
      engine.sendTo(playerId, {
        type: 'narrative',
        content:
          `The ${QUEST.targetName} will trouble the cave no longer. ` +
          'The tavern will want to hear it from you.',
      });
    }
  }

  return faults.length > 0
    ? { status: 'faulty', message: faults.join('; ') }
    : { status: 'settled' };
}

// ── The giver ─────────────────────────────────────────

// The world extending the contract for itself, as IMerchantDef does: the loader
// takes the fields INPCDef declares and leaves these alone, so the engine never
// learns a quest exists. On the giver and not in this file, because what they
// say is a fact about who they are, and a second giver would say it their own
// way. Declared here because two files have to agree about the shape: the one
// that writes the lines and this one, which chooses between them.
export interface IQuestGiverDef extends INPCDef {
  questLines: IQuestLines;
}

// One line for every answer a player can get, so nobody who walks up is ever met
// with silence.
export interface IQuestLines {
  // To a player with no record, who has the job from this moment: speaking to
  // the giver takes it up, so the offer is worded as given rather than asked.
  readonly offer: string;
  // At `accepted`: the job stands and the target is still standing.
  readonly waiting: string;
  // At `slain`, in the moment of being paid, ahead of the lines saying what.
  readonly paying: string;
  // At `rewarded`: the job is done and paid, and so is this conversation.
  readonly done: string;
  // A record that cannot be read, or a stage this world could not write. The
  // giver will not guess at which it was, and says so.
  readonly confused: string;
}

// The giver speaking, the way the engine sends a greeting: as dialogue, with the
// name the world gave them, so a client draws it as speech.
function speak(giver: IQuestGiverDef, playerId: string, line: string, engine: IEngineAPI): void {
  engine.sendTo(playerId, { type: 'dialogue', content: line, from: giver.name });
}

// Everything that happens when a player addresses the giver, for the giver's own
// onInteract to call with itself. The giver is handed in rather than imported,
// for the reason the top of this file gives.
export function answerQuestGiver(
  giver: IQuestGiverDef,
  playerId: string,
  engine: IEngineAPI,
): QuestStep {
  const read = readQuest(playerId, engine);
  const lines = giver.questLines;

  switch (read.status) {
    case 'no-player':
      // Gone between typing the name and this running. Nobody is left to answer.
      return { status: 'settled' };

    case 'unreadable':
      speak(giver, playerId, lines.confused, engine);
      return { status: 'faulty', message: unreadableFault(playerId, read.stored) };

    case 'not-started':
      return offer(giver, playerId, engine);

    case 'stage':
      switch (read.stage) {
        case 'accepted':
          speak(giver, playerId, lines.waiting, engine);
          return { status: 'settled' };

        case 'slain':
          return claim(giver, playerId, engine);

        case 'rewarded':
          speak(giver, playerId, lines.done, engine);
          return { status: 'settled' };

        default: {
          const unreported: never = read.stage;
          return { status: 'faulty', message: `Unhandled quest stage: ${String(unreported)}` };
        }
      }

    default: {
      const unreported: never = read;
      return { status: 'faulty', message: `Unhandled quest read: ${JSON.stringify(unreported)}` };
    }
  }
}

// Offered and accepted in one step. The stage is written before the offer is
// spoken, so the player is never told they have a job this world did not record.
function offer(giver: IQuestGiverDef, playerId: string, engine: IEngineAPI): QuestStep {
  const written = writeStage(playerId, 'accepted', engine);

  switch (written.status) {
    case 'settled':
      speak(giver, playerId, giver.questLines.offer, engine);
      return { status: 'settled' };

    case 'gone':
      return { status: 'settled' };

    case 'faulty':
      speak(giver, playerId, giver.questLines.confused, engine);
      return written;

    default: {
      const unreported: never = written;
      return { status: 'faulty', message: `Unhandled step: ${JSON.stringify(unreported)}` };
    }
  }
}

// Paying out, in the one order that makes a second claim impossible: `rewarded`
// is written first, and only once it has been accepted is anything paid. Every
// later interaction, in this session or after a reconnect or a restart, reads
// that stage and is thanked and nothing more. The other order would leave a
// window in which the reward was in the purse and the stage still said `slain`,
// and a save landing in it, or a write refused there, would pay the job twice.
//
// The price of this order is the opposite failure: a payment refused after the
// stage was written is lost, not owed. Only a value somebody set by hand, or a
// mistake in this world's code, gets there, since the join settles experience and
// gold before anybody can type a word; so it is the one this world chooses to
// risk, and the fault names the player and what went unpaid, so the creator can
// put it right by hand.
//
// Experience first and gold after it, as a kill pays, so the player reads what
// they learned and then what they found, with any level between the two.
function claim(giver: IQuestGiverDef, playerId: string, engine: IEngineAPI): QuestStep {
  const written = writeStage(playerId, 'rewarded', engine);

  switch (written.status) {
    case 'settled':
      break;

    case 'gone':
      return { status: 'settled' };

    case 'faulty':
      speak(giver, playerId, giver.questLines.confused, engine);
      return written;

    default: {
      const unreported: never = written;
      return { status: 'faulty', message: `Unhandled step: ${JSON.stringify(unreported)}` };
    }
  }

  speak(giver, playerId, giver.questLines.paying, engine);

  const faults = [payExperience(playerId, engine), payGold(playerId, engine)].flatMap((step) =>
    step.status === 'faulty' ? [step.message] : [],
  );

  return faults.length > 0
    ? { status: 'faulty', message: faults.join('; ') }
    : { status: 'settled' };
}

// The reward's experience paid and said, in the words and the message type a kill
// is paid in: one gain is one sentence wherever it came from, so a client that
// sets gains apart sets this one apart with them. To the player alone, since what
// somebody earned is nobody else's to read.
function payExperience(playerId: string, engine: IEngineAPI): QuestStep {
  const result = grantExperience(playerId, QUEST.experience, engine);

  switch (result.status) {
    case 'granted':
      engine.sendTo(playerId, {
        type: 'combat',
        content: `You gain ${result.gained} experience.`,
      });

      if (result.level > result.previousLevel) {
        engine.sendTo(playerId, {
          type: 'combat',
          content: `You reach level ${result.level}.`,
        });
      }

      return result.fault === undefined
        ? { status: 'settled' }
        : { status: 'faulty', message: result.fault };

    case 'no-player':
      // Gone between the stage being written and this. The stage stands, so the
      // reward is lost with them, and the creator is told.
      return {
        status: 'faulty',
        message: `${QUEST_KEY} rewarded for ${playerId} but ${QUEST.experience} experience went unpaid: no-player`,
      };

    case 'no-experience':
    case 'no-vitals':
      return {
        status: 'faulty',
        message: `${QUEST_KEY} rewarded for ${playerId} but ${QUEST.experience} experience went unpaid: ${result.status}`,
      };

    case 'faulty':
      return {
        status: 'faulty',
        message: `${QUEST_KEY} rewarded for ${playerId} but experience went unpaid: ${result.message}`,
      };

    default: {
      const unreported: never = result;
      return {
        status: 'faulty',
        message: `Unhandled grant result: ${JSON.stringify(unreported)}`,
      };
    }
  }
}

// The reward's gold paid and said, for the reasons experience is.
function payGold(playerId: string, engine: IEngineAPI): QuestStep {
  const result = changeGold(playerId, QUEST.gold, engine);

  switch (result.status) {
    case 'changed':
      engine.sendTo(playerId, {
        type: 'combat',
        content: `You gain ${QUEST.gold} gold.`,
      });

      return result.fault === undefined
        ? { status: 'settled' }
        : { status: 'faulty', message: result.fault };

    case 'no-player':
    case 'no-gold':
    // Adding a positive amount cannot take a purse below zero, so reaching this
    // is a mistake in this world's code, and the reward is lost all the same.
    case 'insufficient':
      return {
        status: 'faulty',
        message: `${QUEST_KEY} rewarded for ${playerId} but ${QUEST.gold} gold went unpaid: ${result.status}`,
      };

    case 'faulty':
      return {
        status: 'faulty',
        message: `${QUEST_KEY} rewarded for ${playerId} but gold went unpaid: ${result.message}`,
      };

    default: {
      const unreported: never = result;
      return {
        status: 'faulty',
        message: `Unhandled gold result: ${JSON.stringify(unreported)}`,
      };
    }
  }
}

// ── The quest command ─────────────────────────────────

// A stage in words, for `quest`. Not started is left to the command, which knows
// who gives the job and where they stand.
export function describeStage(stage: QuestStage): string {
  switch (stage) {
    case 'accepted':
      return `Taken up. The ${QUEST.targetName} still holds the hollow at the bottom of the cave.`;

    case 'slain':
      return `The ${QUEST.targetName} is dead. Go back to the tavern and say so.`;

    case 'rewarded':
      return `Done. The ${QUEST.targetName} is dead and you have been paid for it.`;

    default: {
      const unreported: never = stage;
      return `Unhandled quest stage: ${String(unreported)}`;
    }
  }
}
