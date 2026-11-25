import type { ICommandDef } from '@mudloom/shared';

import { step } from '../behaviour/movement.ts';

const northeast: ICommandDef = {
  name: 'northeast',
  aliases: ['ne'],
  description: 'Walk northeast.',
  usage: 'northeast',
  category: 'World & movement',
  execute(playerId, _args, engine) {
    step(playerId, 'northeast', engine);
  },
};

export default northeast;
