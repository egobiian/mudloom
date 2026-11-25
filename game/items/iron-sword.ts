import type { IWeaponDef } from '../behaviour/equipment.ts';

// The world's second blade, and the first a player pays for rather than finds.
// It is the reason the old merchant's trestle is worth walking back to: the
// rusty sword is what the cave hands out, and this is what the cave's takings
// buy.
const ironSword: IWeaponDef = {
  id: 'iron-sword',
  name: 'Iron Sword',
  // The command name and not its alias: `wield` is a promise equip.ts makes
  // and may take back, while `equip` is what the registry keys it by.
  verb: 'equip',
  // One line, as every item's is. Written for where it comes from: a trader's
  // stock in a market town, laid out new on a trestle, so what a player reads
  // is the grinding still on the edge and the seller's mark still on the grip,
  // the opposite of everything the damp has done to the one in the cave.
  description:
    'A plain straight blade with the grinding wheel still bright along its ' +
    'edge, and a twist of red thread on the grip that marks it as stall stock.',
  // No `spawn`, and that is a decision and not an omission. The engine seeds a
  // prototype that declares spawn whenever it has no instance anywhere at boot,
  // so a sword placed that way would be lying in some room on every restart
  // that found nobody owning one. This one exists only once somebody has paid
  // for it: game/behaviour/economy.ts makes it through createItem at the moment
  // of the sale, and until then this file defines a thing nobody holds.
  //
  // A clear step up from the rusty sword's 6 to 10 and not a different kind of
  // fight: the goblin's twenty takes two or three blows instead of two to four.
  // The two ranges overlap, as the rusty sword's overlaps a bare fist's, so
  // what sixty gold buys is an edge in a fight and never the whole of one.
  // Read by game/behaviour/equipment.ts alone, as the rusty sword's range is.
  minDamage: 8,
  maxDamage: 13,
  // No `portable: true`, for the reason the rusty sword gives: the engine reads
  // a missing flag as portable, and writing the default down would be a second
  // place to disagree with the first.
};

export default ironSword;
