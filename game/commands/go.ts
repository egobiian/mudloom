import type { ICommandDef } from '@mudloom/shared';

import { reportMove } from '../behaviour/movement.ts';

// Movement with the direction as an argument, beside the eight compass files
// that carry theirs in the name. Both spellings are here because players use
// both: `go north` for someone reading the room, `n` for someone who already
// knows the way.
const go: ICommandDef = {
  name: 'go',
  description: 'Walk in the direction you name.',
  usage: 'go <direction>',
  execute(playerId, args, engine) {
    // Joined rather than taken as the first word: IRoomDef.exits is an open
    // record, so a world is free to name an exit `trap door`, and the parser
    // has already split the line on whitespace. Joining is what puts such a
    // name back together and keeps it reachable.
    const direction = args.join(' ');

    // A player who typed a verb and stopped. That never reaches movePlayer —
    // there is no direction to validate — and it is a mistake they can fix, so
    // they are told, the same way `say` answers an empty message.
    if (direction === '') {
      engine.sendTo(playerId, {
        type: 'error',
        content: 'Go where? Try: go north.',
      });
      return;
    }

    const result = engine.movePlayer(playerId, direction, { announce: true });
    reportMove(playerId, direction, result, engine);
  },
};

export default go;
