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
  category: 'World & movement',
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

    // Names throughout the lists below, never descriptions. A name is what the
    // player types back — `take` and `interact` both want one — and two
    // instances of one prototype share theirs, so a list of names repeats a
    // word where a list of descriptions would repeat a paragraph on every
    // glance. The prose above is where this world spends its sentences; the
    // closer reading a description exists for is `consider`, which takes one
    // of these names and reads that one thing back.

    // Other occupants means other: whoever typed this already knows they are
    // standing here, and a heading over an empty list says nothing at all.
    // The world's own people share the line with the players, because it
    // answers one question — who is here with you — and the answer does not
    // turn on whether a person or a file is behind the name. What does turn on
    // it, which verb reaches whom, is taught by `interact` itself the first
    // time a username misses, more cheaply than by sorting company into
    // columns here.
    const others = room.players.filter((occupant) => occupant.id !== playerId);
    const company = [
      ...others.map((occupant) => occupant.username),
      ...room.npcs.map((npc) => npc.name),
    ];
    if (company.length > 0) {
      lines.push(`Also here: ${company.join(', ')}`);
    }

    // Enemies are told apart, and the label is a warning rather than a
    // heading. kind exists so a client can draw a threat differently from a
    // shopkeeper, and prose owes a reader the same distinction a screen gives
    // them in colour — folded into the line above, the goblin would read as
    // company. Beware claims nothing about what the creature will do; whether
    // it does anything at all is its own file's business. It says only that
    // the world put this one in enemies/ and meant it.
    if (room.enemies.length > 0) {
      lines.push(`Beware: ${room.enemies.map((enemy) => enemy.name).join(', ')}`);
    }

    // Last of the lists: what can come at you outranks what lies still. The
    // label is `Items:` and not a word for a floor, because the state says
    // these things are in the room and never where in it — the sword is on
    // the ground and the fountain very much is not, so `lying` or `standing`
    // would each be wrong about one of them. It is also what an arrival over
    // telnet prints, so a player reads one vocabulary walking in and looking
    // again.
    if (room.items.length > 0) {
      lines.push(`Items: ${room.items.map((item) => item.name).join(', ')}`);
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
