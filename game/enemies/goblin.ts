import type { ILootBearer } from '../behaviour/loot.ts';
import type { IExperienceBearer } from '../behaviour/progression.ts';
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
// away is worth noticing. To the engine an enemy is a character a client draws
// as a threat instead of as a shopkeeper, and that is the whole of what it
// claims about the kind. Fighting it is this world's own rule, written in
// game/behaviour/combat.ts.
//
// It also answers what a player does near it, fight or no fight, which is what
// react below is. The field is this world's own, declared in
// game/behaviour/provoke.ts and called from there; the engine loads this file
// as an IEnemyDef and never learns the field is here. It reads an id, a name, a
// room and a description, hands a client a name and a kind, and leaves the rest
// of the object alone. Extending the contract is the world's to do and the
// world's to carry, and nothing was asked of the engine for any of this.
const goblin: IReactive & ILootBearer & IExperienceBearer = {
  id: 'goblin',
  name: 'Goblin',
  room: 'dark-cave',
  // Written for this cave rather than for goblins. The walls run damp and the
  // rock takes the daylight within a few strides, so what a player can actually
  // make out is a size, a posture and the wet — not a face, which is the part
  // the dark is keeping.
  description:
    'A crouched shape at the edge of the light, wet to the shoulder from the wall.',
  // A small body with a small limit: a few rounds for one player, and fewer for
  // two. Where it starts each run, since what it has left is never stored.
  health: 20,
  // The most one blow can take. combat.ts rolls from half of this, rounded up,
  // so a goblin hits for 3 to 6.
  damage: 6,
  // What falls when it does, rolled by game/behaviour/loot.ts on each defeat
  // and gone from the floor again a few minutes later. Even odds on a draught,
  // so a player who came out of the fight hurt has a fair chance of something
  // to mend it with, and no promise of one.
  loot: [{ item: 'healing-draught', chance: 1 / 2 }],
  // Four rats' worth, for something that hits back three times as hard and has
  // to be gone looking for in the dark. Read by combat.ts with the rest of its
  // definition and handed out by game/behaviour/progression.ts.
  experience: 20,
  // Five rats' coin, a little more than its experience is worth in rats: it has
  // been keeping what it finds in the dark for longer than any rat has lived, and
  // split between two or three it still comes to a coin or more each.
  gold: 5,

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
    // Nothing lands, and the sentence is careful about that: a reaction writes
    // no health, so a line claiming a wound would be the one thing in this file
    // the world cannot back up.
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
