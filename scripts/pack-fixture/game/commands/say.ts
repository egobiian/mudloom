// The command of the world @mudloom/server's readme shows, file for file, so the
// pack check runs the example a creator copies. Change one, change the other.
import type { ICommandDef } from '@mudloom/shared';

const say: ICommandDef = {
  name: 'say',
  description: 'Speak to everyone in the room.',
  usage: 'say <words>',
  execute(playerId, args, engine) {
    const player = engine.getPlayer(playerId);
    const roomId = engine.getPlayerRoomId(playerId);
    if (player === undefined || roomId === undefined) return;
    engine.broadcastChat(roomId, { from: player.username, message: args.join(' '), timestamp: Date.now() });
  },
};

export default say;
