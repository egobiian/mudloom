import { matchByName } from '@mudloom/shared';
import type { ICommandDef, IEngineAPI, IPlayerPublic } from '@mudloom/shared';

import { narrate, startFight, targetOf } from '../behaviour/combat.ts';
import type { StartFightResult } from '../behaviour/combat.ts';

// Joining a party member's fight. This names the member and words the answer:
// whatever they are fighting is read from game/behaviour/combat.ts, and the
// fight itself is started there by the same startFight attack uses, so being
// down, having no readable health or the creature being gone refuse an assist
// exactly as they refuse an attack.
const assist: ICommandDef = {
  name: 'assist',
  // No aliases, and that is a decision. `a` is a single letter, which this
  // directory never claims for one verb on the alphabet's say-so, and `help`
  // is the engine's and means something else entirely.
  description: 'Join a member of your party in the fight they are in.',
  usage: 'assist [name]',
  category: 'Party',
  execute(playerId, args, engine) {
    const player = engine.getPlayer(playerId);
    const roomId = engine.getPlayerRoomId(playerId);

    // Gone between typing this and it running: nobody left to answer.
    if (player === undefined || roomId === undefined) {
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

    // Only those beside the caller: a fight is in one room, and a member
    // anywhere else has nothing here to be helped with. The caller is left
    // out so that a name both share a prefix with lands on somebody who can
    // actually be assisted.
    const here = group.members.filter(
      (member) => member.id !== playerId && engine.getPlayerRoomId(member.id) === roomId,
    );

    // Joined because a name is prose and can be two words.
    const typed = args.join(' ');
    let chosen: IPlayerPublic | undefined;

    if (typed === '') {
      // The bare word means the leader, because the leader is the one a party
      // most often fights behind. A leader typing it has nobody it could mean.
      if (group.leaderId === playerId) {
        refuse(`Assist whom? ${whoIsHere(here)}`);
        return;
      }

      chosen = here.find((member) => member.id === group.leaderId);

      if (chosen === undefined) {
        const leader = group.members.find((member) => member.id === group.leaderId);
        refuse(`${leader?.username ?? 'Your leader'} is not here. ${whoIsHere(here)}`);
        return;
      }
    } else {
      chosen = matchByName(byUsername(here), typed)?.member;

      if (chosen === undefined) {
        // Checked only once nobody else matched, so the caller's own name
        // costs nobody a match they meant.
        if (matchByName([{ name: player.username }], typed) !== undefined) {
          refuse('You cannot assist yourself.');
          return;
        }

        refuse(`Nobody in your party here answers to '${typed}'. ${whoIsHere(here)}`);
        return;
      }
    }

    const target = targetOf(chosen.id, engine);

    if (target === undefined) {
      refuse(`${chosen.username} is not fighting anything.`);
      return;
    }

    report(player, chosen, target, startFight(playerId, target.id, engine), engine);

    // No provoke, for the reason attack has none: joining a fight is the fight
    // itself, and a creature already being fought needs no verb to notice it.
  },
};

// matchByName wants a `name`, and a player has a username.
function byUsername(
  members: readonly IPlayerPublic[],
): Array<{ name: string; member: IPlayerPublic }> {
  return members.map((member) => ({ name: member.username, member }));
}

function whoIsHere(members: readonly IPlayerPublic[]): string {
  if (members.length === 0) {
    return 'Nobody else in your party is here.';
  }

  return `In your party here: ${members.map((member) => member.username).join(', ')}.`;
}

// The refusals read as attack's do, word for word, because they are the same
// fight refusing for the same reasons. Written out here rather than shared so
// that either command can change how it speaks without the other noticing.
function report(
  player: IPlayerPublic,
  ally: IPlayerPublic,
  target: { readonly name: string },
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
        `You join ${ally.username} against the ${target.name}.`,
        `${player.username} joins ${ally.username} against the ${target.name}.`,
        engine,
      );
      return;

    case 'switched':
      narrate(
        player.id,
        `You turn to help ${ally.username} against the ${target.name}.`,
        `${player.username} turns to help ${ally.username} against the ${target.name}.`,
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

export default assist;
