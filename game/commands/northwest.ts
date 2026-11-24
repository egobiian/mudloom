import type { ICommandDef } from '@mudloom/shared';

import { step } from '../behaviour/movement.ts';

const northwest: ICommandDef = {
  name: 'northwest',
  aliases: ['nw'],
  description: 'Walk northwest.',
  usage: 'northwest',
  execute(playerId, _args, engine) {
    step(playerId, 'northwest', engine);
  },
};

export default northwest;
