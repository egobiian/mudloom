import type { ICommandDef } from '@mudloom/shared';

import { step } from '../behaviour/movement.ts';

const southwest: ICommandDef = {
  name: 'southwest',
  aliases: ['sw'],
  description: 'Walk southwest.',
  usage: 'southwest',
  execute(playerId, _args, engine) {
    step(playerId, 'southwest', engine);
  },
};

export default southwest;
