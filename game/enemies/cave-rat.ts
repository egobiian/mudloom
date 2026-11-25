import type { ILootBearer } from '../behaviour/loot.ts';

// One definition standing for a pair: each rat has its own health and its own
// return, and the world tells them apart by instance id.
const caveRat: ILootBearer = {
  id: 'cave-rat',
  name: 'Cave Rat',
  room: 'forest-path',
  count: 2,
  description: 'A lean grey rat, nosing through the ruts for whatever the carts let fall.',
  health: 8,
  // combat.ts rolls from half of this, rounded up, so a rat bites for 1 or 2.
  damage: 2,
  // Rolled for each rat on its own defeat, so the pair is two chances and not
  // one. Long odds, because a rat is two blows and no danger: something it was
  // dragging through the ruts, now and then, and never a reason to hunt them.
  loot: [{ item: 'healing-draught', chance: 1 / 6 }],
};

export default caveRat;
