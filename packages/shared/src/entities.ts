import type { IEngineAPI } from './engine.js';

// ── Base ─────────────────────────────────────────────

// Common properties for all game entities.
export interface IEntityBase {
  id: string;
  name: string;
  description?: string;
  image?: string;
}

// ── Rooms ────────────────────────────────────────────

// Room definition (authored by the world creator).
export interface IRoomDef extends IEntityBase {
  // description is the brief line a client shows beside the room's name —
  // the same weight it carries on an NPC. detail is the full prose the
  // world's `look` command prints, falling back to description when absent.
  // Only rooms carry detail.
  detail?: string;
  start?: boolean;
  exits: Record<string, string>;
  onEnter?: (playerId: string, engine: IEngineAPI) => void;
  onLeave?: (playerId: string, engine: IEngineAPI) => void;
  // onEnter and onLeave are about a person; onPulse is not, and the missing
  // playerId is that fact written into the signature. A room pulses whether
  // or not anyone is inside it — a fire burns down in an empty room.
  //
  // The pulse number is the fact that defines this invocation, the way
  // playerId defines an onEnter, and it is passed rather than read back from
  // the engine so a world can synchronise itself: if every room counted its
  // own pulses their rhythms would drift apart, and the tavern's would land
  // on a different pulse from the cave's. Shared, `pulse % 240 === 0` is true
  // everywhere at once, with the engine holding no opinion about what 240
  // means. A world after several rhythms — combat rounds, regeneration,
  // weather — counts them all off this one number, which is why the engine
  // ships a pulse and no second clock.
  //
  // The engine comes last, as in onEnter(playerId, engine) and the planned
  // onInteract(playerId, engine): the subject of the invocation first, the
  // engine behind it. Here the subject is the pulse number.
  onPulse?: (pulse: number, engine: IEngineAPI) => void;
  // No occupant list: what is in a room is declared by the thing that is in it.
}

// Room state sent to the client (no callbacks).
export interface IRoomState extends IEntityBase {
  // Carried here because `look` runs server-side but reads the room through
  // getRoom(), which returns this interface.
  detail?: string;
  exits: string[];
  players: IPlayerPublic[];
  npcs: INPCPublic[];
  enemies: IEnemyPublic[];
}

// ── Players ──────────────────────────────────────────

// The one interface that does not extend IEntityBase: a player is not an
// authored world entity.
export interface IPlayerPublic {
  id: string;
  username: string;
}

// ── NPCs ─────────────────────────────────────────────

export interface INPCDef extends IEntityBase {
  room: string;
  dialogue?: Record<string, string>;
  onInteract?: (playerId: string, engine: IEngineAPI) => void;
}

// Dialogue, hooks and spawn room stay server-side. kind lets the client tell
// this apart from IEnemyPublic without relying on which array it arrived in.
export interface INPCPublic extends IEntityBase {
  kind: 'npc';
}

// ── Enemies ──────────────────────────────────────────

export interface IEnemyDef extends INPCDef {
  health?: number;
  damage?: number;
}

// Health and damage stay server-side, same as any NPC. kind is what the
// client switches on to draw a threat differently from a shopkeeper.
export interface IEnemyPublic extends IEntityBase {
  kind: 'enemy';
}
