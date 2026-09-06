import type { IReactive } from '../behaviour/provoke.ts';

// What each verb costs the goblin, as the odds it answers at all. On the
// creature and not in the commands, because these are facts about this goblin:
// something else in some other cave reads the same actions and puts different
// numbers beside them, and neither set is a rule the world holds.
//
// An action missing from this table is worth nothing to it, and a verb this
// world adds later provokes when a line is written here — on the creature that
// has to care about it, rather than by a command deciding on its behalf.
const PROVOCATION: Record<string, number> = {
  // Being looked at is nearly nothing, and not quite nothing: a player standing
  // still and reading a dark room end to end is, from the far side of the
  // light, a face turned this way and not moving.
  look: 0.15,
  // Boots on grit and arms wide, in a place where the only thing that moves is
  // water. Whatever it makes of that, it is not being ignored.
  dance: 0.35,
  // A hand going to the floor of a cave it lives in. More than a dance, which
  // is loud and stays where it is, and less than walking up to speak: the
  // player has bent down and put themselves within reach without ever looking
  // this way. Whether what is being lifted was ever the goblin's is not a
  // question this world answers — it is in here, and so is the goblin.
  take: 0.45,
  // The one that closes the distance: somebody walking up to the edge of the
  // light and putting a voice on it. It answers more often than not, which is
  // as close to a warning as this world gives.
  interact: 0.6,
};

// The world's first enemy, and the reason the cave's floor sloping down and
// away is worth noticing. Nothing can fight it: an enemy is a character a
// client draws as a threat instead of as a shopkeeper, which is the whole of
// what the engine claims about the kind, and it is enough to tell a player
// walking in that the drip is not the only thing down here.
//
// Nothing can fight it and it answers anyway, which is what react below is. The
// field is this world's own, declared in game/behaviour/provoke.ts and called
// from there; the engine loads this file as an IEnemyDef and never learns the
// field is here. It reads an id, a name, a room and a description, hands a
// client a name and a kind, and leaves the rest of the object alone. Extending
// the contract is the world's to do and the world's to carry, and nothing was
// asked of the engine for any of this.
const goblin: IReactive = {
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
  // No damage beside it, and no loot, for the reason the reaction below is
  // neither: what a goblin takes off somebody is a number, and a number guessed
  // at before there are fights is one nobody could check, sitting in this file
  // looking exactly as settled as the one above it. A reaction costs no such
  // number. It is a sentence and a probability, and anybody opening this file
  // can read both and disagree with them.
  health: 20,

  // Parameters unannotated: the object is declared IReactive, so that
  // interface's own signature types them, and playerId is a string, engine an
  // IEngineAPI and action a string without this file naming any of the three.
  //
  // Sometimes, and that is the whole design. A creature that answers every look
  // is a rule, learned in two tries and then played around; one that answers
  // some of them is a creature, and a player who has been come at once reads
  // the same shape differently for the rest of the visit.
  react(playerId, engine, action) {
    const odds = PROVOCATION[action] ?? 0;

    // Silence, and it is an answer: the shape stays where it is. A line
    // reporting that nothing happened would spend a player's attention on the
    // outcome that is supposed to be ordinary, and there are several of those
    // for every one below.
    if (Math.random() >= odds) {
      return;
    }

    // combat, not narrative. The room speaking is the drip; this is the one
    // thing in the cave aimed at the player, and the type is what lets a client
    // set it apart from the prose around it.
    //
    // To the provoker alone. The cave takes the daylight within a few strides,
    // so whatever else is standing in it sees what it saw before — a shape at
    // the edge of the light — and only the person it came at knows how close it
    // got.
    //
    // Nothing lands, and the sentence is careful about that: there is no combat
    // in this engine, so a line claiming a wound would be the one thing in this
    // file the world cannot back up.
    engine.sendTo(playerId, {
      type: 'combat',
      content:
        'The shape comes off the wall low and fast, close enough that you feel ' +
        'the cold it was leaning on, and is back at the edge of the light ' +
        'before the next drop falls.',
    });
  },
};

export default goblin;
