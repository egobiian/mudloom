import type { IRoomDef } from '@mudloom/shared';

// The room a new player wakes up in, and the hub the rest of the world hangs
// off: north to the tavern, east to the forest path. It declares only what it
// needs: no hooks, because a square somebody wakes up in has nothing to say
// about their arriving that the welcome has not already said.
const townSquare: IRoomDef = {
  id: 'town-square',
  name: 'Town Square',
  start: true,
  // The brief line a client shows beside the room's name.
  description: 'A wide ring of cobblestones around a low stone fountain.',
  // The fuller prose the world's own `look` command prints.
  detail:
    'Cobblestones worn smooth by market days spread out from a low fountain, ' +
    'where water spills over the basin rim in a thin, steady sheet. Empty ' +
    'stalls lean against the surrounding walls, their awnings still sagging ' +
    "with last night's rain. The square keeps the quiet of a place that is " +
    'usually busier than this.',
  exits: { north: 'tavern', east: 'forest-path' },
};

export default townSquare;
