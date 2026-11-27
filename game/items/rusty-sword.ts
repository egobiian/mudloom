import type { IWeaponDef } from '../behaviour/equipment.ts';
import type { IRespawningItem } from '../behaviour/item-respawn.ts';

// The world's first object, and it is a prototype rather than an object: one
// definition here, and as many swords as the world ever needs — this one on the
// cave floor, another in somebody's hands, both reading off these same lines.
// spawn is what turns the prototype into the first of them.
const rustySword: IWeaponDef & IRespawningItem = {
  id: 'rusty-sword',
  name: 'Rusty Sword',
  verb: 'equip',
  // One line, because that is all an item carries: description is the brief
  // prose a client shows beside the name, and detail belongs to rooms alone.
  // Written for the cave it is found in rather than for swords — the walls run
  // damp and the air smells of wet stone, so the rust is the room's doing, and
  // a player who reads both learns the same thing twice from two directions.
  description:
    'A short blade gone orange to the hilt, its edge notched and its grip ' +
    'wrapped in leather that has cracked apart in the damp.',
  // The cave, which is the far end of the world and the one room a player has
  // to walk past a crouched shape to search. An object anybody could pick up in
  // the square they wake in is scenery; this one costs the walk.
  //
  // Read once, at load, and only for a prototype with no instances yet, so a
  // sword already carried by somebody is not quietly duplicated at every boot.
  // Between boots it is respawnPulses below that keeps the cave stocked.
  spawn: ['dark-cave'],
  // Two minutes at the engine's default rate of four pulses a second, counted
  // from the first pulse the cave floor is found bare. Long enough that the
  // player who took it is out of the cave before the next one lies there, so
  // walking back in is what finds it, not standing still; short enough that the
  // next player down the path finds the cave as the first one did. Read by
  // game/behaviour/item-respawn.ts alone, and only the cave floor counts: a
  // sword in somebody's pack or dropped in the forest does not keep it away.
  respawnPulses: 480,
  // Better than a bare fist and not by much, which is what a blade this far gone
  // has earned: against the bare-handed 4 to 8, the goblin's twenty takes two to
  // four blows instead of three to five. The ranges overlap on purpose, so
  // holding it is an edge in a fight and never the whole of one.
  //
  // Read by game/behaviour/equipment.ts alone. The engine takes the fields
  // IItemDef declares and leaves these where they are, the way it leaves a
  // goblin's reaction.
  minDamage: 6,
  maxDamage: 10,
  // No `portable: true`, and that is a decision rather than an omission. The
  // engine resolves the flag as `portable ?? true`, so writing the default down
  // would restate it in a second place that can disagree with the first, and
  // would leave every future item's author wondering whether the line is load
  // bearing. Left out, the flag means something wherever it does appear: it is
  // only ever written to refuse a take, which is exactly how the fountain
  // beside this file reads.
};

export default rustySword;
