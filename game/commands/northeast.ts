import type { ICommandDef } from '@mudloom/shared';

import { reportMove } from '../behaviour/movement.ts';

const northeast: ICommandDef = {
  name: 'northeast',
  aliases: ['ne'],
  description: 'Walk northeast.',
  usage: 'northeast',
  execute(playerId, _args, engine) {
    const result = engine.movePlayer(playerId, 'northeast', { announce: true });
    reportMove(playerId, 'northeast', result, engine);
  },
};

export default northeast;
