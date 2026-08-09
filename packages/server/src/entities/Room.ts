import type { IRoomDef, IRoomState } from '@mudloom/shared';

// A room as the engine holds it: what the creator authored, plus the one thing
// about a room that changes while the game runs — who is standing in it.
//
// Internal to the server, and not exported from the package: the client only
// ever sees the IRoomState that toState() builds.
export class Room {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly detail?: string;
  readonly image?: string;
  // direction → roomId, a frozen copy of what the definition declared. Readonly
  // stops a write at compile time and the freeze stops it at runtime, which is
  // the half that matters for game/: Node strips its types and checks nothing,
  // so a stray write there would rewire the world and never say so.
  readonly exits: Readonly<Record<string, string>>;
  // Always answerable, unlike the optional flag on the definition: the loader
  // asks every room whether it is the start and expects exactly one yes.
  readonly start: boolean;
  // Occupancy is a question of identity, so adding the same player twice is a
  // no-op by construction. Ids, not players: there is no Player class yet.
  private readonly players = new Set<string>();

  constructor(def: IRoomDef) {
    this.id = def.id;
    this.name = def.name;
    // exactOptionalPropertyTypes: `description?: string` does not accept an
    // undefined, so each optional string is assigned only when it has a value.
    if (def.description !== undefined) {
      this.description = def.description;
    }
    if (def.detail !== undefined) {
      this.detail = def.detail;
    }
    if (def.image !== undefined) {
      this.image = def.image;
    }
    this.exits = Object.freeze({ ...def.exits });
    this.start = def.start ?? false;
  }

  addPlayer(playerId: string): void {
    this.players.add(playerId);
  }

  removePlayer(playerId: string): void {
    this.players.delete(playerId);
  }

  // A fresh array each call, so the room's own set never leaves the room.
  getPlayers(): readonly string[] {
    return [...this.players];
  }

  hasPlayer(playerId: string): boolean {
    return this.players.has(playerId);
  }

  // Built as a fresh literal rather than spread from `this`, so what the room
  // keeps to itself stays kept: `start` is the loader's business and the
  // occupant set is not a wire shape.
  toState(): IRoomState {
    const state: IRoomState = {
      id: this.id,
      name: this.name,
      // The available directions, not the map: where a door leads is the
      // world's, and the client walks by naming the direction.
      exits: Object.keys(this.exits),
      // npcs and enemies are empty because neither entity exists yet, and the
      // contract already declares both fields. players is empty for a different
      // reason: IPlayerPublic carries a username and a room tracks ids, so a
      // name invented from an id would be a wrong name on someone's screen.
      // Whoever holds the usernames is what projects them.
      players: [],
      npcs: [],
      enemies: [],
    };

    // This literal is the last place absence can still be decided: a key set to
    // undefined outlives every reader that does not go through JSON.
    if (this.description !== undefined) {
      state.description = this.description;
    }
    if (this.detail !== undefined) {
      state.detail = this.detail;
    }
    if (this.image !== undefined) {
      state.image = this.image;
    }

    return state;
  }
}
