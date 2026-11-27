import type { ICommandDef } from '@mudloom/shared';

import { step } from '../behaviour/movement.ts';

const southeast: ICommandDef = {
  name: 'southeast',
  aliases: ['se'],
  description: 'Walk southeast.',
  usage: 'southeast',
  category: 'World & movement',
  execute(playerId, _args, engine) {
    step(playerId, 'southeast', engine);
  },
};

export default southeast;
