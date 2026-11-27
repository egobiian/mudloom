import { matchByName } from '@mudloom/shared';
import type { DropResult, ICommandDef, IEngineAPI } from '@mudloom/shared';

import { lower, readWielded } from '../behaviour/equipment.ts';

// Putting something down, and the reverse of `take` in every part: the engine
// matches the name against what the player is carrying rather than against what
// the room holds, moves the instance back onto the floor and tells both sides
// what changed. What a player types for it is the world's, the same as every
// other word here.
const drop: ICommandDef = {
  name: 'drop',
  // No aliases, and that is a decision. `d` is a single letter, which this
  // directory refuses on principle, and there is no second word for this that a
  // player reaches for first — `put` wants somewhere to put a thing, and this
  // command has nowhere to offer but the floor under them.
  description: 'Put something you are carrying down in the room.',
  usage: 'drop <item>',
  category: 'Combat & items',
  execute(playerId, args, engine) {
    // Joined rather than taken as the first word, for the reason `take` joins
    // one: a name is prose the creator wrote, and the parser has already split
    // the line on whitespace.
    const target = args.join(' ');

    if (target === '') {
      engine.sendTo(playerId, {
        type: 'error',
        content: 'Drop what? Try: drop sword.',
      });
      return;
    }

    // A blade let go of is no longer in hand, and the record of it has to say
    // so before the drop rather than after, so that no stored id is ever left
    // pointing at something on the floor. The instance is predicted with the
    // match dropItem makes, over the same list in the same order, so the one
    // lowered here is the one that lands. Dropping the other of two swords
    // leaves this one held.
    //
    // A drop the engine then refuses as broken-world leaves the blade in the
    // pack and put away, which is what the player was told: lowering it is
    // what they did, and the floor they meant to put it on is the world's
    // fault.
    const carried = engine.getInventory(playerId);
    const dropping = carried === undefined ? undefined : matchByName(carried, target);

    if (dropping !== undefined && readWielded(playerId, engine)?.item.id === dropping.id) {
      lowerFirst(playerId, engine);
    }

    const result = engine.dropItem(playerId, target);
    report(playerId, target, result, engine);

    // No provoke, and it is written down rather than left to look forgotten.
    // Every verb this world provokes on is one that puts the player forward:
    // a look held too long, a dance, walking up to something to speak to it,
    // a hand going to the floor of somewhere else's cave. Setting a thing
    // down is the opposite motion — a player giving something up and taking
    // nothing — and a creature that came at them for it would be answering a
    // retreat.
  },
};

// Its own switch rather than remove's report, because only one answer here
// says anything: an empty hand cannot happen on a blade just read as held, and
// a disconnect leaves the drop below to answer no-player. A fault is thrown,
// before anything is dropped, so a record that cannot be cleared is never left
// behind by a drop that went ahead anyway.
function lowerFirst(playerId: string, engine: IEngineAPI): void {
  const result = lower(playerId, engine);

  switch (result.status) {
    case 'lowered':
      engine.sendTo(playerId, {
        type: 'narrative',
        content: `You lower the ${result.item.name}.`,
      });
      return;

    case 'empty-handed':
    case 'no-player':
      return;

    case 'faulty':
      throw new Error(result.message);

    default: {
      const unreported: never = result;
      return unreported;
    }
  }
}

// Lifted out of execute for the shape rather than for the ordering take needs —
// nothing runs after the call here — so that the four answers read as one list
// instead of as a switch buried in the middle of a command.
//
// Local to this file, like take's, and for the same reason: this is the only
// word in the world that produces a DropResult. Shared with take's, the two
// would have to agree on sentences that are about opposite motions.
function report(
  playerId: string,
  target: string,
  result: DropResult,
  engine: IEngineAPI,
): void {
  switch (result.status) {
    case 'dropped':
      engine.sendTo(playerId, {
        type: 'narrative',
        // narrative: something moved in the world, and nothing went wrong. The
        // name is the world's spelling and not the fragment typed, so a player
        // who dropped `sword` reads back what is now lying at their feet and
        // what to type to pick it up again.
        content: `You set the ${result.item.name} down.`,
      });
      return;

    case 'not-carried':
      engine.sendTo(playerId, {
        type: 'error',
        content: notHolding(target, result.carried),
      });
      return;

    case 'no-player':
      // They disconnected between typing the name and this running, which is
      // ordinary rather than exceptional. Nothing was put down, and there is
      // nobody left to tell.
      return;

    case 'broken-world':
      engine.sendTo(playerId, {
        type: 'error',
        // The engine has already logged the room the player is filed under.
        // What they are owed here is to stop hunting for a mistake of their
        // own: they are holding the thing they named, and there is no floor
        // under them to put it on.
        content:
          'You are not standing anywhere this world declares, so there is nowhere to ' +
          'put anything down. That is a fault in this world, not a mistake of yours.',
      });
      return;

    default: {
      // Unreachable while every member of DropResult has a case above:
      // `result` is never here, and the assignment is what turns the next
      // member added into a compile error in this file — instead of a switch
      // that still compiles and answers the player nothing.
      const unreported: never = result;
      return unreported;
    }
  }
}

// The refusal, and the counterpart of take's: the names of what the player is
// really holding, so a name that missed is answered with the ones that would
// not have. Empty hands are their own sentence — a player told which of nothing
// they could have meant learns less than one told they are carrying nothing.
function notHolding(target: string, carried: readonly string[]): string {
  if (carried.length === 0) {
    return 'You are not carrying anything.';
  }

  return `You have nothing called '${target}'. You are carrying: ${carried.join(', ')}.`;
}

export default drop;
