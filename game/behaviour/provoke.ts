import type { IEnemyDef, IEngineAPI } from '@mudloom/shared';

import caveRat from '../enemies/cave-rat.ts';
import goblin from '../enemies/goblin.ts';

// Whether a creature turns on somebody, written where that decision belongs.
// The engine holds no aggression, no threat and no hostility: what provokes a
// goblin, how likely it is and which of the creatures standing in a room
// answers are rules about this game, and an engine shipping them would ship
// one game's answers to every world built on it. What it ships instead is
// getRoom and sendTo, and the whole of this file is those two.
//
// Here and not in game/commands/, for the reason reportMove is here: the loader
// walks that directory and expects every file in it to default-export an
// ICommandDef, so a module exporting a function would fail the world's startup.
// And a rule copied into every command that provokes is a rule that holds in
// all of them but the last one written.
//
// Called after a command has sent its own output, always. The player reads what
// they did and then what it cost them, which is the order the two happened in;
// called first, the cave would answer a `look` that has not been printed yet.
//
// Not called after a move, and that is a trap rather than a preference: by the
// time movePlayer returns, the player is standing in the destination, so the
// enemies getRoom answers with are the ones that never saw the step. A world
// wanting something to react to somebody leaving writes it in the room's
// onLeave, which runs while the player is still in the room they are leaving.
//
// Which verbs provoke is the creator's to decide and each command's to
// remember, and that trade is the right way round. Forgetting a call here is a
// mistake in this world: one creature misses one reaction, in a game whose
// creator can read this file and see it. Forgetting to move a player between
// rooms would have been the engine's mistake, in every world at once, which is
// exactly why that half is movePlayer and this half is not.

// The world extending the contract for itself. IEnemyDef is what the loader
// reads out of game/enemies/, and a definition is free to carry more than it:
// the engine takes the fields IEnemyDef declares, and a field it was never told
// about goes untouched and unmentioned. It never learns a reaction exists, and
// does not have to for one to run.
//
// Declared here rather than on the creature, because two files have to agree
// about this shape — whoever writes a reaction, and this one, which calls it.
// The second creature that reacts imports it from here too, which is the right
// sentence: a wolf is not a goblin-shaped anything.
//
// playerId and engine first, in the order every hook in this world takes them,
// with the extra argument behind the pair the contract already spells.
export interface IReactive extends IEnemyDef {
  // The action is the verb, not the line the player typed: what a creature
  // answers is `look`, and the rest of the sentence is the player's business.
  react: (playerId: string, engine: IEngineAPI, action: string) => void;
}

// The world's own enemies, as definitions rather than as the projections a
// client receives: getRoom hands back an IEnemyPublic, and a reaction was never
// going to be on it. Its protoId is the whole join between the two halves: its
// id names one creature, and every creature from a definition shares a reaction.
//
// Named one at a time and not read off game/enemies/: that directory walk is
// the engine's, and a second one here would be a loader to keep in step with
// the first, disagreeing the first time only one of them was taught about a
// file. The import going back the other way is type-only and erased before Node
// sees it, so this is a plain edge and not a cycle.
const enemies: readonly IEnemyDef[] = [caveRat, goblin];

// Sorted once, at load, into the ones that answer and the ones that stand
// there. The predicate classifies rather than validates: an enemy without a
// reaction is ordinary, and most of what a world puts in a room is there to be
// looked at.
const reactions = new Map<string, IReactive>(
  enemies.filter(reacts).map((enemy): [string, IReactive] => [enemy.id, enemy]),
);

function reacts(enemy: IEnemyDef): enemy is IReactive {
  return typeof (enemy as Partial<IReactive>).react === 'function';
}

// The rule itself: everything standing in the player's room gets a chance to
// answer what they just did.
export function provoke(playerId: string, engine: IEngineAPI, action: string): void {
  const roomId = engine.getPlayerRoomId(playerId);
  const room = roomId === undefined ? undefined : engine.getRoom(roomId);

  // Undefined for a player who disconnected between typing the command and this
  // running, and for one filed under a room this world no longer declares.
  // Both are ordinary here rather than exceptional: nothing is standing near
  // them to take offence, and in the first case there is nobody left to answer.
  if (room === undefined) {
    return;
  }

  // The room's list and not the map's: what is here is the room's answer to
  // give, and a creature the world wrote must never answer for a room it is not
  // standing in — which is what a walk of the map would have it do the day this
  // world has a second cave.
  for (const present of room.enemies) {
    const reactive = reactions.get(present.protoId);

    if (reactive === undefined) {
      continue;
    }

    // Called bare, and contained all the same: this runs inside the command
    // that provoked it, and the engine puts every command through its own
    // containment, so a reaction that throws costs that one command and the
    // player is answered. What that does not cover is a reaction handing back a
    // promise — void is bivariant as a return type, so an async one typechecks
    // and returns one regardless, and its rejection would belong to nobody. The
    // reactions this world writes are synchronous, which is what the signature
    // above says and what this call relies on.
    reactive.react(playerId, engine, action);
  }
}
