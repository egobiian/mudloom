import type { ICommandDef } from '@mudloom/shared';

import { reportMove } from '../behaviour/movement.ts';

const north: ICommandDef = {
  name: 'north',
  aliases: ['n'],
  description: 'Walk north.',
  usage: 'north',
  execute(playerId, _args, engine) {
    const result = engine.movePlayer(playerId, 'north', { announce: true });
    reportMove(playerId, 'north', result, engine);
  },
};

export default north;
