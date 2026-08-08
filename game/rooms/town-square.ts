import type { IRoomDef } from '@mudloom/shared';

// The room a new player wakes up in, and for now the whole of the world.
// It declares only what it needs: no hooks, because nothing runs them yet, and
// no exits, because there is nowhere to walk to until more rooms land.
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
  exits: {},
};

export default townSquare;
