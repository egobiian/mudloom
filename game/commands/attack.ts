import { matchByName } from '@mudloom/shared';
import type { ICommandDef, IEnemyPublic, IEngineAPI, IPlayerPublic } from '@mudloom/shared';

import { narrate, startFight } from '../behaviour/combat.ts';
import type { StartFightResult } from '../behaviour/combat.ts';

// Picking a fight. This only names the target and words the answer: what a fight
// is, and whether this one can happen, is game/behaviour/combat.ts.
const attack: ICommandDef = {
  name: 'attack',
  // A whole word, like every alias in this directory. `a` would claim a letter
  // for one verb on nothing but the alphabet's say-so.
  aliases: ['kill'],
  description: 'Start fighting an enemy in the room.',
  usage: 'attack <name>',
  category: 'Combat & items',
  execute(playerId, args, engine) {
    const player = engine.getPlayer(playerId);
    const roomId = engine.getPlayerRoomId(playerId);
    const room = roomId === undefined ? undefined : engine.getRoom(roomId);

    // Gone between typing this and it running: nobody left to answer.
    if (player === undefined || room === undefined) {
      return;
    }

    // Joined because a name is prose and can be two words.
    const typed = args.join(' ');

    if (typed === '') {
      engine.sendTo(playerId, {
        type: 'error',
        content: `Attack what? ${whoIsHere(room.enemies)}`,
      });
      return;
    }

    const target = matchByName(room.enemies, typed);

    if (target === undefined) {
      engine.sendTo(playerId, {
        type: 'error',
        content: `Nothing here answers to '${typed}'. ${whoIsHere(room.enemies)}`,
      });
      return;
    }

    report(player, target, startFight(playerId, target.id, engine), engine);
  },
};

function whoIsHere(enemies: readonly IEnemyPublic[]): string {
  if (enemies.length === 0) {
    return 'There is nothing here to fight.';
  }

  return `Here to fight: ${enemies.map((enemy) => enemy.name).join(', ')}.`;
}

function report(
  player: IPlayerPublic,
  target: IEnemyPublic,
  result: StartFightResult,
  engine: IEngineAPI,
): void {
  const refuse = (content: string): void => {
    engine.sendTo(player.id, { type: 'error', content });
  };

  switch (result.status) {
    case 'started':
      narrate(
        player.id,
        `You attack the ${target.name}.`,
        `${player.username} attacks the ${target.name}.`,
        engine,
      );
      return;

    case 'switched':
      narrate(
        player.id,
        `You turn on the ${target.name}.`,
        `${player.username} turns on the ${target.name}.`,
        engine,
      );
      return;

    case 'already-fighting':
      engine.sendTo(player.id, {
        type: 'info',
        content: `You are already fighting the ${target.name}.`,
      });
      return;

    case 'no-player':
      // They disconnected partway through. Nobody left to answer.
      return;

    case 'not-here':
      refuse(`The ${target.name} is not here any more.`);
      return;

    case 'not-fightable':
      refuse(`The ${target.name} cannot be fought.`);
      return;

    case 'target-down':
      refuse(`The ${target.name} is already down.`);
      return;

    case 'player-down':
      refuse('You are in no state to fight.');
      return;

    case 'no-vitals':
      // No number to fight with, and nothing the player could do about it.
      refuse('There is no readable record of your health, so you cannot fight.');
      return;

    case 'faulty':
      // Thrown so the engine's command containment logs it and answers the player.
      throw new Error(result.message);

    default: {
      const unreported: never = result;
      throw new Error(`Unhandled fight result: ${JSON.stringify(unreported)}`);
    }
  }
}

export default attack;
