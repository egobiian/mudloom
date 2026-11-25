import type { IRoomDef } from '@mudloom/shared';

// The middle of the deep cave: west back to the pool, north into the hollow at
// the end of it. The bones are the hollow's leavings rather than this passage's
// own, which is why they are strewn here and not heaped: whatever is gnawing on
// them carried them this far and no further.
const bonePassage: IRoomDef = {
  id: 'bone-passage',
  name: 'Bone Passage',
  description: 'A crooked passage, its floor littered with cracked bones.',
  detail:
    'The passage bends twice in a few strides and the walls lean in close ' +
    'enough to touch on both sides at once. Bones crunch underfoot at every ' +
    'step, most of them split lengthwise and scraped hollow, and none of them ' +
    'small. The air is heavier here, sour with old meat and the damp of the ' +
    'pool behind. To the north the walls fall back from each other, and ' +
    'beyond them the dark gives no hint of how far it goes.',
  exits: { west: 'still-pool', north: 'great-hollow' },
};

export default bonePassage;
