import type { ICommandDef } from '@mudloom/shared';

// Speech, as an ordinary command with no special status. The verb is what makes
// a line speech, which is the whole reason nothing a player types is ever said
// out loud by accident.
const say: ICommandDef = {
  name: 'say',
  description: 'Speak out loud to everyone in the room.',
  usage: 'say <words>',
  category: 'Social',
  execute(playerId, args, engine) {
    // The arguments arrive already split on whitespace, so joining them is what
    // puts the sentence back together.
    const message = args.join(' ');

    // A player standing right here who typed a verb and stopped. That is a
    // mistake they can fix, so they are told.
    if (message === '') {
      engine.sendTo(playerId, {
        type: 'error',
        content: 'Say what? Try: say hello.',
      });
      return;
    }

    const player = engine.getPlayer(playerId);
    const roomId = engine.getPlayerRoomId(playerId);

    // Both answer undefined for someone who disconnected between typing this
    // and it running, which is ordinary rather than exceptional. Nothing is
    // said and nobody is told: there is no one left to answer, and a line
    // arriving under the name of somebody who has already gone would read to
    // the rest of the room as a person still standing in it.
    if (player === undefined || roomId === undefined) {
      return;
    }

    // The timestamp is built here because the engine is chat transport and not
    // a clock: whoever speaks owns when the words happened.
    //
    // broadcastChat reaches the whole room, the speaker included — a player has
    // to see their own words land among everyone else's.
    engine.broadcastChat(roomId, {
      from: player.username,
      message,
      timestamp: Date.now(),
    });
  },
};

export default say;
