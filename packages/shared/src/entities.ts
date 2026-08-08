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
