import type { IRoomDef } from '@mudloom/shared';

// The far end of the world as it stands: one exit, back down the slope the
// way it was entered.
const darkCave: IRoomDef = {
  id: 'dark-cave',
  name: 'Dark Cave',
  description: 'A cold opening in the hillside, its far end lost to the dark.',
  detail:
    'The rock takes the daylight within a few strides, and what is left of it ' +
    'picks out damp streaks running down the walls. The air is cold and still ' +
    'and smells of wet stone. Further in, water falls one drop at a time, ' +
    'each one counted back by the echo. The floor slopes down and away, past ' +
    'anything the light reaches.',
  exits: { southwest: 'forest-path' },
};

export default darkCave;
