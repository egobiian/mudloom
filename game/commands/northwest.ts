import type { ICommandDef } from '@mudloom/shared';

import { reportMove } from '../behaviour/movement.ts';

const northwest: ICommandDef = {
  name: 'northwest',
  aliases: ['nw'],
  description: 'Walk northwest.',
  usage: 'northwest',
  execute(playerId, _args, engine) {
    const result = engine.movePlayer(playerId, 'northwest', { announce: true });
    reportMove(playerId, 'northwest', result, engine);
  },
};

export default northwest;
