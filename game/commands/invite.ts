import type { ICommandDef, IEngineAPI } from '@mudloom/shared';

import { invite, MAX_PARTY_SIZE } from '../behaviour/party.ts';
import type { InviteResult } from '../behaviour/party.ts';

// Asking somebody to travel together. Who may be asked and by whom is
// game/behaviour/party.ts; this file names the person and words the answer.
const inviteCommand: ICommandDef = {
  name: 'invite',
  description: 'Invite another player to join your party.',
  usage: 'invite <name>',
  category: 'Party',
  execute(playerId, args, engine) {
    // Joined because a name is whatever the player chose, and the parser has
    // already split the line on whitespace.
    const typed = args.join(' ');

    if (typed === '') {
      engine.sendTo(playerId, {
        type: 'error',
        content: 'Invite whom? Try: invite <name>.',
      });
      return;
    }

    report(playerId, typed, invite(playerId, typed, engine), engine);
  },
};

function report(playerId: string, typed: string, result: InviteResult, engine: IEngineAPI): void {
  const refuse = (content: string): void => {
    engine.sendTo(playerId, { type: 'error', content });
  };

  switch (result.status) {
    case 'invited':
      // info on both sides: a party is the players arranging themselves, not
      // anything happening in the world.
      engine.sendTo(playerId, {
        type: 'info',
        content: `You invite ${result.invitee.username} to join your party.`,
      });
      // The invitee may be anywhere, so the line says how to answer rather
      // than leaving them to find out.
      engine.sendTo(result.invitee.id, {
        type: 'info',
        content:
          `${result.inviter.username} invites you to join their party. ` +
          'Type accept or decline.',
      });
      return;

    case 'no-player':
      // They disconnected between typing this and it running.
      return;

    case 'not-online':
      // Pointed at who rather than listing everyone here: on a busy server the
      // list would bury the one line that matters.
      refuse(`Nobody online answers to '${typed}'. Type who to see who is.`);
      return;

    case 'self':
      refuse('You cannot invite yourself.');
      return;

    case 'already-grouped':
      refuse(
        result.yours
          ? `${result.invitee.username} is already in your party.`
          : `${result.invitee.username} is already in a party.`,
      );
      return;

    case 'not-leader':
      refuse(`Only the party's leader can invite. ${result.leader} leads your party.`);
      return;

    case 'party-full':
      refuse(`Your party already has ${MAX_PARTY_SIZE} members, the most it can hold.`);
      return;

    case 'already-invited':
      refuse(`You have already invited ${result.invitee.username}. That invitation still stands.`);
      return;

    default: {
      const unreported: never = result;
      throw new Error(`Unhandled invite result: ${JSON.stringify(unreported)}`);
    }
  }
}

export default inviteCommand;
