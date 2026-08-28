import type { IRoomDef } from '@mudloom/shared';

// The junction of the world: west returns to the square, northeast climbs to
// the cave. The diagonal is deliberate — the compass runs to eight, and a
// world that only ever walks four leaves half of it untravelled.
const forestPath: IRoomDef = {
  id: 'forest-path',
  name: 'Forest Path',
  description: 'A rutted track between pines, climbing away from the town.',
  detail:
    'The cobbles give out a few paces in and the track becomes packed earth, ' +
    'cut through by cartwheels and set hard again by the sun. Pines stand ' +
    'close on both sides, tall enough that the light comes down green and ' +
    'thin. Water runs over stone somewhere off the path, never quite in view. ' +
    'The ruts bend northeast, toward ground that rises and darkens.',
  exits: { west: 'town-square', northeast: 'dark-cave' },
};

export default forestPath;
