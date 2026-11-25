import type { ICommandDef } from '@mudloom/shared';

// Speech to your party, wherever each of them stands. say reaches a room; this
// reaches the people you travel with and nobody else, which is what lets a
// party split up and still act together.
const gsay: ICommandDef = {
  name: 'gsay',
  // A whole word, like every alias in this directory, and the other name
  // players reach for when the thing being said is meant for the group.
  aliases: ['gtell'],
  description: 'Speak to everyone in your party, wherever they are.',
  usage: 'gsay <words>',
  category: 'Party',
  execute(playerId, args, engine) {
    const player = engine.getPlayer(playerId);

    if (player === undefined) {
      return;
    }

    const group = engine.getGroup(playerId);

    // Before the words are looked at, because a player with no party has a
    // problem no sentence would fix.
    if (group === undefined) {
      engine.sendTo(playerId, { type: 'error', content: 'You are not in a party.' });
      return;
    }

    const message = args.join(' ');

    if (message === '') {
      engine.sendTo(playerId, {
        type: 'error',
        content: 'Tell your party what? Try: gsay hello.',
      });
      return;
    }

    // dialogue with the speaker as `from`, the way a character's speech is sent,
    // so a client draws it as somebody talking. The speaker is a member, so
    // they see their own words land with everyone else's.
    engine.broadcastToGroup(group.id, {
      type: 'dialogue',
      from: player.username,
      content: message,
    });
  },
};

export default gsay;
