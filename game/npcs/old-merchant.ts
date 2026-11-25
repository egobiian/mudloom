import type { IMerchantDef } from '../behaviour/economy.ts';

// The world's first character: the last trader still setting a stall out in a
// square that used to hold a row of them, and the one place in this world where
// gold turns back into something. He sells what a fight uses up and what wins
// one sooner, and buys back what a player carries out of the cave, which is what
// makes the coin a creature leaves worth picking up.
//
// The trade itself is not here. `list`, `buy` and `sell` are commands, and the
// rules they follow — where he has to be standing, what is charged and paid and
// in which order — are game/behaviour/economy.ts. This file says only who he is
// and what his goods are worth to him, which is the part a creator changes when
// they want a different trader.
const oldMerchant: IMerchantDef = {
  id: 'old-merchant',
  name: 'Old Merchant',
  // Where he stands, declared by him rather than by the square. A room that
  // listed its occupants would be a second place to edit every time one of
  // them moved, and the two would disagree the first time only one was.
  //
  // Also where the trade happens, and read live rather than from this line:
  // economy.ts asks the engine where he is standing now, so a world that walks
  // him somewhere else moves his stall with him.
  room: 'town-square',
  // The brief line beside his name in a list, carrying the weight a room's
  // description carries. It picks him out using something the square already
  // established — the awnings sagging over stalls nobody opened this morning —
  // so a player reads him as part of that square and not as a merchant who
  // could be standing in any town.
  description: 'A thin man behind the only stall whose awning is still up.',
  // The world extending the contract for itself, as a creature's loot table
  // does: the loader takes the fields INPCDef declares and leaves this where it
  // is, so the engine never learns a price exists. On him and not in a table in
  // economy.ts, because what a trader asks is a fact about that trader, and a
  // second one would ask his own.
  //
  // One entry per thing he deals in, by item id. `price` is what he asks for it;
  // he buys back for half of that, rounded down, so selling and buying again
  // always costs a player something. `sells` is whether it is on his trestle at
  // all: the rusty sword is not, because the cave hands those out, but it is
  // still worth something to him, and a player walking in with one is owed a
  // number for it. Anything with no entry here he will not touch.
  prices: [
    // Under three goblins' purses, so a player who lost a fight can afford to
    // go back in with one rather than without.
    { item: 'healing-draught', price: 12, sells: true },
    // A dozen goblins' purses: the first thing in this world that is saved up
    // for rather than stumbled on.
    { item: 'iron-sword', price: 60, sells: true },
    // Old iron to him, worth the metal and not the edge.
    { item: 'rusty-sword', price: 10, sells: false },
  ],
  // No onInteract, and its absence is still the point. The engine reads the
  // conventional greeting key itself and sends the line as speech with his
  // name attached, so a creator's first talking character costs one line of
  // text and no code at all. Trading is not something talking has to do: it
  // has its own verbs, which find him by where he stands, so greeting him stays
  // a greeting.
  //
  // The line points at the trestle, because a player who walked up to the only
  // stall in the square is asking what is on it, and `list` is the word for
  // finding out.
  dialogue: {
    greeting:
      'I set the trestle out at first light, same as always. Draughts for the ' +
      "road and one honest blade; ask and I'll list what's on it, and I pay " +
      "fair for what comes back out of that cave. Take your time; there's no " +
      "queue behind you, and there hasn't been one in a while.",
  },
};

export default oldMerchant;
