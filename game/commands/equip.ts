import type { ICommandDef, IEngineAPI } from '@mudloom/shared';

import { wield } from '../behaviour/equipment.ts';
import type { WieldResult } from '../behaviour/equipment.ts';
import { provoke } from '../behaviour/provoke.ts';

// Taking a weapon in hand. What can be wielded, and what holding it changes, is
// game/behaviour/equipment.ts; this file names the thing and words the answer,
// the way attack names a target and leaves the fight to combat.ts.
const equip: ICommandDef = {
  name: 'equip',
  // A whole word and not a letter, which is the rule every alias in this
  // directory follows: `e` is east's already, and would be taken on nothing but
  // the alphabet's say-so if it were not. `wield` is the word a player reaches
  // for when the thing in question is a blade, and it is declared here so the
  // loader can refuse a second command claiming it.
  aliases: ['wield'],
  description: 'Take up a weapon you are carrying.',
  usage: 'equip <item>',
  category: 'Combat & items',
  execute(playerId, args, engine) {
    // Joined rather than taken as the first word, for the reason `take` joins
    // one: a name is prose the creator wrote, and the parser has already split
    // the line on whitespace.
    const target = args.join(' ');

    // Asking what the command wants, answered as take and drop answer it, with
    // the one weapon this world has as the example.
    if (target === '') {
      engine.sendTo(playerId, {
        type: 'error',
        content: 'Equip what? Try: equip sword.',
      });
      return;
    }

    const result = wield(playerId, target, engine);
    report(playerId, target, result, engine);

    // Last, behind the answer, for the reason take provokes last: the player
    // reads what they did and then what it cost them.
    //
    // Only for a blade that actually came up. Every verb this world provokes on
    // is one that puts the player forward, and a weapon raised in a room where
    // something else lives is that more plainly than a hand going to the floor.
    // A name that missed, a thing that cannot be wielded and a sword already in
    // hand are all a player standing exactly as they were, and unlike take's
    // groping there was no motion in any of them for the room to see. Whether a
    // creature minds is the creature's to say: one that lists no price for
    // `equip` lets it pass, as goblin.ts writes for any verb it does not name.
    if (result.status === 'wielded' || result.status === 'switched') {
      provoke(playerId, engine, 'equip');
    }
  },
};

// Local to this file, as take's and drop's are: this is the only word in the
// world that produces a WieldResult.
function report(
  playerId: string,
  target: string,
  result: WieldResult,
  engine: IEngineAPI,
): void {
  switch (result.status) {
    case 'wielded':
      engine.sendTo(playerId, {
        type: 'narrative',
        // The world's spelling of the name and not the fragment typed, so the
        // player reads back what is now in their hand.
        content: `You take up the ${result.item.name}.`,
      });
      return;

    case 'switched':
      engine.sendTo(playerId, {
        type: 'narrative',
        // Both names, because one hand means the old weapon went somewhere,
        // and a player who was not told would go on believing it was in use.
        // Put away and not dropped: it is still in the pack.
        //
        // Two copies of one thing share a name, so a swap between them is said
        // as one and another: the same name twice would read as a blade put
        // away and taken straight back up.
        content:
          result.previous.name === result.item.name
            ? `You put away one ${result.item.name} and take up another.`
            : `You put away the ${result.previous.name} and take up the ${result.item.name}.`,
      });
      return;

    case 'already-wielding':
      engine.sendTo(playerId, {
        type: 'info',
        // info, as attack answers a fight already under way: nothing went
        // wrong, and nothing changed either.
        content: `You are already wielding the ${result.item.name}.`,
      });
      return;

    case 'not-carried':
      engine.sendTo(playerId, {
        type: 'error',
        content: notHolding(target, result.carried),
      });
      return;

    case 'not-wieldable':
      engine.sendTo(playerId, {
        type: 'error',
        // The item named, so the player knows the word they typed found
        // something and the thing to change is what they reach for.
        content: `The ${result.item.name} is not something you can wield.`,
      });
      return;

    case 'no-player':
      // They disconnected between typing the name and this running. Nothing was
      // raised, and there is nobody left to tell.
      return;

    case 'faulty':
      // Thrown so the engine's command containment logs it and answers the
      // player.
      throw new Error(result.message);

    default: {
      // Unreachable while every member of WieldResult has a case above, and
      // the assignment is what makes the next member added a compile error.
      const unreported: never = result;
      return unreported;
    }
  }
}

// The names of what the player is really holding, so a name that missed is
// answered with the ones that would not have. Written here rather than shared
// with drop's, because the two refusals are about different motions.
function notHolding(target: string, carried: readonly string[]): string {
  if (carried.length === 0) {
    return 'You are not carrying anything to wield.';
  }

  return `You have nothing called '${target}'. You are carrying: ${carried.join(', ')}.`;
}

export default equip;
