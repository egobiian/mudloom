import type { ICommandDef } from '@mudloom/shared';

import { isFighting } from '../behaviour/combat.ts';
import { step } from '../behaviour/movement.ts';

// Running from a fight, through any way out. An ordinary step does the leaving,
// so a flight ends the fight and refuses exactly as walking does.
const flee: ICommandDef = {
  name: 'flee',
  description: 'Run from a fight through a random exit.',
  usage: 'flee',
  category: 'Combat & items',
  execute(playerId, _args, engine) {
    const roomId = engine.getPlayerRoomId(playerId);
    const room = roomId === undefined ? undefined : engine.getRoom(roomId);

    // Gone between typing this and it running: nobody left to answer.
    if (room === undefined) {
      return;
    }

    if (!isFighting(playerId, engine)) {
      engine.sendTo(playerId, {
        type: 'error',
        content: 'You are not fighting anything.',
      });
      return;
    }

    const direction = room.exits[Math.floor(Math.random() * room.exits.length)];

    // Undefined only for a room with no exits. The fight goes on, because
    // nothing about it changed.
    if (direction === undefined) {
      engine.sendTo(playerId, {
        type: 'error',
        content: 'There is no way out of here.',
      });
      return;
    }

    // After the step rather than before it, because a refused one means they
    // never got away.
    if (step(playerId, direction, engine).status === 'moved') {
      engine.sendTo(playerId, { type: 'combat', content: `You flee ${direction}.` });
    }
  },
};

export default flee;
