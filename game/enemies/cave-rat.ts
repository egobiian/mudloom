import type { IEnemyDef } from '@mudloom/shared';

// One definition standing for a pair: each rat has its own health and its own
// return, and the world tells them apart by instance id.
const caveRat: IEnemyDef = {
  id: 'cave-rat',
  name: 'Cave Rat',
  room: 'forest-path',
  count: 2,
  description: 'A lean grey rat, nosing through the ruts for whatever the carts let fall.',
  health: 8,
  // combat.ts rolls from half of this, rounded up, so a rat bites for 1 or 2.
  damage: 2,
};

export default caveRat;
