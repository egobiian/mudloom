import type { IEnemyDef } from '@mudloom/shared';

// The world's first enemy, and the reason the cave's floor sloping down and
// away is worth noticing. Nothing can fight it: an enemy is a character a
// client draws as a threat instead of as a shopkeeper, which is the whole of
// what the engine claims about the kind, and it is enough to tell a player
// walking in that the drip is not the only thing down here.
const goblin: IEnemyDef = {
  id: 'goblin',
  name: 'Goblin',
  room: 'dark-cave',
  // Written for this cave rather than for goblins. The walls run damp and the
  // rock takes the daylight within a few strides, so what a player can actually
  // make out is a size, a posture and the wet — not a face, which is the part
  // the dark is keeping.
  description:
    'A crouched shape at the edge of the light, wet to the shoulder from the wall.',
  // Nothing reads this yet, so it is a statement about the goblin rather than
  // an input: a small body with a small limit, set now so that the day combat
  // arrives it finds a world already declaring what its creatures can take.
  //
  // No damage beside it, for the same reason there is no loot and no reaction.
  // What a goblin does to somebody is a fact about a fight, and there are no
  // fights here — a number guessed at now would be a number nobody could check,
  // sitting in this file looking exactly as settled as the one above it.
  health: 20,
};

export default goblin;
