import type { INPCDef } from '@mudloom/shared';

// The world's first character: the last trader still setting a stall out in a
// square that used to hold a row of them. He sells nothing, because there is no
// trade in this world yet, and he is here anyway — a place is not somewhere a
// player has arrived until somebody is already standing in it.
const oldMerchant: INPCDef = {
  id: 'old-merchant',
  name: 'Old Merchant',
  // Where he stands, declared by him rather than by the square. A room that
  // listed its occupants would be a second place to edit every time one of
  // them moved, and the two would disagree the first time only one was.
  room: 'town-square',
  // The brief line beside his name in a list, carrying the weight a room's
  // description carries. It picks him out using something the square already
  // established — the awnings sagging over stalls nobody opened this morning —
  // so a player reads him as part of that square and not as a merchant who
  // could be standing in any town.
  description: 'A thin man behind the only stall whose awning is still up.',
  // No onInteract, and its absence is the point of this file rather than
  // something left for later. The engine reads the conventional greeting key
  // itself and sends the line as speech with his name attached, so a creator's
  // first talking character costs one line of text and no code at all. Code is
  // what a character needs in order to do something other than talk — hand
  // something over, walk away, refuse to answer — never what it needs in order
  // to be somebody.
  dialogue: {
    greeting:
      'I set the trestle out at first light, same as always. Take your time ' +
      "over it; there's no queue behind you, and there hasn't been one in a " +
      'while.',
  },
};

export default oldMerchant;
