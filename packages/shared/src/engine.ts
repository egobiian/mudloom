import type { ICommandDef } from './commands.js';
import type { IEnemyPublic, IGroupPublic, IItemPublic, INPCPublic, IPlayerPublic, IRoomState, IStat, ItemPlace } from './entities.js';
import type { ChatMessage, GameOutput } from './events.js';
import type { JsonValue, SetValueResult } from './values.js';

// What became of an attempted move. Three failures, not one boolean or a
// nullable room, because each needs a different answer: no-exit carries the
// room's real exits, so a command can tell the player where they can go
// instead of only that they can't; no-player means they disconnected before
// the move ran; broken-world means the world contradicts itself.
//
// scheduled is a fourth answer, and a different kind: not a failure but a
// deferral, seen only by a hook, because only a hook runs inside a move
// already in progress. A hook that moves the player is a feature — a
// trapdoor, a current, a guard throwing somebody out — so calling
// movePlayer from inside one does not nest a second move inside the first;
// it is carried out on the next pulse instead, and the answer is "not
// yet", not "no". A command never receives scheduled, since a command is
// never itself running inside a move — which is why the exhaustive switch
// a world command writes has to handle a case it can never see, and
// should say so rather than look like an oversight. scheduled carries
// nothing, because nothing has moved yet: there is no room to report, and
// pretending otherwise is exactly what let a moved result go stale before
// the caller read it.
export type MoveResult =
  | { status: 'moved'; room: IRoomState }
  | { status: 'no-exit'; exits: string[] }
  | { status: 'no-player' }
  | { status: 'broken-world' }
  | { status: 'scheduled' };

// How a move should be carried out, beyond the move itself. announce sends
// the destination's name — not its description, which room:update has
// already delivered in full — as narrative output to the mover alone.
// Unset, the move is silent, which is what a teleport or a trapdoor needs.
export interface MoveOptions {
  announce?: boolean;
}

// What became of an attempted movePlayerTo. The same answers as MoveResult
// with one difference: no-room replaces no-exit, because there is no exit to
// list. The target id names no room in this world, and that is a mistake in
// whoever supplied the id, so it carries nothing for a player to act on.
// no-player, broken-world and scheduled mean what they mean on MoveResult,
// scheduled included: seen only by a hook, and nothing has moved yet.
export type TeleportResult =
  | { status: 'moved'; room: IRoomState }
  | { status: 'no-room' }
  | { status: 'no-player' }
  | { status: 'broken-world' }
  | { status: 'scheduled' };

// What became of an attempted interaction. Two failures, not one boolean or
// a nullable character, because each needs a different answer: not-found
// carries present, the names of who is actually standing there, so a
// command can tell the player who they could have addressed instead of
// only that the name failed — exactly as no-exit carries the room's real
// exits. Names, not ids, because a player typed what they saw written in
// the room, and what comes back has to answer in that same currency.
// no-player means they disconnected before the command ran; broken-world
// means the world contradicts itself.
//
// interacted is a fourth answer, and a different kind: not a failure but a
// success, carrying the character reached and nothing more. By the time
// this returns, the character has already been spoken to — how it answers
// is that character's business, not the engine's — so the result exists
// for a command to react to whether the interaction happened, not to
// re-say what was said.
export type InteractResult =
  | { status: 'interacted'; character: INPCPublic | IEnemyPublic }
  | { status: 'not-found'; present: string[] }
  | { status: 'no-player' }
  | { status: 'broken-world' };

// What became of an attempted take. not-found carries present, the names
// of what is actually in the room, for the same reason InteractResult's
// not-found does: the player typed what they saw, and the answer has to
// pay in that same currency. not-portable earns its own member rather
// than folding into not-found, because a fixed feature of a room is still
// something the player sees and can name — the answer has to be "not that
// one", never "there is nothing like that". no-player means they
// disconnected before the command ran; broken-world means the world
// contradicts itself.
export type TakeResult =
  | { status: 'taken'; item: IItemPublic }
  | { status: 'not-found'; present: string[] }
  | { status: 'not-portable'; item: IItemPublic }
  | { status: 'no-player' }
  | { status: 'broken-world' };

// dropItem's failures mirror takeItem's, with carried standing in for
// present: the names of what the player is actually holding, so the
// answer again names what they typed against what is really there.
export type DropResult =
  | { status: 'dropped'; item: IItemPublic }
  | { status: 'not-carried'; carried: string[] }
  | { status: 'no-player' }
  | { status: 'broken-world' };

// What became of an attempted createItem. no-prototype is an id that names
// no item definition in this world; no-place is a room id the world does not
// declare, or a player who is not connected — an offline player's pack
// cannot be reached through this. Ids, not names: these are calls from world
// code, not text a player typed, so the failures carry nothing to list back.
export type CreateItemResult =
  | { status: 'created'; item: IItemPublic }
  | { status: 'no-prototype' }
  | { status: 'no-place' };

// What became of an attempted destroyItem. no-place means what it means on
// CreateItemResult; not-found is a place that exists but holds no instance
// with that id. Ids again, so nothing is carried back.
export type DestroyItemResult =
  | { status: 'destroyed'; item: IItemPublic }
  | { status: 'not-found' }
  | { status: 'no-place' };

// What became of an attempted setPlayerStats or setCharacterStats. no-target
// is a player who is not connected, or a character id the world does not
// have; invalid-stats is a list the engine refused, and nothing was
// changed.
export type SetStatsResult =
  | { status: 'set' }
  | { status: 'no-target' }
  | { status: 'invalid-stats' };

// What became of an attempted removeCharacter. Two failures, so a world can
// tell a typo from a creature that is already gone: not-found is an id no
// character in this world has; not-placed is a character that exists and is
// already out of the world.
export type RemoveCharacterResult =
  | { status: 'removed' }
  | { status: 'not-found' }
  | { status: 'not-placed' };

// What became of an attempted placeCharacter. not-found is an id no character
// in this world has; no-room is a room id this world does not declare.
export type PlaceCharacterResult =
  | { status: 'placed' }
  | { status: 'not-found' }
  | { status: 'no-room' };

// What became of an attempted createGroup. Two failures, because each needs a
// different answer: no-player means they disconnected before the command ran,
// which the player cannot fix; already-grouped means they are in a group
// already, which they can, by leaving it first. A player is in at most one
// group, so the answer is never to make a second.
export type CreateGroupResult =
  | { status: 'created'; group: IGroupPublic }
  | { status: 'no-player' }
  | { status: 'already-grouped' };

// What became of an attempted joinGroup. no-group is an id that names no
// current group, whether it never existed or the group has since dissolved,
// so a command can say the group is gone rather than that the player erred.
// no-player and already-grouped mean what they mean on CreateGroupResult.
export type JoinGroupResult =
  | { status: 'joined'; group: IGroupPublic }
  | { status: 'no-player' }
  | { status: 'no-group' }
  | { status: 'already-grouped' };

// What became of an attempted leaveGroup. not-grouped is a connected player
// who is in no group, told apart from no-player because the first is a plain
// answer to "leave what?" and the second is a player who is no longer there.
export type LeaveGroupResult =
  | { status: 'left' }
  | { status: 'no-player' }
  | { status: 'not-grouped' };

// What became of an attempted setGroupLeader. no-group is an id that names no
// current group; not-member is a player who is not in that group, which
// covers one who is not connected, since a player who is gone is in no group.
// Two answers because the first is a stale group and the second a wrong
// choice of person.
export type SetLeaderResult =
  | { status: 'set'; group: IGroupPublic }
  | { status: 'no-group' }
  | { status: 'not-member' };

// IEngineAPI is a surface of capabilities, not one method per shipped
// command. It grows a method at a time, as the engine gains more to offer
// the world — never ahead of the first world-authored command with a
// reason to call it.
export interface IEngineAPI {
  sendTo(playerId: string, output: GameOutput): void;
  broadcastToRoom(roomId: string, output: GameOutput): void;

  // Undefined, not thrown. A player can disconnect between a command
  // arriving and it executing, and that is ordinary operation for a command
  // to handle — not an exception a command author has to guard against.
  getPlayer(playerId: string): IPlayerPublic | undefined;
  getPlayerRoomId(playerId: string): string | undefined;

  // Every player currently in the game, as the public projection and nothing
  // more. It exists so a world can walk them from a hook that has no player of
  // its own, such as a world pulse. An engine that has not started answers an
  // empty list. Each call returns a fresh array, so a caller may keep it or
  // change it without affecting the engine.
  getPlayers(): IPlayerPublic[];

  // Groups: the engine owns who is with whom and how to reach them. Size
  // limits, invitations, who may lead and anything a group does together
  // are the world's rules, written from these calls. Every change takes
  // effect immediately, including from inside a hook, since no step is in
  // progress for it to wait on — like removeCharacter. Every member whose
  // view a change affects is sent the whole group on group:update, and a
  // player who leaves through leaveGroup is sent null. A member whose session
  // ends is removed after the world's onPlayerLeave, so that hook can still
  // read the group, and the members left are told; a member held for
  // reconnection stays in it. Groups live in memory: they survive a
  // reconnection within the grace period, and a stopped engine keeps none,
  // so they never survive a restart. Ids, not names: these are calls from
  // world code, and resolving a name a player typed is matchByName's job
  // over getPlayers().

  // Undefined for a player who is not connected and for one in no group.
  // Members come in join order, and a member held for reconnection is still
  // a member.
  getGroup(playerId: string): IGroupPublic | undefined;

  // The creator leads and is its only member.
  createGroup(playerId: string): CreateGroupResult;

  joinGroup(playerId: string, groupId: string): JoinGroupResult;

  // A leader leaving hands the lead to the longest-standing member left. A
  // group nobody is left in ceases to exist, and its id names nothing
  // afterwards.
  leaveGroup(playerId: string): LeaveGroupResult;

  // Naming the current leader answers set and changes nothing.
  setGroupLeader(groupId: string, playerId: string): SetLeaderResult;

  // To every member wherever they stand. An id that names no group reaches
  // nobody, the way broadcastToRoom does for an unknown room.
  broadcastToGroup(groupId: string, output: GameOutput): void;

  // The room as data, and deliberately nothing more. There is no
  // describeRoom: how a room reads is the world's to write, and IRoomState
  // is already exactly what every client receives on room:update.
  getRoom(roomId: string): IRoomState | undefined;

  // Chat transport, not a clock: the caller builds the ChatMessage,
  // timestamp included, and owns when the message happened.
  broadcastChat(roomId: string, chat: ChatMessage): void;

  // The whole move: validating the exit, updating both rooms' occupant
  // lists, and pushing the new room state to the mover. A room's
  // occupant list is now the whole record of who is there, and messages
  // find a player by walking it — so a command that performed one piece
  // of this would have to touch that bookkeeping itself, and keeping it
  // out of world-authored code is what this interface is for.
  movePlayer(playerId: string, direction: string, options?: MoveOptions): MoveResult;

  // The same move, reached by room id instead of by walking an exit: a world
  // uses it to send a defeated player to a respawn point, where no exit
  // leads. From inside a hook it defers to the next pulse exactly as
  // movePlayer does, and consecutive moves the world orders count against
  // the same limit. Asking for the room the player already stands in
  // answers moved with its state, runs no hooks and notifies nobody, since
  // nothing changed. MoveOptions means what it means for movePlayer.
  movePlayerTo(playerId: string, roomId: string, options?: MoveOptions): TeleportResult;

  // The whole interaction: resolving target against who is actually in the
  // player's room, then running the world's own hook for what that
  // character does in answer. Resolving the name is matchByName's job, not
  // a findCharacterIn added here — a command never has to walk the room
  // itself to reach it.
  interactWith(playerId: string, target: string): InteractResult;

  // Undefined for a player who is gone, the same as every other reader on
  // this interface — a disconnect between a command arriving and running
  // is ordinary operation, not a case this has to tell apart from an
  // inventory that is simply empty.
  getInventory(playerId: string): IItemPublic[] | undefined;

  // The whole take: resolving target against what is actually in the
  // player's room, refusing anything that answers not-portable, then
  // moving the instance from the room to the player's inventory.
  // Resolving the name is matchByName's job, the same as interactWith.
  takeItem(playerId: string, target: string): TakeResult;

  // The whole drop, the reverse of takeItem: resolving target against what
  // the player is carrying rather than what the room holds, then moving
  // the instance back.
  dropItem(playerId: string, target: string): DropResult;

  // createItem makes a new instance of a prototype at a place, with an id the
  // engine mints; the instance is stored and survives a restart. destroyItem
  // removes one instance for good. Both take effect immediately, including
  // from inside a hook: like removeCharacter, there is no step in progress to
  // wait on. Clients that can see the change are sent the updated room or the
  // player's inventory.
  //
  // A prototype that declares spawn and has no instance anywhere is seeded
  // again at the next boot, so a prototype meant to be consumed or dropped as
  // loot should not declare spawn.
  createItem(prototypeId: string, place: ItemPlace): CreateItemResult;
  destroyItem(place: ItemPlace, itemId: string): DestroyItemResult;

  // Values on one item instance, opaque to the engine the same as a player's:
  // the world keys and shapes them, and this is where it keeps something like
  // an expiry time on loot or the charges left on a wand. The instance is
  // addressed by the place it is in and its id, as destroyItem addresses it;
  // a player place is a connected player. Undefined for a place that cannot
  // be reached, for an instance that is not there, and for a key that was
  // never set. What comes back is frozen.
  getItemValue(place: ItemPlace, itemId: string, key: string): JsonValue | undefined;

  // no-target for a place that cannot be reached or an instance that is not
  // there, invalid-key for a blank key, invalid-value for something that is
  // not JSON or whose expanded JSON exceeds 64 KiB. The check runs at runtime
  // because world files run type-stripped. Unlike character values these are
  // stored with the instance and survive a restart, and they travel with it
  // when it is taken or dropped. Storage follows by the same autosave as
  // player values: a set changes memory at once, and the instance's values
  // are written on the configured interval and when the engine stops,
  // coalesced per instance, so a crash can lose the last interval. A
  // destroyed instance takes its values with it. Values never reach a client.
  setItemValue(place: ItemPlace, itemId: string, key: string, value: JsonValue): SetValueResult;

  // Values are opaque to the engine: the world keys and shapes them, and no
  // key carries any meaning here. Undefined for a player who is not
  // connected, the same as every other reader on this interface, and for a
  // key that was never set. What comes back is frozen, so a world changes a
  // value by setting it again, never by mutating what it read.
  getPlayerValue(playerId: string, key: string): JsonValue | undefined;

  // no-target for a player who is not connected, invalid-key for a blank
  // key, invalid-value for something that is not JSON or whose expanded
  // JSON exceeds 64 KiB. The check runs at runtime because world files run
  // type-stripped, so the compiler never saw what was passed. A set changes
  // memory at once. Storage follows by autosave: on a configurable
  // interval, when the player leaves, and when the engine stops. So a world
  // may set a value on every pulse without writing on every pulse, and a
  // crash can lose the changes of the last interval.
  setPlayerValue(playerId: string, key: string, value: JsonValue): SetValueResult;

  // A character is an NPC or an enemy, addressed by its id. Values are
  // opaque to the engine, the same as a player's: the world keys and shapes
  // them, and this is where it keeps something like a creature's current
  // hit points. Undefined for an unknown character and for a key that was
  // never set. What comes back is frozen.
  getCharacterValue(characterId: string, key: string): JsonValue | undefined;

  // no-target for an unknown character, invalid-key for a blank key,
  // invalid-value for something that is not JSON or whose expanded JSON
  // exceeds 64 KiB. The check runs at runtime because world files run
  // type-stripped. Unlike player values these are never stored: characters
  // are authored, so their values live in memory and start empty on every
  // run of the engine.
  setCharacterValue(characterId: string, key: string, value: JsonValue): SetValueResult;

  // The room a character currently stands in, by id. Undefined for an unknown
  // character and for one currently out of the world.
  getCharacterRoomId(characterId: string): string | undefined;

  // Takes a character out of the world. It stops appearing in getRoom and
  // cannot be interacted with, but its values are kept, so a world can read
  // them or bring it back. Clients in its room receive the updated room.
  // Takes effect immediately, including from inside a hook: unlike a player's
  // move there is no step in progress for it to wait on. It lasts for the
  // current run only, since every run of the engine starts with each
  // character back where its definition put it.
  removeCharacter(characterId: string): RemoveCharacterResult;

  // Puts a character in a room, including one that was removed. A character
  // already in another room moves there, and each room that changed is sent
  // its updated state. Placing it in the room it already stands in changes
  // nothing and notifies nobody. Immediate and per-run, the same as
  // removeCharacter.
  placeCharacter(characterId: string, roomId: string): PlaceCharacterResult;

  // The list replaces what the character shows, and an empty list clears it.
  // no-target for an unknown character; invalid-stats under the same rules
  // as setPlayerStats. A character out of the world keeps the list and shows
  // it when placed again, with nothing sent meanwhile. Stats are not stored
  // and start empty on every run of the engine.
  setCharacterStats(characterId: string, stats: readonly IStat[]): SetStatsResult;

  // The list replaces the whole of what that player's client holds, and an
  // empty list is valid: it clears it. no-target for a player who is not
  // connected; invalid-stats for a blank or duplicate id, a blank label, a
  // non-finite number, or a max that is not above zero. The check runs at
  // runtime because world files run type-stripped. Stats belong to the
  // session and are not stored: a world that wants them to persist keeps the
  // numbers in player values and publishes them again.
  setPlayerStats(playerId: string, stats: readonly IStat[]): SetStatsResult;

  // readonly so a command handed this API cannot register or remove
  // commands through it. The engine's own help reads the registry directly;
  // this exists for the help a world writes to replace it.
  getCommands(): readonly ICommandDef[];
}
