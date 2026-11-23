import type { ICommandDef } from '@mudloom/shared';

// Leaving: a goodbye, an ended session, and it tears nothing down.
//
// Removing the player from the room, the room:playerLeft broadcast and the
// emptying of the three connection indexes all stay in the session's one
// teardown, which owns them because a dying connection is the one ending that
// cannot be designed away (§8.1). With a live connection the engine closes it
// and the transport's report of that close runs the teardown; a player held
// after losing theirs has no close to report, so the engine runs it directly.
// Unwound here as well, that teardown would then run over a player already
// retired: onLeave twice, room:playerLeft twice, and an index cleared that was
// already empty.
//
// The closure takes a playerId and not a connection for the same reason. A
// command holding one could send as that player or keep it open indefinitely;
// asking for this player's session to end is the whole of what this one can
// do, and what ending one consists of is the engine's to decide, not this
// command's to spell out.
export function createQuit(endSession: (playerId: string) => void): ICommandDef {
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
      // Before the close, and it arrives by contract rather than by luck: a
      // transport delivers what it was handed before it cuts, and delivers in
      // the order it was handed. Without both, a farewell the code claims to
      // send and nobody receives is worse than no farewell — so this line is
      // one of the reasons those two are obligations on a connection and not
      // hopes about whichever library is underneath.
      //
      // Nothing world-flavoured in the line itself, deliberately: what a
      // departure sounds like belongs to whoever wrote the world, and one that
      // wants its own send-off replaces this command with it.
      engine.sendTo(playerId, { type: 'system', content: 'Goodbye.' });

      endSession(playerId);
    },
  };
}
