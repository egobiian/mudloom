import type { ICommandDef } from '@mudloom/shared';

import { reportMove } from '../behaviour/movement.ts';

const east: ICommandDef = {
  name: 'east',
  aliases: ['e'],
  description: 'Walk east.',
  usage: 'east',
  execute(playerId, _args, engine) {
    const result = engine.movePlayer(playerId, 'east', { announce: true });
    reportMove(playerId, 'east', result, engine);
  },
};

export default east;
