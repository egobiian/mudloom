import type { ICommandDef, IEngineAPI, TakeResult } from '@mudloom/shared';

import { provoke } from '../behaviour/provoke.ts';

// Picking something up. The engine supplies the primitive — it resolves the
// name against what is actually in the room, refuses anything the world marked
// fixed, moves the instance into the player's hands and tells both the room and
// the player what changed — and the word for it is the world's, exactly like
// every other word: a world whose things are grabbed, pocketed or salvaged
// rewrites this file and never touches the engine.
const take: ICommandDef = {
  name: 'take',
  // A whole word and not a letter, which is the rule every alias in this
  // directory follows: `t` would be as good a start on a `talk` this world
  // already answers to as on this, and nothing but the alphabet would break the
  // tie. `get` is what a player types before they have read any of this, and it
  // is declared here rather than derived by prefix, so the loader can refuse a
  // second command claiming it instead of handing it to whichever file sorted
  // first.
  aliases: ['get'],
  description: 'Pick up something you can see in the room.',
  usage: 'take <item>',
  category: 'Combat & items',
  execute(playerId, args, engine) {
    // Joined rather than taken as the first word, for the reason `interact`
    // joins a name: what a player types is prose the creator wrote, and `Rusty
    // Sword` is two words of it. The parser has already split the line on
    // whitespace, so joining is what puts the name back together.
    const target = args.join(' ');

    // A player who typed the verb and stopped is asking what it wants, not
    // making a mistake, so they are told what it wants — the same answer `go`,
    // `say` and `interact` give to the same question. The example is a real
    // object in this world, lowercase and shortened on purpose: matching folds
    // case and accepts a fragment, and one line is all a player reads before
    // trying again.
    if (target === '') {
      engine.sendTo(playerId, {
        type: 'error',
        content: 'Take what? Try: take sword.',
      });
      return;
    }

    const result = engine.takeItem(playerId, target);
    report(playerId, target, result, engine);

    // Last, behind whatever the answer was, because everything above is what
    // the player asked for and this is the room's opinion of their having asked
    // for it. The refusal further up returns before reaching here: somebody who
    // was told what the command wants has not yet reached for anything.
    //
    // take provokes because bending down for something in a room where
    // something else lives is a gesture at it, whatever the player meant by it.
    // How much of one is not this command's to say — it says only that a hand
    // went to the floor, and it says it whether or not the hand closed on
    // anything: a player groping for a lantern that was never there has still
    // reached, and reaching is the part of this the room can see.
    provoke(playerId, engine, 'take');
  },
};

// Lifted out of execute so that the engine's answer reaches the player before
// the room gets its turn: every case below ends with a return, and a call
// written after one of those is a call that never happens.
//
// Read here rather than in game/behaviour/, and the difference from a move is
// the count: reportMove lives there because nine commands produce a MoveResult
// and nine copies of one switch is a rule that drifts in the ninth. This is the
// only word in the world that produces one of these — `drop` produces the other
// union and reads it in its own file, because the two answers share a shape and
// not a sentence.
//
// Five cases, every one of them reachable from where a player is standing.
function report(
  playerId: string,
  target: string,
  result: TakeResult,
  engine: IEngineAPI,
): void {
  switch (result.status) {
    case 'taken':
      engine.sendTo(playerId, {
        type: 'narrative',
        // narrative, because this is the world reporting that something moved,
        // not the engine reporting on itself. It is also the only line the
        // player gets: the engine's room:update and inventory:update carry the
        // change as state, and a client is free to draw neither of them as
        // prose.
        //
        // The name spelled the way the world spells it, and not the fragment
        // that was typed. A player who reached for the sword with `sword` reads
        // back what they are actually holding, which is what they will need the
        // next time they want to name it.
        content: `You pick up the ${result.item.name}.`,
      });
      return;

    case 'not-found':
      engine.sendTo(playerId, {
        type: 'error',
        content: nothingBy(target, result.present),
      });
      return;

    case 'not-portable':
      engine.sendTo(playerId, {
        type: 'error',
        // error and not narrative: nothing happened, and the player asked for
        // something that did not. It is the kind of error they can act on,
        // which is why the item rides back on the answer — naming it is what
        // says the word they typed found something, so the thing to change is
        // which object they reach for and never how they spell this one.
        content:
          `The ${result.item.name} is part of this place, and no lifting will ` +
          'change that.',
      });
      return;

    case 'no-player':
      // They disconnected between typing the name and this running, which is
      // ordinary rather than exceptional. Nothing was picked up, and there is
      // nobody left to tell.
      return;

    case 'broken-world':
      engine.sendTo(playerId, {
        type: 'error',
        // The engine has already logged the room the player is filed under,
        // which is what the creator needs and none of what the player can act
        // on. What they are owed is to stop hunting for a mistake of their own
        // in a world that contradicts itself.
        content:
          'You are not standing anywhere this world declares, so there is nothing here ' +
          'to pick up. That is a fault in this world, not a mistake of yours.',
      });
      return;

    default: {
      // Unreachable while every member of TakeResult has a case above:
      // `result` is never here, and the assignment is what turns the next
      // member added into a compile error in this file — instead of a switch
      // that still compiles and answers the player nothing.
      const unreported: never = result;
      return unreported;
    }
  }
}

// The refusal, and the whole reason the engine's answer carries what is present:
// a name that missed and a room with nothing in it are two different sentences,
// and a player given the first when the second is true goes on hunting for
// something that was never there.
//
// Everything the room holds, portable or not — present is the floor as the
// player sees it, and the fountain they cannot carry is still one of the names
// they could have typed.
function nothingBy(target: string, present: readonly string[]): string {
  if (present.length === 0) {
    return 'There is nothing here to pick up.';
  }

  // The names spelled the way the room spells them, so a player whose fragment
  // missed can read the whole of what they were reaching for and type it back.
  return `Nothing here goes by '${target}'. In this room: ${present.join(', ')}.`;
}

export default take;
