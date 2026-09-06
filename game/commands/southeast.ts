import type { ICommandDef } from '@mudloom/shared';

import { reportMove } from '../behaviour/movement.ts';

const southeast: ICommandDef = {
  name: 'southeast',
  aliases: ['se'],
  description: 'Walk southeast.',
  usage: 'southeast',
  execute(playerId, _args, engine) {
    const result = engine.movePlayer(playerId, 'southeast', { announce: true });
    reportMove(playerId, 'southeast', result, engine);
  },
};

export default southeast;
