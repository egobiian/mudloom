import type { ICommandDef } from '@mudloom/shared';

import { step } from '../behaviour/movement.ts';

const south: ICommandDef = {
  name: 'south',
  aliases: ['s'],
  description: 'Walk south.',
  usage: 'south',
  category: 'World & movement',
  execute(playerId, _args, engine) {
    step(playerId, 'south', engine);
  },
};

export default south;
