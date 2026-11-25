import type { ILootBearer } from '../behaviour/loot.ts';
import type { IExperienceBearer } from '../behaviour/progression.ts';

// The last thing standing between a player and the hollow, alone because it
// will not share what it is eating. The bones in its passage are what it
// carries out of the hollow and picks clean, so it lives on the leavings of
// whatever lives past it, and that is the whole of its place in the zone: the
// hardest fight so far, and a warning about the next one.
const ghoul: ILootBearer & IExperienceBearer = {
  id: 'ghoul',
  name: 'Ghoul',
  room: 'bone-passage',
  // Written for the passage. The walls are close enough to touch on both sides
  // and the floor is bones, so it is crouched where a player has to walk and
  // doing what the room says something does here.
  description:
    'A gaunt grey shape hunched across the passage, working at a split bone with its teeth.',
  // More than two goblins, for one creature: a long fight alone, and the first
  // one in the world a player might want company for.
  health: 45,
  // combat.ts rolls from half of this, rounded up, so a ghoul hits for 6 to 12.
  damage: 12,
  // Better odds than a crawler's, because there is one of it and the fight is
  // longer: a third, so a player who comes out of it hurt has something to hope
  // for and no promise.
  loot: [{ item: 'healing-draught', chance: 1 / 3 }],
  // Nearly the pair of crawlers together, for a single body that hits half again
  // as hard as either of them and has to be stood in front of for longer.
  experience: 55,
  // What has fallen out of the hollow's leavings over the years and been kept,
  // the most anything in the world carries so far. Split between a group it is
  // still worth the walk.
  gold: 8,
};

export default ghoul;
