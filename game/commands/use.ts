import type { ICommandDef, IEngineAPI } from '@mudloom/shared';

import { consume } from '../behaviour/consumables.ts';
import type { UseResult } from '../behaviour/consumables.ts';

// Spending something the player is carrying. What can be used, what using it
// does and when the thing is gone afterwards is game/behaviour/consumables.ts;
// this file names the thing and words the answer, the way equip names a blade
// and leaves holding it to equipment.ts.
const use: ICommandDef = {
  name: 'use',
  // No aliases, and that is a decision. `u` is a single letter, which this
  // directory refuses on principle. `drink` is the word for the one consumable
  // this world has, and would be wrong the day it has a second that is eaten or
  // read: an alias is a promise about every item the command will ever take,
  // and this one could only keep it about one.
  description: 'Use up something you are carrying.',
  usage: 'use <item>',
  category: 'Combat & items',
  execute(playerId, args, engine) {
    // Joined rather than taken as the first word, for the reason `take` joins
    // one: a name is prose the creator wrote, and the parser has already split
    // the line on whitespace.
    const target = args.join(' ');

    // Asking what the command wants, answered as take and equip answer it, with
    // the one consumable this world has as the example.
    if (target === '') {
      engine.sendTo(playerId, {
        type: 'error',
        content: 'Use what? Try: use draught.',
      });
      return;
    }

    report(playerId, target, consume(playerId, target, engine), engine);

    // No provoke, and it is written down rather than left to look forgotten.
    // Every verb this world provokes on is one that puts the player forward:
    // a look held too long, a dance, walking up to something, a hand going to
    // the floor, a blade coming up. Stopping to mend is the other kind, the
    // kind score and inventory are: a player turned in on themselves, reaching
    // for nothing in the room and toward nobody in it. And a draught is
    // reached for in a fight more than anywhere, where a creature that came at
    // somebody for it would make the one thing that helps there a trap.
  },
};

// Local to this file, as equip's is: this is the only word in the world that
// produces a UseResult.
function report(
  playerId: string,
  target: string,
  result: UseResult,
  engine: IEngineAPI,
): void {
  switch (result.status) {
    case 'used':
      engine.sendTo(playerId, {
        type: 'narrative',
        // Both the amount and where it left them: the amount is what the item
        // did, and the total is what a client without a bar has no other way
        // to read. The world's spelling of the name, as everywhere, so the
        // player reads back what they spent.
        content:
          `You use up the ${result.item.name} and recover ${result.restored} health. ` +
          `Health: ${result.vitals.health}/${result.vitals.maxHealth}.`,
      });

      // After the line, because the health is stored and the item is spent
      // whatever went wrong with telling the client or clearing the pack, and
      // the player is owed the sentence saying so before the containment's.
      if (result.fault !== undefined) {
        throw new Error(result.fault);
      }
      return;

    case 'not-carried':
      engine.sendTo(playerId, {
        type: 'error',
        content: notHolding(target, result.carried),
      });
      return;

    case 'not-usable':
      engine.sendTo(playerId, {
        type: 'error',
        // The item named, so the player knows the word they typed found
        // something and the thing to change is what they reach for. A wielded
        // sword lands here like one in the pack: being held does not make a
        // thing any more spendable.
        content: `The ${result.item.name} is not something you can use.`,
      });
      return;

    case 'full-health':
      engine.sendTo(playerId, {
        type: 'info',
        // info, as equip answers a blade already in hand: nothing went wrong,
        // and nothing changed. That it is kept is said outright, since a player
        // who has just been refused wants to know they did not lose it.
        content: `You are already at full health, so you keep the ${result.item.name}.`,
      });
      return;

    case 'player-down':
      engine.sendTo(playerId, {
        type: 'error',
        content: `You are in no state to use the ${result.item.name} just now.`,
      });
      return;

    case 'no-vitals':
      engine.sendTo(playerId, {
        type: 'narrative',
        // Narrative, as score answers the same missing record: asking was no
        // mistake of theirs. No numbers, and the item kept, because mending a
        // health nobody can read would be writing one over it.
        content:
          `There is no readable record of your health for the ${result.item.name} ` +
          'to mend, so you keep it.',
      });
      return;

    case 'no-player':
      // They disconnected between typing the name and this running. Nobody
      // left to tell.
      return;

    case 'faulty':
      // Thrown so the engine's command containment logs it and answers the
      // player. Nothing was spent: a fault this early is one the effect never
      // got past.
      throw new Error(result.message);

    default: {
      // Unreachable while every member of UseResult has a case above, and
      // the assignment is what makes the next member added a compile error.
      const unreported: never = result;
      return unreported;
    }
  }
}

// The names of what the player is really holding, so a name that missed is
// answered with the ones that would not have. Written here rather than shared
// with equip's, because the two refusals are about different motions.
function notHolding(target: string, carried: readonly string[]): string {
  if (carried.length === 0) {
    return 'You are not carrying anything to use.';
  }

  return `You have nothing called '${target}'. You are carrying: ${carried.join(', ')}.`;
}

export default use;
