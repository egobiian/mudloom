import type { IPlayerPublic, IRoomState } from './entities.js';

// ── Payloads ────────────────────────────────────────

export interface WelcomePayload {
  room: IRoomState;
  playerId: string;
  message: string;
}

export type OutputType = 'narrative' | 'error' | 'system' | 'dialogue' | 'info' | 'combat';

export interface GameOutput {
  type: OutputType;
  // Plain text, never interpreted as markup — that is what keeps a
  // player-supplied username out of an injection site.
  content: string;
  from?: string;
}

export interface ChatMessage {
  from: string;
  message: string;
  timestamp: number;
}

// The full public player, not a bare username: the client has to insert an
// entry into IRoomState.players. origin/destination are the room's display
// name, not its id — they exist to be printed.
export interface PlayerNotification {
  player: IPlayerPublic;
  origin?: string;
  destination?: string;
}

// Why a join did not happen. A union rather than a message string, so the
// client can act on the case as well as print it.
export type JoinRejection =
  | { reason: 'name-taken' }
  | { reason: 'invalid-name'; detail: string };

// ── Event Maps (socket.io typed events) ─────────────

export interface ServerToClientEvents {
  'game:welcome': (data: WelcomePayload) => void;
  'game:rejected': (data: JoinRejection) => void;
  'game:output': (data: GameOutput) => void;
  'room:chat': (data: ChatMessage) => void;
  'room:update': (data: IRoomState) => void;
  'room:playerJoined': (data: PlayerNotification) => void;
  'room:playerLeft': (data: PlayerNotification) => void;
}

export interface ClientToServerEvents {
  'player:join': (data: { username: string }) => void;
  'player:command': (data: { input: string }) => void;
}
