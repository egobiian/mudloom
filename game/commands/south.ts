import type { ICommandDef } from '@mudloom/shared';

import { reportMove } from '../behaviour/movement.ts';

const south: ICommandDef = {
  name: 'south',
  aliases: ['s'],
  description: 'Walk south.',
  usage: 'south',
  execute(playerId, _args, engine) {
    const result = engine.movePlayer(playerId, 'south', { announce: true });
    reportMove(playerId, 'south', result, engine);
  },
};

export default south;
