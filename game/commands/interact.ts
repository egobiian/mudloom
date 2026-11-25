import type { ICommandDef, IEngineAPI, InteractResult } from '@mudloom/shared';

import { provoke } from '../behaviour/provoke.ts';

// Addressing somebody standing in the room. The engine supplies the primitive —
// it resolves the name against who is actually there and runs whatever that
// character does in answer — and the word for it is the world's, exactly like
// every other word: a world whose people are approached, hailed or bothered
// rewrites this file and never touches the engine.
const interact: ICommandDef = {
  name: 'interact',
  // Declared here rather than shortened out of the name, which is the rule for
  // every alias in this directory: `i` would be as good a start on `interact`
  // as on the `inventory` this world will want later, and nothing but the
  // alphabet would break the tie. These two are whole words instead, and both
  // are what a player reaches for before they reach for `interact` — `talk` at
  // somebody they mean to hear from, `greet` at somebody they have just walked
  // up to.
  aliases: ['talk', 'greet'],
  description: 'Address someone standing in the room with you.',
  usage: 'interact <name>',
  category: 'Social',
  execute(playerId, args, engine) {
    // Joined rather than taken as the first word: a name is prose the creator
    // wrote, and `Old Merchant` is two words of it. The parser has already
    // split the line on whitespace, so joining is what puts the name back
    // together and keeps whoever carries it reachable.
    const target = args.join(' ');

    // A player who typed the verb and stopped is asking what it wants, not
    // making a mistake, so they are told what it wants — the answer `go` and
    // `say` both give to the same question. The example is a real one in the
    // square this world starts in, and it is deliberately lowercase and short:
    // matching folds case and accepts a fragment, and a player is owed that
    // knowledge in the one line they read before trying again.
    if (target === '') {
      engine.sendTo(playerId, {
        type: 'error',
        content: 'Interact with whom? Try: interact merchant.',
      });
      return;
    }

    const result = engine.interactWith(playerId, target);
    report(playerId, target, result, engine);

    // Last, behind whatever was said back, because everything above is the
    // answer the player asked for and this is the room's opinion of their
    // having asked. The refusal further up returns before reaching here: a
    // player who was told what the command wants has not yet done anything in
    // the room.
    //
    // interact provokes because it is the one verb that closes the distance. A
    // player using it has picked something out of the room, walked up to it and
    // put a voice on it, and nothing in this world promises that everything
    // standing in a room wanted to be addressed.
    provoke(playerId, engine, 'interact');
  },
};

// Lifted out of execute so that what the engine answered reaches the player
// before the room gets its turn: every case below ends the answer with a
// return, and a call written after one of those is a call that never happens.
//
// Read here rather than in game/behaviour/, and the difference from a move
// is the count: reportMove lives there because nine commands produce a
// MoveResult and nine copies of one switch is a rule that drifts in the
// ninth. This is the only word in the world that produces one of these.
//
// Four cases and not one of them unreachable, which is the other difference
// from a move: MoveResult's `scheduled` has to be written out and explained
// because no command can ever be handed it, while every answer below is one
// a player can produce from where they are standing.
function report(
  playerId: string,
  target: string,
  result: InteractResult,
  engine: IEngineAPI,
): void {
  switch (result.status) {
    case 'interacted':
      // Silence, and it is the whole answer. The character spoke before
      // interactWith returned — the hook their creator wrote, the greeting
      // they were given, or the engine's own line for somebody with nothing
      // to say — and anything here would be this command talking over
      // whichever of the three it was.
      return;

    case 'not-found':
      engine.sendTo(playerId, {
        type: 'error',
        content: nobodyBy(target, result.present),
      });
      return;

    case 'no-player':
      // They disconnected between typing the name and this running, which is
      // ordinary rather than exceptional. Nobody was addressed, and there is
      // nobody left to answer.
      return;

    case 'broken-world':
      engine.sendTo(playerId, {
        type: 'error',
        // The engine has already logged the room the player is filed under,
        // which is what the creator needs and none of what the player can
        // act on. What they are owed is to stop hunting for a mistake of
        // their own in a world that contradicts itself.
        content:
          'You are not standing anywhere this world declares, so there is nobody here ' +
          'to reach. That is a fault in this world, not a mistake of yours.',
      });
      return;
  }
}

// The refusal, and the whole reason the engine's answer carries the names of
// who is present: a name that missed and a room with nobody in it are two
// different sentences, and a player given the first when the second is true
// goes on hunting for somebody who was never standing there.
//
// Characters and not players, in both branches. Another player is reached with
// `say`, which everyone in the room hears; this verb is for the people the
// world put here, and the engine matches the name against exactly those.
function nobodyBy(target: string, present: readonly string[]): string {
  if (present.length === 0) {
    return 'There is nobody here to interact with.';
  }

  // The names spelled the way the room spells them, so a player who typed a
  // fragment that missed can read the whole of what they were reaching for and
  // type it back.
  return `Nobody here answers to '${target}'. Here with you: ${present.join(', ')}.`;
}

export default interact;
