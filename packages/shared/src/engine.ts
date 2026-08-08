import type { GameOutput } from './events.js';

// IEngineAPI is a surface of capabilities, not one method per shipped
// command. It grows one phase at a time as the engine gains more to offer
// the world; this is its minimal form.
export interface IEngineAPI {
  sendTo(playerId: string, output: GameOutput): void;
  broadcastToRoom(roomId: string, output: GameOutput): void;
}
