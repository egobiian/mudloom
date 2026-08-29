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
  // The only hook in this world, and it deliberately says none of what detail
  // says. detail is the cave standing there, as true of it empty as occupied,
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
};

export default darkCave;
