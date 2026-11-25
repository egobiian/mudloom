import type { ICommandDef, IEngineAPI } from '@mudloom/shared';

import { buy } from '../behaviour/economy.ts';
import type { BuyResult } from '../behaviour/economy.ts';
import { provoke } from '../behaviour/provoke.ts';
import oldMerchant from '../npcs/old-merchant.ts';

// Buying something off the merchant. What he sells, what it costs and the order
// coin and item change hands in is game/behaviour/economy.ts; this file names
// the thing and words the answer, the way use names a draught and leaves
// drinking it to consumables.ts.
const buyCommand: ICommandDef = {
  name: 'buy',
  // No aliases, and that is a decision. `b` is a single letter, which this
  // directory refuses on principle, and `purchase` is only this word made
  // longer: nobody reaches for it first.
  description: 'Buy something the merchant here sells.',
  usage: 'buy <item>',
  category: 'Character & trade',
  execute(playerId, args, engine) {
    // Joined rather than taken as the first word, for the reason `take` joins
    // one: a name is prose the creator wrote, and the parser has already split
    // the line on whitespace.
    const target = args.join(' ');

    // Asking what the command wants, answered as take and use answer it, with
    // the cheapest thing on the trestle as the example.
    if (target === '') {
      engine.sendTo(playerId, {
        type: 'error',
        content: 'Buy what? Try: buy draught.',
      });
      return;
    }

    const result = buy(playerId, target, engine);
    report(playerId, target, result, engine);

    // Last, behind the answer, as list provokes and for its reason: a player
    // haggling over a trestle has walked up to the man behind it, whatever he
    // said back. Not when there was nobody there to haggle with.
    if (result.status !== 'no-merchant' && result.status !== 'no-player') {
      provoke(playerId, engine, 'buy');
    }
  },
};

// Local to this file, as equip's is: this is the only word in the world that
// produces a BuyResult.
function report(playerId: string, target: string, result: BuyResult, engine: IEngineAPI): void {
  const refuse = (content: string): void => {
    engine.sendTo(playerId, { type: 'error', content });
  };

  switch (result.status) {
    case 'bought':
      engine.sendTo(playerId, {
        type: 'narrative',
        // narrative, as take's line is: something changed hands in the world.
        // The world's spelling of the name, so the player reads back what is now
        // in their pack; the gold stat has already been sent with the charge.
        content: `You buy the ${result.item.name} for ${result.price} gold.`,
      });

      // After the line, because the coin is spent and the item is in the pack
      // whatever went wrong with telling the client, and the player is owed the
      // sentence saying so before the containment's.
      if (result.fault !== undefined) {
        throw new Error(result.fault);
      }
      return;

    case 'refunded':
      // error: nothing they asked for happened. Said outright that the coin is
      // back, since a player who watched their gold go down wants to know it
      // came back up. The fault after the line, for the reason bought's is.
      refuse(
        `The ${result.ware.name} could not be handed over, so your ${result.ware.price} ` +
          `gold is given back. You have ${result.gold} gold.`,
      );
      throw new Error(result.fault);

    case 'not-sold':
      refuse(notSold(target, result.selling));
      return;

    case 'insufficient':
      // Both numbers, so the player knows how far short they are without
      // typing score to find out.
      refuse(
        `The ${result.ware.name} costs ${result.ware.price} gold, and you have ${result.gold}.`,
      );
      return;

    case 'no-gold':
      engine.sendTo(playerId, {
        type: 'narrative',
        // Narrative, as use answers a health it cannot read: asking was no
        // mistake of theirs. Nothing is charged, because a price taken out of a
        // purse nobody can read would be written over whatever the real one was.
        content:
          'There is no readable record of your gold, so you cannot buy the ' +
          `${result.ware.name}.`,
      });
      return;

    case 'no-merchant':
      refuse('There is nobody here to trade with.');
      return;

    case 'no-player':
      // They disconnected between typing the name and this running. Nothing was
      // charged, and there is nobody left to tell.
      return;

    case 'faulty':
      // Thrown so the engine's command containment logs it and answers the
      // player.
      throw new Error(result.message);

    default: {
      // Unreachable while every member of BuyResult has a case above, and the
      // assignment is what makes the next member added a compile error.
      const unreported: never = result;
      return unreported;
    }
  }
}

// The names of what is really for sale, so a name that missed is answered with
// the ones that would not have, as take answers with what is on the floor.
function notSold(target: string, selling: readonly string[]): string {
  if (selling.length === 0) {
    return `The ${oldMerchant.name} has nothing for sale.`;
  }

  return (
    `The ${oldMerchant.name} sells nothing called '${target}'. ` +
    `For sale: ${selling.join(', ')}.`
  );
}

export default buyCommand;
