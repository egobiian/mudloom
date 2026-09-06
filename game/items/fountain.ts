import type { IItemDef } from '@mudloom/shared';

// The square's fountain, promoted from a phrase in the room's prose to
// something a player can name. It exists to be refused: an object nobody can
// pocket is what makes `not-portable` an answer somebody actually meets, rather
// than a branch every take command has to write and no player ever reads.
//
// Worth having on its own terms as well. A room that only lists what can be
// carried away teaches a player that anything with a name is loot, and the
// first fixed thing they meet after that reads as a bug.
const fountain: IItemDef = {
  id: 'fountain',
  name: 'Fountain',
  // Deliberately not the sentence the square already spends on it. The room's
  // detail has the water going over the rim in a sheet; this is the basin
  // itself, close up, the way somebody who walked over and put a hand on it
  // would have it. Two readings of one thing, and neither is the other repeated.
  description:
    'A low ring of grey stone, its rim rubbed pale in the places market hands ' +
    'have rested on it for years.',
  spawn: ['town-square'],
  // The whole point of the file, and the only place in this world the flag is
  // written at all: an item is portable unless it says otherwise, and this one
  // says otherwise. takeItem refuses before it moves anything, so a player who
  // tries is told no and the square is left exactly as it was.
  portable: false,
};

export default fountain;
