import type { ICommandDef } from '@mudloom/shared';

// Speech to the whole world at once. say reaches a room; a shout reaches every
// player online, wherever each of them stands.
const shout: ICommandDef = {
  name: 'shout',
  description: 'Shout to every player online, wherever they are.',
  usage: 'shout <words>',
  category: 'Social',
  execute(playerId, args, engine) {
    const player = engine.getPlayer(playerId);

    if (player === undefined) {
      return;
    }

    const message = args.join(' ');

    if (message === '') {
      engine.sendTo(playerId, {
        type: 'error',
        content: 'Shout what? Try: shout hello.',
      });
      return;
    }

    // Two audiences, like dance: the speaker reads that they shouted, everyone
    // else reads who did. The names are in the line rather than in `from`,
    // because the two sides read different sentences.
    engine.sendTo(playerId, {
      type: 'dialogue',
      content: `You shout: ${message}`,
    });

    // One sendTo each, because there is no broadcast to everyone online, and
    // filtering the speaker out keeps them from reading their own shout twice.
    for (const listener of engine.getPlayers()) {
      if (listener.id === playerId) {
        continue;
      }

      engine.sendTo(listener.id, {
        type: 'dialogue',
        content: `${player.username} shouts: ${message}`,
      });
    }
  },
};

export default shout;
