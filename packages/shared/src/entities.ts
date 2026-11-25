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
  // The engine comes last, as in onEnter(playerId, engine) and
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
  items: IItemPublic[];
}

// ── Players ──────────────────────────────────────────

// The one interface that does not extend IEntityBase: a player is not an
// authored world entity.
export interface IPlayerPublic {
  id: string;
  username: string;
}

// The engine gives these no meaning. Which stats exist and what they measure
// is the world's. A stat with max is drawn as a bar by a client that can. A
// player's stats are private to that player and deliberately separate from
// IPlayerPublic, which everyone in a room sees. A character's stats are the
// opposite: public to everyone in its room.
export interface IStat {
  id: string;
  label: string;
  value: number;
  max?: number;
}

// ── Groups ───────────────────────────────────────────

// A group of players as everyone in it sees it. members is in join order, the
// order they joined, oldest first, and the leader is always one of them. It is
// built from IPlayerPublic because a member's public projection is exactly
// what the rest of the group may see; nothing private. Groups live in memory
// only and do not survive a restart of the engine, though they do survive a
// reconnection inside the grace period.
export interface IGroupPublic {
  id: string;
  leaderId: string;
  members: IPlayerPublic[];
}

// ── NPCs ─────────────────────────────────────────────

export interface INPCDef extends IEntityBase {
  room: string;
  // How many characters this one definition places in its room: a positive
  // whole number, checked at load, one when absent. Each is a separate
  // character with its own values, stats and placement. Their ids are this
  // definition's id for the first, then `id#2`, `id#3` and so on.
  count?: number;
  dialogue?: Record<string, string>;
  onInteract?: (playerId: string, engine: IEngineAPI) => void;
}

// Dialogue, hooks and spawn room stay server-side. kind lets the client tell
// this apart from IEnemyPublic without relying on which array it arrived in.
export interface INPCPublic extends IEntityBase {
  kind: 'npc';
  // The id of the definition this character was made from, always set, equal
  // to id for a definition that places one. It is what a world joins on to
  // find a character's definition, because id names one instance.
  protoId: string;
  // What a world chose to show about this character to everyone in its room,
  // such as a health bar. Absent when it has none.
  stats?: IStat[];
}

// ── Enemies ──────────────────────────────────────────

export interface IEnemyDef extends INPCDef {
  health?: number;
  damage?: number;
}

// The authored health and damage numbers stay server-side, same as any NPC;
// only what the world puts in stats is published. kind is what the client
// switches on to draw a threat differently from a shopkeeper.
export interface IEnemyPublic extends IEntityBase {
  kind: 'enemy';
  // The id of the definition this character was made from, always set, equal
  // to id for a definition that places one. It is what a world joins on to
  // find a character's definition, because id names one instance.
  protoId: string;
  // What a world chose to show about this character to everyone in its room,
  // such as a health bar. Absent when it has none.
  stats?: IStat[];
}

// ── Items ────────────────────────────────────────────

// An item is a prototype, not an object: one rusty-sword definition, as
// many swords as needed — on a floor, in an inventory, in two different
// players' hands at once. spawn is read at load, for any prototype that
// has no instances yet, and seeds one instance in each room listed;
// portable, true unless set false, is what takeItem then refuses. spawn
// never reaches the client — where a thing appears is world configuration,
// not room state.
//
// No index signature: it would defeat excess property checking on every
// literal, which is what makes a misspelled property visible at all. A
// world needing fields of its own declares its own interface extending
// this one instead — IReactive extends IEnemyDef already does the same
// for an enemy's reactions.
export interface IItemDef extends IEntityBase {
  spawn?: string[];
  portable?: boolean;
  // The one command this item proposes to whoever carries it, written as
  // the command word a player would type: equip, use. The engine gives it
  // no meaning and runs nothing from it; at load it only checks that it is
  // a single non-empty word, and passes it on to clients. A client may draw
  // a button that sends `<verb> <item name>`, and the command itself still
  // decides what happens. Absent means the item offers nothing.
  verb?: string;
}

// One instance of an IItemDef. protoId is what lets the client group
// interchangeable copies under the definition they came from, alongside
// this instance's own id.
export interface IItemPublic extends IEntityBase {
  protoId: string;
  // Mirrors IItemDef.portable. Absent means the item can be picked up; the
  // server sends it only as false, for an item takeItem would refuse as
  // not-portable. A hint for drawing, such as hiding a take button, not a
  // rule: the server still decides, exactly as before.
  portable?: boolean;
  // Mirrors IItemDef.verb. Sent only when the definition declares one. A
  // hint for drawing, such as an equip or use button, not a rule: the
  // command it names still decides what happens.
  verb?: string;
}

// Where an item instance is: on the floor of a room, by room id, or carried
// by a player, by player id. A union because an instance is in exactly one
// of the two places at any time.
export type ItemPlace = { kind: 'room'; id: string } | { kind: 'player'; id: string };

// ── World ────────────────────────────────────────────

// The optional default export of a world.ts or world.js at the root of game/:
// what a world declares about itself rather than about one room or character.
// It lives in the contract because world files run type-stripped and may only
// import @mudloom/shared.
export interface IWorldDef {
  // Runs once each time a player enters the game, new or returning, after
  // they are placed and welcomed and before the onEnter of the room they
  // arrive in, so that hook sees whatever state this one initialized. It does
  // not run when a player reconnects and takes over their own live session,
  // because that player never left.
  onPlayerJoin?: (playerId: string, engine: IEngineAPI) => void;
  // Runs once when a player's session ends, after the onLeave of the room they
  // stood in and before they are removed from it, so the engine still answers
  // about them. It runs only for a session whose onPlayerJoin ran, so a world
  // never cleans up after a player it did not set up: a join that failed
  // before reaching that hook does not produce it. A dropped connection being
  // held for reconnection does not run it until the hold expires, and a player
  // reconnecting to their own session does not run it at all, because that
  // player never left.
  onPlayerLeave?: (playerId: string, engine: IEngineAPI) => void;
  // Runs once per engine pulse for the world as a whole, with no player
  // attached, whether or not anyone is connected. Within a pulse, moves
  // scheduled by earlier hooks are carried out first, then this hook, then
  // each room's onPulse. A move requested from inside it is deferred and
  // lands on the next pulse, as with every hook. It is the place for a rhythm
  // that belongs to the world rather than to one room, such as a day and night
  // cycle. The pulse number is the same one rooms receive, so periods
  // measured against it stay in step.
  onPulse?: (pulse: number, engine: IEngineAPI) => void;
}
