import type { ICommandDef } from '@mudloom/shared';

import { provoke } from '../behaviour/provoke.ts';

// An emote, and the shortest example of the one thing every world command
// eventually needs: two audiences. The player who typed it reads what they did;
// everyone else in the room reads what they watched. Nothing here is a special
// case — dance is registered by the same loader, resolved by the same parser
// and listed by the same help as say, look and quit.
const dance: ICommandDef = {
  name: 'dance',
  description: 'Dance where you stand, for whoever is watching.',
  usage: 'dance',
  category: 'Social',
  // _args rather than a dropped parameter: dance takes none, and the underscore
  // is what says the arguments were considered instead of forgotten.
  execute(playerId, _args, engine) {
    const player = engine.getPlayer(playerId);
    const roomId = engine.getPlayerRoomId(playerId);
    const room = roomId === undefined ? undefined : engine.getRoom(roomId);

    // Either is undefined for a player who disconnected between typing this and
    // it running, which is ordinary rather than exceptional: there is nobody
    // dancing and nobody left to tell about it.
    if (player === undefined || room === undefined) {
      return;
    }

    // Second person, to one player.
    engine.sendTo(playerId, {
      type: 'narrative',
      content: 'You turn twice on the spot, arms wide, and finish with a low bow.',
    });

    // Third person, to everyone else — and one sendTo each rather than
    // broadcastToRoom, which reaches the whole room including the dancer and
    // would print the watcher's line to the person who just read their own.
    // The occupant list is the one getRoom already handed over, filtered the
    // same way look filters it: "also here" means anyone but you.
    const audience = room.players.filter((occupant) => occupant.id !== playerId);

    for (const occupant of audience) {
      engine.sendTo(occupant.id, {
        type: 'narrative',
        content: `${player.username} turns twice on the spot, arms wide, and bows low.`,
      });
    }

    // Last, after both audiences have read what they did and what they watched:
    // an answer from the room has to arrive behind the thing it is answering.
    //
    // dance provokes because it is the loudest thing this world lets a player
    // do — boots on the floor, arms wide, and a bow at the end of it. Somewhere
    // like the cave, that is a performance in front of whatever is already
    // there, and this command has no opinion about how that lands.
    provoke(playerId, engine, 'dance');
  },
};

export default dance;
