import { matchByName } from '@mudloom/shared';
import type { ICommandDef, IPlayerPublic } from '@mudloom/shared';

// Speech to one player, wherever they stand. say reaches a room and gsay a
// party; this reaches a single person and nobody else overhears it.
const tell: ICommandDef = {
  name: 'tell',
  description: 'Speak privately to one player, wherever they are.',
  usage: 'tell <name> <message>',
  category: 'Social',
  execute(playerId, args, engine) {
    const player = engine.getPlayer(playerId);

    if (player === undefined) {
      return;
    }

    const [typed, ...words] = args;

    if (typed === undefined) {
      engine.sendTo(playerId, {
        type: 'error',
        content: 'Tell whom what? Try: tell <name> <message>.',
      });
      return;
    }

    // Only the first word is the name, because everything after it is the
    // message — and a username is always one word, since the engine refuses
    // spaces in one. matchByName goes exact, then prefix, then substring, so a
    // unique start of a name is enough to reach its player.
    const recipient = matchByName(byUsername(engine.getPlayers()), typed)?.player;

    // Before the message is looked at: a name that finds nobody is the problem
    // to report, and no sentence would fix it.
    if (recipient === undefined) {
      engine.sendTo(playerId, {
        type: 'error',
        content: `Nobody online answers to '${typed}'. Type who to see who is.`,
      });
      return;
    }

    if (recipient.id === playerId) {
      engine.sendTo(playerId, { type: 'error', content: 'You cannot tell yourself anything.' });
      return;
    }

    const message = words.join(' ');

    // The name resolved, so the prompt can say it back the way it is spelled,
    // which also confirms whom the player reached with what they typed.
    if (message === '') {
      engine.sendTo(playerId, {
        type: 'error',
        content: `Tell ${recipient.username} what? Try: tell <name> <message>.`,
      });
      return;
    }

    // dialogue on both sides, but with the names written into the line rather
    // than in `from`: each side reads a different sentence, and only the line
    // itself can say whether the words were sent or received.
    engine.sendTo(playerId, {
      type: 'dialogue',
      content: `You tell ${recipient.username}: ${message}`,
    });
    engine.sendTo(recipient.id, {
      type: 'dialogue',
      content: `${player.username} tells you: ${message}`,
    });
  },
};

// What a typed name resolves against: everyone online, by the name they chose.
// matchByName wants a `name`, and a player has a username.
function byUsername(
  players: readonly IPlayerPublic[],
): Array<{ name: string; player: IPlayerPublic }> {
  return players.map((player) => ({ name: player.username, player }));
}

export default tell;
