import type { IRoomDef } from '@mudloom/shared';

// The end of the deep cave, and of the world as it stands: one exit, back south
// the way it was entered. Empty for now, and written so that it does not read
// empty. Every line of the detail is something its occupant did to the room —
// the floor it wore, the walls it rubbed, the bones it threw out to the passage
// — and none of them names what that is, because a player who has walked this
// far should be asking the question rather than reading the answer.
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
