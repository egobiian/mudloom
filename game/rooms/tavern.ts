import type { IRoomDef } from '@mudloom/shared';

// One room north of the square, and the only indoor room in the world. Its
// single exit is the way back, so the pair with town-square closes.
const tavern: IRoomDef = {
  id: 'tavern',
  name: 'Tavern',
  description: 'A low-beamed room where a bank of coals keeps the dark off.',
  detail:
    'Benches crowd around tables scarred by decades of set-down tankards, and ' +
    'the coals in the wide hearth have burned down to a steady orange. The ' +
    'air holds woodsmoke, spilled beer and wet wool. Behind the counter a row ' +
    'of clay jugs waits beneath a shelf of pewter cups, and the loudest thing ' +
    'in the room is the fire settling on itself.',
  exits: { south: 'town-square' },
};

export default tavern;
