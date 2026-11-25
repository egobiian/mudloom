import type { ICommandDef } from '@mudloom/shared';

import { readWielded } from '../behaviour/equipment.ts';
import { levelFor, nextThreshold, readExperience } from '../behaviour/progression.ts';
import { readGold } from '../behaviour/purse.ts';
import { readVitals } from '../behaviour/vitals.ts';

// Who you are and how you are holding up, in words. A client that can draw a
// bar already has the number, so this is for the one that cannot, and for a
// player who would rather ask in the same column they read everything else in.
// The level line, read through the same table the stats are drawn from so the
// words and the bar never disagree. Towards the next threshold while there is
// one, and only the total at the last level, where nothing is left to count
// towards. An unreadable record says so on its own line rather than ending the
// answer: health was readable, and a player asking how they are holding up is
// owed that much, but a level made up from nothing is not something to be told.
function describeLevel(experience: number | undefined): string {
  if (experience === undefined) {
    return 'Level: no readable record';
  }

  const level = levelFor(experience);
  const next = nextThreshold(level);

  return next === undefined
    ? `Level: ${level} (${experience} experience)`
    : `Level: ${level} (${experience}/${next} experience)`;
}

// The gold line, read through the reader the stat is published from, and for
// the level line's reason an unreadable purse says so rather than reading as 0:
// a player told they have nothing would believe they had lost it.
function describeGold(gold: number | undefined): string {
  return gold === undefined ? 'Gold: no readable record' : `Gold: ${gold}`;
}

const score: ICommandDef = {
  name: 'score',
  // No alias. `s` is south's, and anything longer saves a player a letter or two
  // on a word they type now and then, at the price of a name no other command
  // can claim afterwards.
  description: 'Show your name, health, level, gold and weapon.',
  usage: 'score',
  category: 'Character & trade',
  // _args rather than a dropped parameter: score takes none, and the underscore
  // is what says the arguments were considered instead of forgotten.
  execute(playerId, _args, engine) {
    const player = engine.getPlayer(playerId);

    // A player who disconnected between typing the word and it running. There
    // is nobody to answer, so nothing is said.
    if (player === undefined) {
      return;
    }

    const vitals = readVitals(playerId, engine);

    // Present with nothing readable, which takes a join hook that failed or a
    // stored value that stopped passing the guard. Narrative, since asking was
    // no mistake of theirs, and no numbers: a made-up 100/100 would tell somebody
    // they are fine on the strength of nothing at all.
    if (vitals === undefined) {
      engine.sendTo(playerId, {
        type: 'narrative',
        content: 'There is no readable record of your health.',
      });
      return;
    }

    // Through readWielded, so a blade that is no longer in the pack reads as
    // the empty hand a fight would treat it as, and the two never disagree.
    // Said either way, since an empty hand is an answer and a missing line
    // would look like something forgotten.
    const wielded = readWielded(playerId, engine);
    const weapon = wielded === undefined ? 'nothing' : wielded.item.name;

    engine.sendTo(playerId, {
      type: 'narrative',
      content:
        `${player.username}\nHealth: ${vitals.health}/${vitals.maxHealth}` +
        `\n${describeLevel(readExperience(playerId, engine))}` +
        `\n${describeGold(readGold(playerId, engine))}` +
        `\nWielding: ${weapon}`,
    });

    // No provoke, for the reason inventory has none: taking stock of yourself is
    // not a gesture at anybody, and nothing in the room can see it happen.
  },
};

export default score;
