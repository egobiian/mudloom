import type { ICommandDef, IEngineAPI } from '@mudloom/shared';

import { listWares } from '../behaviour/economy.ts';
import type { IWare, ListResult } from '../behaviour/economy.ts';
import { provoke } from '../behaviour/provoke.ts';
import oldMerchant from '../npcs/old-merchant.ts';

// Reading the merchant's prices. What he deals in and where he has to be
// standing for it is game/behaviour/economy.ts; this file words the answer, the
// way inventory words a pack the engine already holds.
const list: ICommandDef = {
  name: 'list',
  // No aliases, and that is a decision. `l` is a single letter, which this
  // directory refuses on principle, and the word a player reaches for at a
  // stall is this one: `wares` and `prices` are what the answer is about, not
  // what anybody types to ask for it.
  description: 'See what the merchant here sells, what he pays, and your gold.',
  usage: 'list',
  category: 'Character & trade',
  // _args rather than a dropped parameter: list takes none, and the underscore
  // is what says the arguments were considered instead of forgotten.
  execute(playerId, _args, engine) {
    const result = listWares(playerId, engine);
    report(playerId, result, engine);

    // Last, behind the answer, for the reason take provokes last. Only when he
    // was there to ask: asking a stall what it has is walking up to the man
    // behind it, as interact is, while a player told there is nobody to trade
    // with has turned to nobody. The square has no creature in it today, and
    // one that lists no price for `list` lets it pass anyway; the call is here
    // so that a stall set up somewhere less quiet is not the one exception.
    if (result.status === 'listed') {
      provoke(playerId, engine, 'list');
    }
  },
};

// Local to this file, as equip's is: this is the only word in the world that
// produces a ListResult.
function report(playerId: string, result: ListResult, engine: IEngineAPI): void {
  switch (result.status) {
    case 'listed':
      engine.sendTo(playerId, {
        type: 'narrative',
        // One line per ware, as inventory puts one line per instance, with the
        // price beside the name the world spells it with, so what a player reads
        // is what they type to buy it. The purse last, because it is what the
        // prices above it are read against.
        content: [
          ...section(`The ${oldMerchant.name} sells:`, result.selling, (ware) => ware.price),
          ...section(`The ${oldMerchant.name} buys:`, result.buying, (ware) => ware.buysFor),
          describeGold(result.gold),
          'Type buy <item> or sell <item> to trade.',
        ].join('\n'),
      });
      return;

    case 'no-merchant':
      engine.sendTo(playerId, {
        type: 'error',
        content: 'There is nobody here to trade with.',
      });
      return;

    case 'no-player':
      // They disconnected between typing this and it running. Nobody left to
      // tell.
      return;

    default: {
      // Unreachable while every member of ListResult has a case above, and the
      // assignment is what makes the next member added a compile error.
      const unreported: never = result;
      return unreported;
    }
  }
}

// A heading and its lines, or one line saying there are none, so an empty half
// of the list is an answer rather than a heading with nothing under it. The
// amount is handed in rather than read off the ware, because which of its two
// numbers a line shows depends on the half it is in: what he asks under what he
// sells, what he pays under what he buys.
function section(
  heading: string,
  wares: readonly IWare[],
  amount: (ware: IWare) => number,
): string[] {
  if (wares.length === 0) {
    return [`${heading} nothing.`];
  }

  return [heading, ...wares.map((ware) => `- ${ware.name}: ${amount(ware)} gold`)];
}

// Said as score says it, and for its reason: an unreadable purse is not an empty
// one, and a player told they have nothing would believe they had lost it.
function describeGold(gold: number | undefined): string {
  return gold === undefined
    ? 'There is no readable record of your gold.'
    : `You have ${gold} gold.`;
}

export default list;
