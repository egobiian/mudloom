import type { IGroupPublic, IItemPublic, IPlayerPublic, IRoomState, IStat } from './entities.js';

// ── Payloads ────────────────────────────────────────

// Bumped only when a change to these event maps breaks compatibility —
// never on a release.
export const PROTOCOL_VERSION = 1;

export interface WelcomePayload {
  room: IRoomState;
  playerId: string;
  // number, not the literal 1: the whole point is that the two sides can
  // disagree about its value.
  protocol: number;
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

// Sent to everyone in the character's room. The list replaces what the client
// holds for that character, and an empty list clears it. A message of its own
// rather than a room:update because a value that changes on every hit must
// not resend the whole room.
export interface CharacterStatsPayload {
  characterId: string;
  stats: IStat[];
}

// Why a join did not happen. A union rather than a message string, so the
// client can act on the case as well as print it. stale-client carries the
// version the server expects, so the client can say what to do about it
// rather than only that something is wrong.
export type JoinRejection =
  | { reason: 'name-taken' }
  | { reason: 'invalid-name'; detail: string }
  | { reason: 'stale-client'; expected: number }
  // The server is up but its world has not finished loading, so there is
  // nowhere yet to put a player. Nothing about the join was wrong: the same one
  // sent a moment later succeeds.
  | { reason: 'not-ready' }
  // The game already holds as many players as it was built to. Nothing about
  // the join was wrong either: the same one succeeds once somebody has left.
  | { reason: 'full' };

// ── Event Maps (socket.io typed events) ─────────────

export interface ServerToClientEvents {
  'game:welcome': (data: WelcomePayload) => void;
  'game:rejected': (data: JoinRejection) => void;
  'game:output': (data: GameOutput) => void;
  'room:chat': (data: ChatMessage) => void;
  'room:update': (data: IRoomState) => void;
  // The whole inventory, authoritative and replacing what the client
  // holds — the same rule room:update already follows for a room.
  'inventory:update': (data: IItemPublic[]) => void;
  // The whole list, authoritative and replacing what the client holds — the
  // same rule inventory:update follows.
  'player:stats': (data: IStat[]) => void;
  // Sent to everyone in the character's room; see CharacterStatsPayload.
  'character:stats': (data: CharacterStatsPayload) => void;
  // The whole group, authoritative and replacing what the client holds — the
  // same rule inventory:update follows. Sent to every member a change
  // affects, and behind every welcome, null included, so a client that stayed
  // open across sessions never keeps a stale group. null tells a client its
  // player is in no group, and it is what someone who left is sent.
  'group:update': (data: IGroupPublic | null) => void;
  'room:playerJoined': (data: PlayerNotification) => void;
  'room:playerLeft': (data: PlayerNotification) => void;
  // No payload: today a session only ends because the player asked, by
  // quitting, so a reason field would be one nothing reads. A reason arrives
  // with the first ending that needs telling apart from another — kicked, an
  // idle timeout — and not before. Sent ahead of the close, so that a client
  // is told the session is over rather than having to infer it from the shape
  // of the closing — which is a thing every transport spells differently.
  'game:ended': () => void;
}

export interface ClientToServerEvents {
  // protocol is a handshake, not a version banner. The maps are shared at build
  // time, so the two ends normally agree and this field does nothing; in
  // production a cached client bundle outlives a deploy, and without the check
  // the mismatch surfaces as undefined fields and silent failures.
  //
  // A name and nothing else: there is no credential and no way to claim a
  // session that is still connected. A join for a name already playing is
  // answered name-taken, whoever sends it, until that session ends — the engine
  // cannot tell the same person reconnecting from anyone else who typed the
  // name, so it does not try. A world that needs more than that adds accounts.
  'player:join': (data: { username: string; protocol: number }) => void;
  'player:command': (data: { input: string }) => void;
}
