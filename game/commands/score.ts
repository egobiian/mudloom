import type { ICommandDef } from '@mudloom/shared';

import { readWielded } from '../behaviour/equipment.ts';
import { readVitals } from '../behaviour/vitals.ts';

// Who you are and how you are holding up, in words. A client that can draw a
// bar already has the number, so this is for the one that cannot, and for a
// player who would rather ask in the same column they read everything else in.
const score: ICommandDef = {
  name: 'score',
  // No alias. `s` is south's, and anything longer saves a player a letter or two
  // on a word they type now and then, at the price of a name no other command
  // can claim afterwards.
  description: 'Show your name, health and weapon.',
  usage: 'score',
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
        `\nWielding: ${weapon}`,
    });

    // No provoke, for the reason inventory has none: taking stock of yourself is
    // not a gesture at anybody, and nothing in the room can see it happen.
  },
};

export default score;
