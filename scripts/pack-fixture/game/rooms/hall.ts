// The room of the world @mudloom/server's readme shows, file for file, so the
// pack check runs the example a creator copies. Change one, change the other.
import type { IRoomDef } from '@mudloom/shared';

const hall: IRoomDef = {
  id: 'hall',
  name: 'Hall',
  description: 'A bare stone hall. Everyone starts here.',
  exits: {},
  start: true,
};

export default hall;
