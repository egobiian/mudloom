import type { IEngineAPI, INPCPublic, IRoomDef, IRoomState } from '@mudloom/shared';

import type { ILogger } from '../logging/logger.js';
// A value import and not a type-only one, alone among the entity imports here:
// addCharacter classifies with `instanceof`, which needs the class itself at
// runtime rather than only its shape at compile time.
import { Enemy } from './Enemy.js';
import type { EntityHook } from './entity-hooks.js';
import { runHook } from './entity-hooks.js';
import type { Item } from './Item.js';
import type { NPC } from './NPC.js';

// A room as the engine holds it: what the creator authored, plus who and what
// is in it now — the players, the items on its floor, and the characters, which
// start where their own definitions put them and which a world may move or take
// out during a run.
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
  // Who else stands here, and stored differently from the players above on
  // purpose. A character's definition declares where it starts and is the source
  // of truth (§9.1), so these fill as the world loads and change afterwards only
  // when a world moves a character. Arrays rather than Sets because no reconnect
  // offers the same character twice: WorldManager.moveCharacter is the one route
  // between rooms, and it takes a character out of one before adding it to the
  // next.
  //
  // Two lists rather than one, split where the character arrives instead of on
  // the way out: see addCharacter.
  private readonly npcs: NPC[] = [];
  private readonly enemies: Enemy[] = [];
  // The instances standing on this floor: the in-memory mirror of the rows
  // whose stored holder is this room. The engine deals them out once, at load,
  // and from then on this list is the record — a take edits it and writes the
  // change through, and nothing ever asks the store where an item is between
  // boots. Not a Set like the players, because two instances of one prototype
  // are distinct objects that come and go: an array, removed from by id, as the
  // character lists are.
  private readonly items: Item[] = [];
  // The two hooks the definition declared, and the only part of a room that is
  // code rather than data. Private, unlike every field above: the room is what
  // holds them, so the room is what decides they are never called bare, and a
  // field a caller could reach is an invitation to skip the containment the
  // methods below exist to apply (§8.1).
  private readonly onEnter?: EntityHook;
  private readonly onLeave?: EntityHook;
  // Not an EntityHook: that type exists because onEnter, onLeave and the
  // onInteract to come share one signature, and this one deliberately does not
  // — it is handed a pulse number where they are handed a player. Read off the
  // contract all the same, so the day the signature moves this stops compiling
  // instead of quietly disagreeing with it.
  private readonly onPulse?: NonNullable<IRoomDef['onPulse']>;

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
    // Assigned only when declared, exactly as the optional strings are and for
    // the same reason: exactOptionalPropertyTypes does not accept an undefined
    // where an optional property is declared.
    if (def.onEnter !== undefined) {
      this.onEnter = def.onEnter;
    }
    if (def.onLeave !== undefined) {
      this.onLeave = def.onLeave;
    }
    if (def.onPulse !== undefined) {
      this.onPulse = def.onPulse;
    }
  }

  // Whether this room has anything to do on a pulse. Asked once, when the world
  // loads, so the engine can hold the handful of rooms that answer yes instead
  // of walking every room in the world on every beat to find them.
  hasPulseHook(): boolean {
    return this.onPulse !== undefined;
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

  // One door for both kinds, and the classification is the whole reason there
  // is only one. An addNPC beside an addEnemy would each accept an enemy —
  // Enemy extends NPC, so to the compiler an enemy is an NPC — and filing one
  // through the wrong door would typecheck, with the cost landing on a player:
  // a monster listed calmly among the shopkeepers, drawn by the client as one.
  // `instanceof Enemy` asks the object what it is instead of trusting the
  // method it came through, which puts that mistake out of reach rather than
  // merely discouraging it.
  addCharacter(character: NPC): void {
    if (character instanceof Enemy) {
      this.enemies.push(character);
      return;
    }

    this.npcs.push(character);
  }

  // By id, and through both lists because an id does not say which kind it
  // names. Quiet on an id this room does not hold, as removeItem is.
  removeCharacter(characterId: string): void {
    const npcIndex = this.npcs.findIndex((npc) => npc.id === characterId);
    if (npcIndex !== -1) {
      this.npcs.splice(npcIndex, 1);
      return;
    }

    const enemyIndex = this.enemies.findIndex((enemy) => enemy.id === characterId);
    if (enemyIndex !== -1) {
      this.enemies.splice(enemyIndex, 1);
    }
  }

  // A fresh array each call, exactly as getPlayers() hands one back and for the
  // same reason: the room's own lists never leave the room. The two categories
  // come back apart and correctly typed, because a caller after one of them
  // never wants the other mixed in.
  getNPCs(): readonly NPC[] {
    return [...this.npcs];
  }

  getEnemies(): readonly Enemy[] {
    return [...this.enemies];
  }

  addItem(item: Item): void {
    this.items.push(item);
  }

  // By id, because that is what the caller holds by the time it wants one gone:
  // a name was already resolved to an instance, and two copies of one prototype
  // share the name that would otherwise be ambiguous. Quiet on an id this room
  // does not hold, the same silence removePlayer gives one.
  removeItem(itemId: string): void {
    const index = this.items.findIndex((item) => item.id === itemId);
    if (index !== -1) {
      this.items.splice(index, 1);
    }
  }

  // A fresh array each call, like every list this room hands out: its own
  // never leaves the room.
  getItems(): readonly Item[] {
    return [...this.items];
  }

  // Both kinds together, for the caller holding a name rather than a category.
  // Somebody who types a name has not said which list they meant, and reaching
  // a goblin has to cost exactly what reaching a merchant costs — so name
  // matching walks one list, and the split above stays what it is for, which is
  // how the two are drawn.
  getCharacters(): readonly NPC[] {
    return [...this.npcs, ...this.enemies];
  }

  // The only way onEnter is ever run. GameEngine.movePlayer and
  // ConnectionHandler are designed never to reach a definition's hook
  // themselves, and a method is what makes that hold rather than merely ask for
  // it: with the containment behind the call instead of beside it, no call site
  // — including the ones not written yet — gets the chance to forget it (§8.1).
  //
  // Silent when the room declares none. That is the ordinary room and not an
  // incomplete one, so there is nothing to report and nobody expecting it.
  //
  // The logger is a parameter rather than a field, which is the one real choice
  // here. A Room is built by WorldManager out of a definition and nothing else,
  // so a field means threading a logger through the loader and storing the same
  // reference on every room in the world for the sake of two methods, while
  // both callers already hold the engine's own. Defaulting to consoleLogger
  // instead would be worse than either: a caller who silenced the engine would
  // still find the rooms writing to the stream they silenced.
  //
  // Positional and not an options object, unlike runHook's own arguments: these
  // three types are pairwise distinct, so a swap does not compile, and in this
  // order they read as the hook's own signature with the containment's one
  // requirement behind it.
  runEnterHook(playerId: string, engine: IEngineAPI, logger: ILogger): void {
    // Copied to a local before the guard, and that is not style: the containment
    // is handed a closure, and TypeScript does not carry a narrowing of
    // `this.onEnter` into one. A local it can narrow is what keeps this free of
    // the non-null assertion the alternative would need.
    const onEnter = this.onEnter;
    if (onEnter === undefined) {
      return;
    }

    // IEngineAPI and never GameEngine: the contract is what the hook signature
    // takes, and a room reaching for the engine class would point the entity
    // layer's dependency back at the thing that builds it.
    runHook({
      invoke: () => onEnter(playerId, engine),
      hookName: 'onEnter',
      entity: 'Room',
      entityId: this.id,
      playerId,
      logger,
    });
  }

  // The same for onLeave, written out rather than folded into one method taking
  // the hook's name: a caller free to name the hook is a caller free to name
  // the wrong one, and the two differ in when they are called, which is a fact
  // about the mover's position that only the caller knows (§8.1).
  runLeaveHook(playerId: string, engine: IEngineAPI, logger: ILogger): void {
    const onLeave = this.onLeave;
    if (onLeave === undefined) {
      return;
    }

    runHook({
      invoke: () => onLeave(playerId, engine),
      hookName: 'onLeave',
      entity: 'Room',
      entityId: this.id,
      playerId,
      logger,
    });
  }

  // The third, and the one that is about the room rather than about anybody in
  // it: no playerId goes in, and none comes out in a failure report, because
  // there was never a player to name. The pulse number is passed straight
  // through — what a world counts its own rhythms against is the engine's
  // count, not one the room keeps for itself, or two rooms sharing a rhythm
  // would drift apart and stop sharing it.
  runPulseHook(pulse: number, engine: IEngineAPI, logger: ILogger): void {
    const onPulse = this.onPulse;
    if (onPulse === undefined) {
      return;
    }

    runHook({
      invoke: () => onPulse(pulse, engine),
      hookName: 'onPulse',
      entity: 'Room',
      entityId: this.id,
      logger,
    });
  }

  // Built as a fresh literal rather than spread from `this`, so what the room
  // keeps to itself stays kept: `start` is the loader's business, and neither
  // the occupant set nor the character lists are wire shapes — those hold
  // server classes, with dialogue, hooks and health behind them.
  toState(): IRoomState {
    // Projected before the literal, because the plain-NPC list needs a step the
    // enemy list does not. These are typed NPC, and NPC.toPublic() is declared
    // as the pair INPCPublic | IEnemyPublic — it has to be, since IEnemyPublic
    // is a sibling of INPCPublic and not an extension of it, so Enemy's
    // override can only narrow against a declaration wide enough to contain it
    // (§6.1). This list holds no enemies by construction: addCharacter sent
    // every one of them to the other one. That invariant lives in a branch the
    // type system cannot follow, so it is narrowed on `kind`, which is the
    // field's entire job. A cast would silence the same line while claiming
    // nothing, and would put anything that slipped through on the wire under
    // the wrong category; this leaves it out instead.
    const npcs: INPCPublic[] = [];
    for (const npc of this.npcs) {
      const projected = npc.toPublic();
      if (projected.kind === 'npc') {
        npcs.push(projected);
      }
    }

    const state: IRoomState = {
      id: this.id,
      name: this.name,
      // The available directions, not the map: where a door leads is the
      // world's, and the client walks by naming the direction.
      exits: Object.keys(this.exits),
      // players is empty because IPlayerPublic carries a username and a room
      // tracks ids, so a name invented from an id would be a wrong name on
      // someone's screen. Whoever holds the usernames is what projects them.
      players: [],
      // Kept apart all the way to the wire, which is why the contract declares
      // two lists: a client can present a shopkeeper differently from something
      // that attacks you, and one list of the same shape would leave it
      // guessing. Enemy's override already narrows, so this side needs none of
      // the work above.
      npcs,
      enemies: this.enemies.map((enemy) => enemy.toPublic()),
      // Projected by the thing that holds them, which is now this room: the
      // engine read the store once at load and stood each floor instance
      // here, so the list above is the record and nothing consults a store to
      // answer for it. Unlike players, no other holder of names has to step
      // in — an item's name came from its prototype and is already on it.
      items: this.items.map((item) => item.toPublic()),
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
