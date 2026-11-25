import { matchByName } from '@mudloom/shared';
import type { ICommandDef, IEngineAPI } from '@mudloom/shared';

import { lower, readWielded } from '../behaviour/equipment.ts';
import type { LowerResult } from '../behaviour/equipment.ts';

// Putting a weapon away, the reverse of `equip`. The blade stays in the pack:
// this empties the hand and nothing else, and `drop` is the word for letting go
// of the thing itself.
const remove: ICommandDef = {
  name: 'remove',
  // A whole word, like every alias in this directory: `r` would claim a letter
  // for one verb on nothing but the alphabet's say-so. `unwield` is the undoing
  // of equip's own alias, and a player who typed one reaches for the other.
  aliases: ['unwield'],
  description: 'Put away the weapon you are wielding.',
  usage: 'remove [item]',
  category: 'Combat & items',
  execute(playerId, args, engine) {
    const target = args.join(' ');

    // A name is optional, because there is one hand and so only one thing this
    // could mean. Given one, it has to be that thing: a player who typed
    // `remove lantern` while holding a sword has a different idea of what is in
    // their hand than the world does, and putting the sword away would act on
    // the world's idea and leave theirs uncorrected.
    if (target !== '') {
      const wielded = readWielded(playerId, engine);

      if (wielded !== undefined && matchByName([wielded.item], target) === undefined) {
        engine.sendTo(playerId, {
          type: 'error',
          content: `You are wielding the ${wielded.item.name}, not '${target}'.`,
        });
        return;
      }
    }

    report(playerId, lower(playerId, engine), engine);

    // No provoke, for the reason drop has none: putting a weapon away is a
    // player giving something up, and a creature that came at them for it would
    // be answering a retreat.
  },
};

function report(playerId: string, result: LowerResult, engine: IEngineAPI): void {
  switch (result.status) {
    case 'lowered':
      engine.sendTo(playerId, {
        type: 'narrative',
        content: `You lower the ${result.item.name}.`,
      });
      return;

    case 'empty-handed':
      engine.sendTo(playerId, {
        type: 'error',
        // error, as drop's empty hands are: they asked for something that could
        // not happen. A stale id has already been repaired by the time this is
        // the answer, so it is true of the hand and not only of the record.
        content: 'You are not wielding anything.',
      });
      return;

    case 'no-player':
      // They disconnected between typing this and it running. Nobody left to
      // answer.
      return;

    case 'faulty':
      // Thrown so the engine's command containment logs it and answers the
      // player.
      throw new Error(result.message);

    default: {
      const unreported: never = result;
      return unreported;
    }
  }
}

export default remove;
