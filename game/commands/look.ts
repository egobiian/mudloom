import type { ICommandDef } from '@mudloom/shared';

import { provoke } from '../behaviour/provoke.ts';

// The room, as this world tells it. The engine hands over data and stops there
// — there is deliberately no describeRoom on IEngineAPI — so everything below
// is formatting, and it is here to be rewritten until the world reads the way
// its creator wants it to.
const look: ICommandDef = {
  name: 'look',
  aliases: ['l'],
  description: 'Look around the room you are standing in.',
  usage: 'look',
  execute(playerId, _args, engine) {
    const roomId = engine.getPlayerRoomId(playerId);
    const room = roomId === undefined ? undefined : engine.getRoom(roomId);

    // Two ways to arrive here: the player disconnected between typing this and
    // it running, or they are standing in a room the world no longer declares.
    if (room === undefined) {
      engine.sendTo(playerId, {
        type: 'error',
        content: 'You are not standing anywhere this world can describe.',
      });
      return;
    }

    const lines = [room.name];

    // detail is the fuller prose, description the brief line a client shows
    // beside the name. A room that declares only the short one still has to
    // read as somewhere, so it stands in.
    const prose = room.detail ?? room.description;
    if (prose !== undefined) {
      lines.push('', prose);
    }

    lines.push('', room.exits.length > 0 ? `Exits: ${room.exits.join(', ')}` : 'Exits: none');

    // Other occupants means other: whoever typed this already knows they are
    // standing here, and a heading over an empty list says nothing at all.
    const others = room.players.filter((occupant) => occupant.id !== playerId);
    if (others.length > 0) {
      lines.push(`Also here: ${others.map((occupant) => occupant.username).join(', ')}`);
    }

    // narrative, because this is the world speaking rather than the engine
    // reporting on itself.
    engine.sendTo(playerId, { type: 'narrative', content: lines.join('\n') });

    // After the room and not before it: the player reads where they are
    // standing, then what standing there cost them.
    //
    // look provokes because standing still and reading a dark room end to end
    // is, from the far side of the light, a person facing you and not moving.
    // Whether that is worth answering belongs to whatever is doing the looking
    // back — this command only says that it was seen.
    provoke(playerId, engine, 'look');
  },
};

export default look;
