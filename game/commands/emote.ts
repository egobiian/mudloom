import type { ICommandDef } from '@mudloom/shared';

// An action the player writes themselves. dance is one emote the world
// authored; this is any emote at all, in the player's own words.
const emote: ICommandDef = {
  name: 'emote',
  description: 'Act out something in your own words, for the room to see.',
  usage: 'emote <action>',
  category: 'Social',
  execute(playerId, args, engine) {
    const player = engine.getPlayer(playerId);

    if (player === undefined) {
      return;
    }

    const action = args.join(' ');

    if (action === '') {
      engine.sendTo(playerId, {
        type: 'error',
        content: 'Emote what? Try: emote waves.',
      });
      return;
    }

    const roomId = engine.getPlayerRoomId(playerId);

    // A player in no room has nobody to perform for.
    if (roomId === undefined) {
      return;
    }

    // broadcastToRoom, the actor included, which is the opposite of dance and
    // on purpose: an emote reads as one third-person line, the same for
    // everyone, so the actor sees exactly what the room saw them do.
    engine.broadcastToRoom(roomId, {
      type: 'narrative',
      content: `${player.username} ${action}`,
    });
  },
};

export default emote;
