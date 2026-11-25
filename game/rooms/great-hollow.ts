import type { IRoomDef } from '@mudloom/shared';

// The end of the deep cave, and of the world as it stands: one exit, back south
// the way it was entered. The ogre's lair, and game/enemies/ogre.ts is the
// creature. Every line of the detail is something it did to the room — the
// floor it wore pacing, the walls it rubbed leaning at its own height, the bed
// it sleeps on, the warmth and the musk of a body that size in a closed space —
// and none of them names it, because the room's enemy list already does: the
// prose is the evidence and the list is the answer, read side by side.
//
// Written to hold while it is gone as well. For the long minutes after somebody
// brings it down, the hollow is still the track, the bed and the warmth it left
// behind, and a player arriving then reads the same lines as a warning about
// what is coming back.
const greatHollow: IRoomDef = {
  id: 'great-hollow',
  name: 'Great Hollow',
  description: 'A vast hollow in the rock, its floor scraped bare and smooth.',
  detail:
    'The walls fall away on every side and the roof goes up out of sight, so ' +
    'that a footstep comes back from a long way off and late. The floor has ' +
    'been worn smooth in a broad track that circles the hollow and ends at a ' +
    'trampled bed of grit and splintered bone against the far wall. Along the ' +
    'track the stone is rubbed to a dull shine at twice the height of a man, ' +
    'as though something leaned there often. The air is warm, which nothing ' +
    'else down here has been, and it carries a thick animal musk that the ' +
    'smell of the passage behind only hinted at.',
  exits: { south: 'bone-passage' },
};

export default greatHollow;
