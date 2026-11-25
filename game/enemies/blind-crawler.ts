import type { ILootBearer } from '../behaviour/loot.ts';
import type { IExperienceBearer } from '../behaviour/progression.ts';

// The first thing past the goblin, and a pair, as the rats are: two bodies with
// their own health each, told apart by instance id. One crawler is a goblin and
// a half and the step up from the cave mouth. Only the one being fought bites
// back, by combat.ts's rule, so the pair is not a single harder fight but two
// in a row: clearing the room alone means starting the second with whatever
// the first one left, and a group can take one each.
const blindCrawler: ILootBearer & IExperienceBearer = {
  id: 'blind-crawler',
  name: 'Blind Crawler',
  room: 'still-pool',
  count: 2,
  // Written for the pool. The light is gone by here, so what a player makes out
  // is pale against black and the sound of it, and the one detail worth a
  // sentence is that it has never needed eyes to find them.
  description:
    'A long pale body on too many legs, tilting an eyeless head toward every sound.',
  // Half again a goblin's, so one crawler is a few more rounds than the cave
  // mouth asked and the pair is a fight a newcomer should think about.
  health: 30,
  // combat.ts rolls from half of this, rounded up, so a crawler bites for 4 to 8.
  damage: 8,
  // Longer odds than the goblin's, because there are two of them: the pair is
  // two rolls at a quarter, which comes to a little under even odds of at least
  // one draught for clearing the room.
  loot: [{ item: 'healing-draught', chance: 1 / 4 }],
  // A goblin and a half, for something a goblin and a half as hard to put down.
  // The pair is sixty, enough on its own to carry a newcomer from the first
  // level to the second, which is where a player stops learning to fight and
  // starts going deeper for it.
  experience: 30,
  // A few coins each, carried in from the cave mouth on whatever it caught
  // there. It has no use for them, which is why they are still on it.
  gold: 4,
};

export default blindCrawler;
