import type { IRoomDef } from '@mudloom/shared';

import { completesPeriod, TICK_PULSES } from '../behaviour/rhythm.ts';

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
  // The arrival hook, and it deliberately says none of what detail says.
  // detail is the cave standing there, as true of it empty as occupied,
  // and any player can ask for it again with `look`. This is the few seconds
  // of walking in: eyes that have not adjusted, and ground read by foot
  // before it is read by sight. A description could not hold that — it
  // belongs to one player, once, at the moment they crossed the entrance —
  // and a line that repeated the prose would print the room twice to someone
  // the engine has just handed both its state and its name.
  //
  // Parameters unannotated: the object is declared IRoomDef, so the contract's
  // own signature types them, and playerId is a string and engine an
  // IEngineAPI without this file naming either.
  onEnter(playerId, engine) {
    // narrative, because this is the world speaking rather than the engine
    // reporting on itself. To the arriving player alone — telling the rest of
    // the room that somebody walked in is the engine's job and already done.
    engine.sendTo(playerId, {
      type: 'narrative',
      content:
        'Your eyes are still full of the light outside, and for a few steps ' +
        'the cave is only cold on your face and grit turning under your ' +
        'boots. Then the shape of it settles around you, closer than you had ' +
        'guessed.',
    });
  },

  // The cave beats with the rest of the world, on the tick game/behaviour/
  // declares rather than on a number invented here: a second room wanting to
  // keep time with this one only has to count the same period.
  //
  // Every pulse would be four lines a second scrolling past a player who is
  // standing still, which is how a room stops being a place and becomes a feed.
  // One line every tick is the opposite reading — long enough that a player who
  // waits is rewarded rather than buried, and the sentence lands as something
  // the cave did while they were there.
  onPulse(pulse, engine) {
    if (!completesPeriod(pulse, TICK_PULSES)) {
      return;
    }

    // broadcastToRoom and not sendTo: the water falls whether or not there is
    // anybody to hear it, and this is the room speaking rather than an answer
    // owed to one player. An empty cave broadcasts to nobody, which costs
    // nothing and is exactly right.
    engine.broadcastToRoom('dark-cave', {
      type: 'narrative',
      content:
        'Somewhere past the light a drop lets go, strikes water, and comes ' +
        'back to you a moment later, thinner.',
    });
  },
};

export default darkCave;
