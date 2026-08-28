import type { ICommandDef } from '@mudloom/shared';

import { reportMove } from '../behaviour/movement.ts';

const southwest: ICommandDef = {
  name: 'southwest',
  aliases: ['sw'],
  description: 'Walk southwest.',
  usage: 'southwest',
  execute(playerId, _args, engine) {
    const result = engine.movePlayer(playerId, 'southwest', { announce: true });
    reportMove(playerId, 'southwest', result, engine);
  },
};

export default southwest;
