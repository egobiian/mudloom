import type { ICommandDef } from '@mudloom/shared';

// Leaving: a goodbye and a closed socket, and it tears nothing down.
//
// Removing the player from the room, the room:playerLeft broadcast and the
// emptying of the three connection indexes all stay in the disconnect handler,
// which owns them because a dying connection is the one ending that cannot be
// designed away (§8.1). Unwound here as well, closing the socket would then run
// that handler over a player already retired: onLeave twice, room:playerLeft
// twice, and an index cleared that was already empty.
//
// The closure takes a playerId and not a socket for the same reason. A command
// holding a socket could emit as that player, join it to a room or leave it
// open; closing it is the whole of what this one is allowed to do.
export function createQuit(disconnect: (playerId: string) => void): ICommandDef {
  return {
    name: 'quit',
    // The three ways people write this, and the plainest case for aliases
    // being declared rather than derived: neither word is a prefix or an
    // abbreviation of `quit`, so nothing but this line could make them reach
    // it (§6.4).
    aliases: ['exit', 'logout'],
    description: 'Leave the world and close your session.',
    usage: 'quit',
    execute(playerId, _args, engine) {
      // Before the disconnect, and verified to arrive rather than assumed: the
      // two race, and a farewell the code claims to send and nobody receives is
      // worse than no farewell. This packet is written to the transport before
      // the close is asked for, and engine.io's close waits on a non-empty
      // write buffer to drain before it shuts the transport down, so the
      // message is already ahead of the close in one ordered stream. Checked
      // against a real client on both transports, websocket and long polling.
      //
      // Nothing world-flavoured in the line itself, deliberately: what a
      // departure sounds like belongs to whoever wrote the world, and one that
      // wants its own send-off replaces this command with it.
      engine.sendTo(playerId, { type: 'system', content: 'Goodbye.' });

      disconnect(playerId);
    },
  };
}
