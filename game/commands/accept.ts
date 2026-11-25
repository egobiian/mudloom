import type { ICommandDef, IEngineAPI } from '@mudloom/shared';

import { accept, refusePick } from '../behaviour/party.ts';
import type { AcceptResult } from '../behaviour/party.ts';

// Answering an invitation with yes. Whether it still holds, and what joining
// takes, is game/behaviour/party.ts; this file words the answer.
const acceptCommand: ICommandDef = {
  name: 'accept',
  description: 'Accept an invitation to join a party.',
  // The name is optional because the usual case is answering the line just
  // read, and several standing at once is the exception.
  usage: 'accept [name]',
  category: 'Party',
  execute(playerId, args, engine) {
    const typed = args.join(' ');
    report(playerId, typed, accept(playerId, typed, engine), engine);
  },
};

function report(playerId: string, typed: string, result: AcceptResult, engine: IEngineAPI): void {
  const refuse = (content: string): void => {
    engine.sendTo(playerId, { type: 'error', content });
  };

  switch (result.status) {
    case 'joined':
      // To the whole party, the acceptor included: everyone reads the same line
      // about who is in it now, which is the one thing they all need to know.
      engine.broadcastToGroup(result.group.id, {
        type: 'info',
        content: `${result.acceptor.username} joins the party.`,
      });
      return;

    case 'no-player':
      return;

    case 'none-pending':
    case 'not-found':
      refusePick(playerId, typed, result, engine);
      return;

    case 'already-grouped':
      refuse('You are already in a party. Type leave to leave it first.');
      return;

    case 'inviter-gone':
      refuse(`${result.inviterName} is no longer online, so the invitation no longer stands.`);
      return;

    case 'inviter-not-leader':
      refuse(
        `${result.inviterName} no longer leads their party, so the invitation no longer stands.`,
      );
      return;

    case 'party-full':
      refuse(`${result.inviterName}'s party is already full.`);
      return;

    case 'party-gone':
      refuse(`${result.inviterName}'s party no longer exists.`);
      return;

    case 'party-changed':
      refuse(
        `${result.inviterName}'s party changed before you could join. Ask for a new invitation.`,
      );
      return;

    case 'faulty':
      // Thrown so the engine's command containment logs it and answers the
      // player.
      throw new Error(result.message);

    default: {
      const unreported: never = result;
      throw new Error(`Unhandled accept result: ${JSON.stringify(unreported)}`);
    }
  }
}

export default acceptCommand;
