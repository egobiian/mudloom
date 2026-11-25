import type { ICommandDef } from '@mudloom/shared';

import { step } from '../behaviour/movement.ts';

const west: ICommandDef = {
  name: 'west',
  aliases: ['w'],
  description: 'Walk west.',
  usage: 'west',
  category: 'World & movement',
  execute(playerId, _args, engine) {
    step(playerId, 'west', engine);
  },
};

export default west;
