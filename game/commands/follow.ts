import type { ICommandDef } from '@mudloom/shared';

import { toggleFollow } from '../behaviour/party.ts';

// Walking behind whoever leads your party. What following is, and when it
// stops, is game/behaviour/party.ts; this file words the answer.
const follow: ICommandDef = {
  name: 'follow',
  // No aliases, and that is a decision. `f` is a single letter, which this
  // directory never claims for one verb on the alphabet's say-so.
  description: "Start or stop following your party's leader.",
  usage: 'follow',
  category: 'Party',
  // Anything typed after the word is not read. Following means whoever leads
  // the party, so a name could only ever repeat the one answer there is.
  execute(playerId, _args, engine) {
    const result = toggleFollow(playerId, engine);

    switch (result.status) {
      case 'following':
        engine.sendTo(playerId, {
          type: 'info',
          content: `You now follow the party's leader, ${result.leader.username}.`,
        });
        return;

      case 'stopped':
        engine.sendTo(playerId, { type: 'info', content: 'You stop following.' });
        return;

      case 'not-grouped':
        engine.sendTo(playerId, { type: 'error', content: 'You are not in a party.' });
        return;

      case 'leader':
        engine.sendTo(playerId, { type: 'error', content: 'You lead the party.' });
        return;

      case 'no-player':
        return;

      default: {
        const unreported: never = result;
        throw new Error(`Unhandled follow result: ${JSON.stringify(unreported)}`);
      }
    }
  },
};

export default follow;
