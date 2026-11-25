import type { ICommandDef, IEngineAPI } from '@mudloom/shared';

import { decline, refusePick } from '../behaviour/party.ts';
import type { DeclineResult } from '../behaviour/party.ts';

// Answering an invitation with no. The counterpart of accept, picking the
// invitation the same way, so the same words reach the same one.
const declineCommand: ICommandDef = {
  name: 'decline',
  description: 'Decline an invitation to join a party.',
  usage: 'decline [name]',
  category: 'Party',
  execute(playerId, args, engine) {
    const typed = args.join(' ');
    report(playerId, typed, decline(playerId, typed, engine), engine);
  },
};

function report(playerId: string, typed: string, result: DeclineResult, engine: IEngineAPI): void {
  switch (result.status) {
    case 'declined': {
      const { inviterId, inviterName, inviteeName } = result.invitation;

      engine.sendTo(playerId, {
        type: 'info',
        content: `You decline ${inviterName}'s invitation.`,
      });

      // Told so they are not left waiting on an answer that has already come,
      // and only if there is anyone to tell.
      if (engine.getPlayer(inviterId) !== undefined) {
        engine.sendTo(inviterId, {
          type: 'info',
          content: `${inviteeName} declines your invitation.`,
        });
      }
      return;
    }

    case 'no-player':
      return;

    case 'none-pending':
    case 'not-found':
      refusePick(playerId, typed, result, engine);
      return;

    default: {
      const unreported: never = result;
      throw new Error(`Unhandled decline result: ${JSON.stringify(unreported)}`);
    }
  }
}

export default declineCommand;
