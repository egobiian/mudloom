import type { IHeralded } from '../behaviour/combat.ts';
import type { ILootBearer } from '../behaviour/loot.ts';
import type { IExperienceBearer } from '../behaviour/progression.ts';
import type { IRespawning } from '../behaviour/respawn.ts';

// The end of the deep cave, and what everything on the way down was pointing
// at: the track worn round the hollow is its pacing, the shine on the walls is
// where it leans, the bed of grit and bone is where it sleeps, and the bones in
// the passage are what it threw out for the ghoul to finish. One of it, and the
// one fight in the world written for more than one player.
//
// Nothing here makes a group stronger. The advantage is combat.ts's targeting
// rule and nothing else: a creature strikes once a round, at one of the players
// fighting it, so a party does not take more blows than a lone player would,
// it shares fewer of them. Against this one the difference is the fight:
//
// - Alone, at level 5 (140 health) with the iron sword (8 to 13, 10.5 on
//   average), its 220 takes about 21 rounds. It strikes on every one of them
//   but the last, about 20 blows at 18 on average, so close to 360 health
//   against a body of 140. A lone player is down by the eighth blow, with the
//   ogre not half spent. Its own club does not change the answer: 10 to 16
//   brings it to about 17 rounds and still close to 290. Draughts can carry a
//   lone player through, nine or ten of them at twelve gold each, which is more
//   than the hundred it carries: the fight can be bought, at a loss.
// - Two at level 5 with iron swords bring it down in about 11 rounds, so it
//   lands about 10 blows, 180 or so between them and 90 or so each, against
//   140 apiece. The blows fall at random, so one of the two can take six or
//   seven, and a draught is what covers that. Three take about 6 blows between
//   them, which is barely a fight for any one of them.
//
// No reaction, unlike the goblin's. It is not something lurking at the edge of
// the light to be startled: it is the room, and the only answer it gives is a
// fight.
const ogre: ILootBearer & IExperienceBearer & IRespawning & IHeralded = {
  id: 'ogre',
  name: 'Ogre',
  room: 'great-hollow',
  // Written for the hollow. The roof is out of sight and the light is gone, so
  // what a player makes out is the bulk of it against the dark and the one
  // thing in its hand, which is also the one thing it leaves behind.
  description:
    'A stooped giant with its head up among the dark, a great yellowed ' +
    'thighbone hanging from one fist.',
  // Nearly five ghouls, for one body: a fight that is long alone even before it
  // hits back, and short enough for a party that nobody's attention wanders.
  health: 220,
  // combat.ts rolls from half of this, rounded up, so the ogre hits for 12 to
  // 24: twice the ghoul at either end, and enough that the low end of a blow is
  // more than a crawler's best.
  damage: 24,
  // Always. The club is what it fights with, and when it falls the club falls
  // with it: no player who brings it down leaves the hollow without the reason
  // they came.
  loot: [{ item: 'thighbone-club', chance: 1 }],
  // More than five ghouls, so the one kill is a level by itself for a lone
  // player who could survive it, and still most of one for each of two.
  experience: 300,
  // The hoard of a thing that has been killing whoever came down here for
  // longer than the ghoul has been eating its leavings. Split between a group,
  // still the best purse in the world for each of them.
  gold: 100,
  // 1200 pulses, five minutes at the engine's default rate, against the one
  // minute every other creature is gone for. Long enough that a party that brought it down has the
  // hollow to themselves while they mend and share out what it left, and a
  // second party arriving behind them finds only the track and the bed.
  returnPulses: 1200,
  // To everyone in the hollow, after the line about who brought it down: the
  // one kill in the world that the room itself answers.
  fallLine:
    'The Ogre comes down full length across its own track, and the whole ' +
    'hollow shudders with it.',
  // In place of the plain line any other creature returns with. The hollow
  // sends footsteps back from a long way off and late, which is the first
  // thing its detail says, and this is the one footstep that matters.
  returnLine:
    "Footfalls come out of the dark, too slow and too heavy for any man's, " +
    'and the Ogre is back in the hollow.',
};

export default ogre;
