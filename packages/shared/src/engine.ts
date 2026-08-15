import type { ICommandDef } from './commands.js';
import type { IPlayerPublic, IRoomState } from './entities.js';
import type { ChatMessage, GameOutput } from './events.js';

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

  // readonly so a command handed this API cannot register or remove
  // commands through it. The engine's own help reads the registry directly;
  // this exists for the help a world writes to replace it.
  getCommands(): readonly ICommandDef[];
}
