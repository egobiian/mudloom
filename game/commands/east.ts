import type { ICommandDef } from '@mudloom/shared';

import { step } from '../behaviour/movement.ts';

const east: ICommandDef = {
  name: 'east',
  aliases: ['e'],
  description: 'Walk east.',
  usage: 'east',
  category: 'World & movement',
  execute(playerId, _args, engine) {
    step(playerId, 'east', engine);
  },
};

export default east;
