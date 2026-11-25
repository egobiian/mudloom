import type { IEngineAPI, MoveResult } from '@mudloom/shared';

import { endFight } from './combat.ts';
import { bringFollowers } from './party.ts';

// One step on foot, for every command that walks. Walking away is what ends a
// fight, so it is written once here, and only a step that happened counts: a
// player who walked into a wall is still standing in front of what they fought.
// The result goes back for a caller with something to add once they have left.
//
// A leader's step is also what brings their followers, for the same reason: it
// is written once, so `go north`, a bare `north` and `flee` all bring them
// alike, and nothing that moves a player any other way does.
export function step(playerId: string, direction: string, engine: IEngineAPI): MoveResult {
  // Read before the move, because afterwards the mover is somewhere else and
  // the room their followers have to be standing in is no longer theirs.
  const originRoomId = engine.getPlayerRoomId(playerId);
  const result = engine.movePlayer(playerId, direction, { announce: true });

  if (result.status === 'moved') {
    endFight(playerId, engine);
  }

  reportMove(playerId, direction, result, engine);

  // Behind the leader's own arrival, so each follower's lines land after the
  // leader has read theirs, and only behind a step that happened: a leader who
  // walked into a wall has taken nobody anywhere.
  if (result.status === 'moved' && originRoomId !== undefined) {
    bringFollowers(playerId, originRoomId, direction, engine);
  }

  return result;
}

// What a step reads like when it did not happen, written once for every command
// that can produce one.
//
// The engine owns the move — validating the exit, updating both rooms, moving
// the socket between broadcast groups, pushing the new state — and stops at
// handing back a MoveResult. Which words reach it, and what a player is told
// when it refuses, is the world's, so a world that would rather say `sail` and
// `dock` rewrites game/commands/ and never touches the engine.
//
// Here and not in game/commands/ for two reasons, and either alone would be
// enough. The loader walks that directory and expects every file in it to
// default-export an ICommandDef, so a module exporting a function would fail
// the world's startup. And nine copies of the switch below is a rule that
// holds in eight files and drifts in the ninth: `go north` and a bare `north`
// have to refuse identically, because to the player they are one step taken
// two ways.
export function reportMove(
  playerId: string,
  direction: string,
  result: MoveResult,
  engine: IEngineAPI,
): void {
  switch (result.status) {
    case 'moved':
      // Silence, and it is the whole answer. movePlayer was called with
      // announce: true, so the destination's name has already gone out on the
      // mover's socket behind the full room state; a line here would be the
      // third thing printed about one step.
      return;

    case 'no-exit':
      engine.sendTo(playerId, {
        type: 'error',
        // The word the command was asked for: whatever `go` was handed, and its
        // own name for the eight, since a compass command is only ever asked
        // for one direction. Either way the player reads back the step they
        // meant rather than a refusal that could mean anything.
        //
        // The exits are the reason MoveResult is a union and not a boolean — a
        // message that drops them tells the player only that they cannot go
        // there, and leaves them to find the rest by trying all eight.
        content: `You cannot go ${direction} from here. ${waysOut(result.exits)}`,
      });
      return;

    case 'no-player':
      // They disconnected between typing the direction and this running, which
      // is ordinary rather than exceptional. Nobody moved, and there is nobody
      // left to answer.
      return;

    case 'broken-world':
      engine.sendTo(playerId, {
        type: 'error',
        // The engine has already logged the room, the direction and the exit's
        // dangling target, which is what the creator needs and none of what the
        // player does. What they are owed is to stop hunting for their own
        // mistake in a world that contradicts itself.
        content:
          `The way ${direction} is broken and leads nowhere. That is a fault in this ` +
          'world, not a mistake of yours.',
      });
      return;

    case 'scheduled':
      // Silence, and the case exists for a caller that is not a command. A
      // command can never be handed this: scheduled is the answer to a move
      // asked for from inside a hook, and a command is never itself running
      // inside a move. The switch covers it because MoveResult is what this
      // file reads, and this is the world's one place for reading one — a
      // trapdoor's onEnter that reports through here is a hook, and a hook is
      // exactly who gets this answer. Written out rather than left to a
      // default, so it reads as a case that was thought about instead of one
      // that was missed.
      //
      // Nothing to say in any event. The step has not happened yet; it happens
      // on the next pulse, and if it was asked to announce itself it does so
      // then, with the room it actually arrived in.
      return;
  }
}

// The second half of the refusal: where they can go instead, spelled the way
// the room spells it. A room with no exits at all still has to read as a
// sentence, so the empty case is worded rather than left as a label with
// nothing after it.
function waysOut(exits: readonly string[]): string {
  if (exits.length === 0) {
    return 'This room has no exits at all.';
  }

  return `Exits: ${exits.join(', ')}.`;
}
