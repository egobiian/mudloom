import type { ICommandDef, IEngineAPI } from '@mudloom/shared';

import { sell } from '../behaviour/economy.ts';
import type { SellResult } from '../behaviour/economy.ts';
import { provoke } from '../behaviour/provoke.ts';
import oldMerchant from '../npcs/old-merchant.ts';

// Selling something to the merchant, the reverse of `buy`. What he takes, what
// he pays and the order item and coin change hands in is
// game/behaviour/economy.ts; this file names the thing and words the answer.
const sellCommand: ICommandDef = {
  name: 'sell',
  // No aliases, for the reason buy has none: a single letter is refused on
  // principle, and there is no second word for this a player types first.
  description: 'Sell something you are carrying to the merchant here.',
  usage: 'sell <item>',
  category: 'Character & trade',
  execute(playerId, args, engine) {
    // Joined rather than taken as the first word, for the reason `take` joins
    // one: a name is prose the creator wrote, and the parser has already split
    // the line on whitespace.
    const target = args.join(' ');

    // Asking what the command wants, answered as drop answers it, with the
    // blade a player brings back from the cave as the example.
    if (target === '') {
      engine.sendTo(playerId, {
        type: 'error',
        content: 'Sell what? Try: sell sword.',
      });
      return;
    }

    const result = sell(playerId, target, engine);
    report(playerId, target, result, engine);

    // Last, behind the answer, as buy provokes and for its reason.
    if (result.status !== 'no-merchant' && result.status !== 'no-player') {
      provoke(playerId, engine, 'sell');
    }
  },
};

// Local to this file, as equip's is: this is the only word in the world that
// produces a SellResult.
function report(playerId: string, target: string, result: SellResult, engine: IEngineAPI): void {
  const refuse = (content: string): void => {
    engine.sendTo(playerId, { type: 'error', content });
  };

  switch (result.status) {
    case 'sold':
      engine.sendTo(playerId, {
        type: 'narrative',
        // narrative, as buy's line is. The world's spelling of the name, so the
        // player reads back what they gave up; the gold stat has already been
        // sent with the payment.
        content: `You sell the ${result.item.name} for ${result.price} gold.`,
      });

      // After the line, because the item is gone and the coin is paid whatever
      // went wrong with telling the client.
      if (result.fault !== undefined) {
        throw new Error(result.fault);
      }
      return;

    case 'restored':
      // error: nothing they asked for happened. Said outright that the thing is
      // back, since a player who watched it leave their pack wants to know it
      // came back. The fault after the line, for the reason sold's is.
      refuse(`The sale of the ${result.item.name} fell through, and it is back in your pack.`);
      throw new Error(result.fault);

    case 'not-carried':
      refuse(notHolding(target, result.carried));
      return;

    case 'not-wanted':
      // The item named, so the player knows the word they typed found
      // something and the thing to change is what they offer.
      refuse(`The ${oldMerchant.name} will not buy the ${result.item.name}.`);
      return;

    case 'wielded':
      // Told how to get past it, since the refusal is about the hand and not
      // the blade: put away, it sells like anything else.
      refuse(
        `You are wielding the ${result.item.name}. ` +
          'Type remove to put it away before you sell it.',
      );
      return;

    case 'no-gold':
      engine.sendTo(playerId, {
        type: 'narrative',
        // Narrative, as buy answers the same missing record: asking was no
        // mistake of theirs. The item kept, because paying into a purse nobody
        // can read would be writing a number over whatever the real one was.
        content: `There is no readable record of your gold, so you keep the ${result.item.name}.`,
      });
      return;

    case 'no-merchant':
      refuse('There is nobody here to trade with.');
      return;

    case 'no-player':
      // They disconnected between typing the name and this running. Nothing was
      // taken, and there is nobody left to tell.
      return;

    case 'faulty':
      // Thrown so the engine's command containment logs it and answers the
      // player.
      throw new Error(result.message);

    default: {
      // Unreachable while every member of SellResult has a case above, and the
      // assignment is what makes the next member added a compile error.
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
    return 'You are not carrying anything to sell.';
  }

  return `You have nothing called '${target}'. You are carrying: ${carried.join(', ')}.`;
}

export default sellCommand;
