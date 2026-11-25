import { matchByName } from '@mudloom/shared';
import type { ICommandDef, IEntityBase, IStat } from '@mudloom/shared';

import { provoke } from '../behaviour/provoke.ts';

// Anything with a description to read. Enemies and characters may also carry
// stats the world chose to show everyone in the room; items never do.
type Considered = IEntityBase & { stats?: IStat[] };

// The closer reading. `look` lists names and spends its sentences on the room;
// this is where a description gets read, one thing at a time, by a player who
// picked it out and asked.
const consider: ICommandDef = {
  name: 'consider',
  // A letter, which is what this directory's whole-word rule is guarding
  // against, and safe here only because it is declared rather than derived: no
  // command in this world starts with `x`, so the alphabet has no tie to break,
  // and the loader refuses a second claim on it if one is ever written.
  aliases: ['x'],
  description: 'Take a closer look at someone or something here.',
  usage: 'consider <name>',
  category: 'World & movement',
  execute(playerId, args, engine) {
    const roomId = engine.getPlayerRoomId(playerId);
    const room = roomId === undefined ? undefined : engine.getRoom(roomId);
    const carried = engine.getInventory(playerId);

    // Gone between typing this and it running, or filed under a room this world
    // no longer declares. Either way there is nothing to hold up to the light.
    if (room === undefined) {
      engine.sendTo(playerId, {
        type: 'error',
        content: 'You are not standing anywhere this world can describe.',
      });
      return;
    }

    // Disconnected, which getInventory reports as undefined rather than empty:
    // nobody left to answer.
    if (carried === undefined) {
      return;
    }

    // Joined because a name is prose and can be two words.
    const target = args.join(' ');

    // The example is the fountain because it is in the square every player
    // starts in and nothing ever carries it off.
    if (target === '') {
      engine.sendTo(playerId, {
        type: 'error',
        content: 'Consider what? Try: consider fountain.',
      });
      return;
    }

    // One list, so that an exact name anywhere beats a prefix match somewhere
    // else. Ordered by what most wants a closer look: what can come at you,
    // then who is standing here, then what lies still, then what is in hand.
    // Other players are not in it — they carry no description to read.
    const candidates: readonly Considered[] = [
      ...room.enemies,
      ...room.npcs,
      ...room.items,
      ...carried,
    ];
    const match = matchByName(candidates, target);

    if (match === undefined) {
      engine.sendTo(playerId, {
        type: 'error',
        content: nothingBy(target, candidates),
      });
    } else {
      engine.sendTo(playerId, { type: 'narrative', content: describe(match) });
    }

    // Behind the answer, and whether or not it found anything: a player peering
    // at the room for a name that is not there has still stood still and stared,
    // which is what `look` provokes for. The refusal above returns first.
    provoke(playerId, engine, 'consider');
  },
};

function describe(entity: Considered): string {
  const lines = [
    entity.name,
    '',
    entity.description ?? `You see nothing remarkable about the ${entity.name}.`,
  ];

  if (entity.stats !== undefined && entity.stats.length > 0) {
    lines.push('', ...entity.stats.map(formatStat));
  }

  return lines.join('\n');
}

// The shape the character panel draws and `score` prints: a label, then the
// value, out of its maximum when it has one.
function formatStat(stat: IStat): string {
  return stat.max === undefined
    ? `${stat.label}: ${stat.value}`
    : `${stat.label}: ${stat.value}/${stat.max}`;
}

// A name that missed and a room with nothing in it are two different sentences,
// for the reason `take` gives: told the first when the second is true, a player
// goes on hunting for something that was never there.
function nothingBy(target: string, candidates: readonly Considered[]): string {
  if (candidates.length === 0) {
    return 'There is nothing here to consider, and you are carrying nothing.';
  }

  const names = candidates.map((candidate) => candidate.name).join(', ');
  return `Nothing here or in your hands goes by '${target}'. You could consider: ${names}.`;
}

export default consider;
