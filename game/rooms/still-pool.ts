import type { IRoomDef } from '@mudloom/shared';

import { completesPeriod, TICK_PULSES } from '../behaviour/rhythm.ts';

// The first room past the light, and where the cave's drip comes down. Southwest
// climbs back to the cave mouth; east leads on into the rock. The marks in the
// silt are true of the room whether or not the crawlers are standing in it, so
// the detail can say them: a player who comes back after the pair has been
// cleared still reads a place something lives.
const stillPool: IRoomDef = {
  id: 'still-pool',
  name: 'Still Pool',
  description: 'A low chamber around a black pool, fed one drop at a time.',
  detail:
    'The slope levels out at the edge of a pool so flat and dark it reads as ' +
    'a hole in the floor until something touches it. The roof comes down low ' +
    'enough to brush with a raised hand, and from a crack in it the water ' +
    'gathers and falls. The stone around the rim is worn into shallow ' +
    'channels, and something with a great many feet has left its marks in the ' +
    'silt along them. To the east the rock opens into a passage that smells ' +
    'faintly of something long dead.',
  exits: { southwest: 'dark-cave', east: 'bone-passage' },

  // The other half of the cave's drip, on the same tick and so on the same beat:
  // a player at the cave mouth hears a drop land somewhere past the light, and a
  // player standing here sees the one it was. Neither room knows the other is
  // speaking. They share a period, which is all rhythm.ts asks of them.
  onPulse(pulse, engine) {
    if (!completesPeriod(pulse, TICK_PULSES)) {
      return;
    }

    // The room speaking, to whoever is in it, for the reason the cave gives.
    engine.broadcastToRoom('still-pool', {
      type: 'narrative',
      content:
        'A drop lets go of the roof and breaks the pool. The rings run out to ' +
        'the rim and are gone, and the water is black and flat again.',
    });
  },
};

export default stillPool;
