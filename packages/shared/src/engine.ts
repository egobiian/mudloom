import type { ICommandDef } from './commands.js';
import type { IPlayerPublic, IRoomState } from './entities.js';
import type { ChatMessage, GameOutput } from './events.js';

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

// IEngineAPI is a surface of capabilities, not one method per shipped
// command. It grows one phase at a time as the engine gains more to offer
// the world, and this is the phase that gives a world-authored command
// something to call.
export interface IEngineAPI {
  sendTo(playerId: string, output: GameOutput): void;
  broadcastToRoom(roomId: string, output: GameOutput): void;

  // Undefined, not thrown. A player can disconnect between a command
  // arriving and it executing, and that is ordinary operation for a command
  // to handle — not an exception a command author has to guard against.
  getPlayer(playerId: string): IPlayerPublic | undefined;
  getPlayerRoomId(playerId: string): string | undefined;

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

  // readonly so a command handed this API cannot register or remove
  // commands through it. The engine's own help reads the registry directly;
  // this exists for the help a world writes to replace it.
  getCommands(): readonly ICommandDef[];
}
