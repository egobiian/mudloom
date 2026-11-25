import { matchByName } from '@mudloom/shared';
import type { ICommandDef, IPlayerPublic } from '@mudloom/shared';

import { stopFollowing } from '../behaviour/party.ts';

// Handing the lead of a party to another member. Only the leader may, since
// the lead is what decides who may invite, and a party whose members could
// each take it would have no lead to speak of.
const promote: ICommandDef = {
  name: 'promote',
  description: 'Hand the lead of your party to another member.',
  usage: 'promote <name>',
  category: 'Party',
  execute(playerId, args, engine) {
    const player = engine.getPlayer(playerId);

    if (player === undefined) {
      return;
    }

    const refuse = (content: string): void => {
      engine.sendTo(playerId, { type: 'error', content });
    };

    const group = engine.getGroup(playerId);

    if (group === undefined) {
      refuse('You are not in a party.');
      return;
    }

    if (group.leaderId !== playerId) {
      const leader = group.members.find((member) => member.id === group.leaderId);
      const name = leader?.username ?? 'Someone else';
      refuse(`Only the party's leader can promote. ${name} leads your party.`);
      return;
    }

    const typed = args.join(' ');

    if (typed === '') {
      refuse(`Promote whom? ${membersLine(group.members)}`);
      return;
    }

    // Against the party and not everyone online: the lead can only go to
    // somebody already in it, and a name matching a stranger first would hand
    // the player a refusal for a person they never meant.
    const candidates = group.members.map((member) => ({ name: member.username, member }));
    const chosen = matchByName(candidates, typed)?.member;

    if (chosen === undefined) {
      refuse(`Nobody in your party answers to '${typed}'. ${membersLine(group.members)}`);
      return;
    }

    if (chosen.id === playerId) {
      // info, as attack answers a fight already under way: nothing went wrong,
      // and nothing changed either.
      engine.sendTo(playerId, { type: 'info', content: 'You already lead the party.' });
      return;
    }

    const result = engine.setGroupLeader(group.id, chosen.id);

    switch (result.status) {
      case 'set':
        // Neither side of the handover follows afterwards. The new leader
        // cannot follow themselves, and the old one starts out walking on their
        // own: following the person they just handed the lead to is theirs to
        // ask for, not something a flag from before they led decides.
        stopFollowing(chosen.id, engine);
        stopFollowing(playerId, engine);
        engine.broadcastToGroup(result.group.id, {
          type: 'info',
          content: `${chosen.username} now leads the party.`,
        });
        return;

      // Both were read a moment ago with nothing in between, so either means
      // the party changed under this command; said plainly, since the player
      // can look again and retry.
      case 'no-group':
        refuse('Your party no longer exists.');
        return;

      case 'not-member':
        refuse(`${chosen.username} is no longer in your party.`);
        return;

      default: {
        const unreported: never = result;
        throw new Error(`Unhandled leader result: ${JSON.stringify(unreported)}`);
      }
    }
  },
};

function membersLine(members: readonly IPlayerPublic[]): string {
  return `In your party: ${members.map((member) => member.username).join(', ')}.`;
}

export default promote;
