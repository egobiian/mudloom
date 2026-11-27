import type { ICommandDef } from '@mudloom/shared';

import { step } from '../behaviour/movement.ts';

const north: ICommandDef = {
  name: 'north',
  aliases: ['n'],
  description: 'Walk north.',
  usage: 'north',
  category: 'World & movement',
  execute(playerId, _args, engine) {
    step(playerId, 'north', engine);
  },
};

export default north;
