import type { ICommandDef } from '@mudloom/shared';

import { reportMove } from '../behaviour/movement.ts';

const west: ICommandDef = {
  name: 'west',
  aliases: ['w'],
  description: 'Walk west.',
  usage: 'west',
  execute(playerId, _args, engine) {
    const result = engine.movePlayer(playerId, 'west', { announce: true });
    reportMove(playerId, 'west', result, engine);
  },
};

export default west;
