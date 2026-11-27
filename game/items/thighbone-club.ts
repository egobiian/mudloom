import type { IWeaponDef } from '../behaviour/equipment.ts';

// The world's third weapon, and the first that is neither found lying about nor
// bought: the ogre's own, swung at whoever comes into the hollow and left
// behind every time it falls. It is the reason the end of the deep cave is
// worth reaching, and a player who has one has been there.
const thighboneClub: IWeaponDef = {
  id: 'thighbone-club',
  name: 'Thighbone Club',
  // `equip`, for the reason the iron sword gives: the command name, never an
  // alias that could be dropped from under the button.
  verb: 'equip',
  // One line, as every item's is. Written for where it comes from: a bone off
  // the bed against the hollow's far wall, of something bigger than anything
  // else in the world, held for years in a fist bigger than a player's. What a
  // player reads is the size of it, and that it was somebody's before.
  description:
    'A yellowed thighbone as long as your arm and as thick as your calf, worn ' +
    'glassy at one end by a far bigger grip than yours.',
  // No `spawn`, and that is a decision and not an omission. The engine seeds a
  // prototype that declares spawn whenever it has no instance anywhere at boot,
  // so a club placed that way would be lying in some room on every restart that
  // found nobody owning one, and the ogre would have nothing to give up. It is
  // made only by game/behaviour/loot.ts, through createItem, the moment the ogre
  // falls, and until then this file defines a thing nobody holds.
  //
  // Not on the merchant's price list, so he neither stocks it nor buys it:
  // anything with no entry there he will not touch. What the hollow gives is
  // carried, never cashed in.
  //
  // A clear step up from the iron sword's 8 to 13, and still not a different
  // kind of fight: the ghoul's forty-five takes three to five blows instead of
  // four to six. The ranges overlap, as every weapon's here overlaps the one
  // before it, so what the hollow pays is an edge and never the whole of one.
  // Read by game/behaviour/equipment.ts alone, as every weapon's range is.
  minDamage: 10,
  maxDamage: 16,
  // No `portable: true`, for the reason the rusty sword gives: the engine reads
  // a missing flag as portable, and writing the default down would be a second
  // place to disagree with the first.
};

export default thighboneClub;
