import type { ICommandDef } from '@mudloom/shared';

// Leaving the party you are in. The engine does the leaving, the lead passing on
// and the party dissolving when nobody is left; what this file adds is who is
// told what.
const leave: ICommandDef = {
  name: 'leave',
  // No aliases, and that is a decision. `quit` and `exit` already mean leaving
  // the game, and a second word for this one beside them is a second way to
  // type the wrong one.
  description: 'Leave the party you are in.',
  usage: 'leave',
  execute(playerId, _args, engine) {
    const player = engine.getPlayer(playerId);

    if (player === undefined) {
      return;
    }

    // Read before leaving, because afterwards the leaver is in no group and
    // there is nothing left to read the remaining party from.
    const before = engine.getGroup(playerId);
    const result = engine.leaveGroup(playerId);

    switch (result.status) {
      case 'left': {
        engine.sendTo(playerId, { type: 'info', content: 'You leave the party.' });

        if (before === undefined) {
          return;
        }

        // The leaver is out of it now, so this reaches exactly the people
        // staying, and nobody at all if the leaver was the last.
        engine.broadcastToGroup(before.id, {
          type: 'info',
          content: `${player.username} leaves the party.`,
        });

        // The engine hands the lead on by itself; the party is told, because a
        // party that does not know who leads it does not know who may invite.
        const remaining = before.members.find((member) => member.id !== playerId);
        const after = remaining === undefined ? undefined : engine.getGroup(remaining.id);
        const leader = after?.members.find((member) => member.id === after.leaderId);

        if (after !== undefined && leader !== undefined && after.leaderId !== before.leaderId) {
          engine.broadcastToGroup(after.id, {
            type: 'info',
            content: `${leader.username} now leads the party.`,
          });
        }
        return;
      }

      case 'not-grouped':
        engine.sendTo(playerId, { type: 'error', content: 'You are not in a party.' });
        return;

      case 'no-player':
        return;

      default: {
        const unreported: never = result;
        throw new Error(`Unhandled leave result: ${JSON.stringify(unreported)}`);
      }
    }
  },
};

export default leave;
