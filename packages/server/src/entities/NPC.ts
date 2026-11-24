import type {
  IEnemyPublic,
  IEngineAPI,
  INPCDef,
  INPCPublic,
  IStat,
  JsonValue,
} from '@mudloom/shared';

import type { ILogger } from '../logging/logger.js';
import type { EntityHook } from './entity-hooks.js';
import { runHook } from './entity-hooks.js';

// A character as the engine holds it: what the creator authored, plus what a
// run changes. The authored fields never change while the game runs, and that
// includes the room the definition starts it in: the definition is the source
// of truth, so nothing stored can drift from it (§9.1). Where the character
// stands now, the values the world keeps on it and the stats it shows are
// runtime state, held in memory only: every run of the engine puts it back in
// its authored room with no values and no stats.
//
// Internal to the server, and not exported from the package: the client only
// ever sees the INPCPublic that toPublic() builds.
export class NPC {
  // This one character. A definition with a count makes several, so only
  // protoId is sure to be the id the creator wrote.
  readonly id: string;
  readonly protoId: string;
  readonly name: string;
  readonly description?: string;
  readonly image?: string;
  // Where the definition starts this character, kept apart from where it stands
  // now so that a run can put it back. The definition calls this `room`; on this
  // side of the loader that name would read as the Room itself, and what a
  // character holds is an id. A starting place is declared once, by the thing
  // being placed: a room definition lists no occupants.
  readonly authoredRoomId: string;
  // Undefined while the character is out of the world. Private behind the roomId
  // getter, because this and the room's own list have to agree, and a field
  // anything could assign is a way to change one without the other.
  private currentRoomId: string | undefined;
  // Private, for the reason Room keeps its hooks private: this class is what
  // decides how the lines are used — which key is conventional, and whether it
  // is reached at all — and a field a caller could read is an invitation to
  // speak for the character while skipping the ordering interact() applies.
  //
  // Frozen the way Room freezes its exits, and the freeze is again the half
  // that matters for game/: Node strips its types and checks nothing, so a
  // stray write there would give a character lines it was never loaded with
  // and never say so.
  private readonly dialogue?: Readonly<Record<string, string>>;
  // The one hook a character declares, and the only part of it that is code
  // rather than data. Private like Room's, so it is never called bare: the
  // containment sits behind interact() instead of beside it (§8.1).
  private readonly onInteract?: EntityHook;
  // The world's own state for this character, under the world's own keys. Often
  // what a client must not read, such as a creature's current hit points, so
  // toPublic() never touches it. Every value is frozen before it arrives, which
  // is what lets getValue hand it out without a copy.
  private readonly values = new Map<string, JsonValue>();
  // What the world chose to show about this character, and the opposite of the
  // values above: everyone in its room is sent this list.
  private stats: IStat[] = [];

  // The id is passed in because which of a definition's characters this is
  // depends on the loader's count, which nothing in the definition can answer.
  constructor(def: INPCDef, id: string = def.id) {
    this.id = id;
    this.protoId = def.id;
    this.name = def.name;
    // exactOptionalPropertyTypes: `description?: string` does not accept an
    // undefined, so each optional value is assigned only when there is one.
    if (def.description !== undefined) {
      this.description = def.description;
    }
    if (def.image !== undefined) {
      this.image = def.image;
    }
    this.authoredRoomId = def.room;
    this.currentRoomId = def.room;
    if (def.dialogue !== undefined) {
      this.dialogue = Object.freeze({ ...def.dialogue });
    }
    if (def.onInteract !== undefined) {
      this.onInteract = def.onInteract;
    }
  }

  get roomId(): string | undefined {
    return this.currentRoomId;
  }

  // Records where the character stands and touches no room. Called only from
  // WorldManager.moveCharacter, which changes the rooms' lists in the same step.
  setRoomId(roomId: string | undefined): void {
    this.currentRoomId = roomId;
  }

  // Three answers, tried in a fixed order, and the order is the whole design
  // (§8.1). Each tier is the last word when it applies: nothing falls through
  // to the one below it once something has been said.
  //
  // The logger is a parameter rather than a field, exactly as Room's hook
  // methods take one and for the same reasons: a character is built out of a
  // definition and nothing else, the caller already holds the engine's own,
  // and defaulting to consoleLogger would leave a silenced engine's characters
  // writing to the stream that was silenced.
  interact(playerId: string, engine: IEngineAPI, logger: ILogger): void {
    // Copied to a local before the guard, as Room's hook methods do: the
    // containment is handed a closure, and TypeScript does not carry a
    // narrowing of `this.onInteract` into one.
    const onInteract = this.onInteract;

    // First, and outright. Somebody who wrote onInteract is taking the whole
    // interaction, so a line of the engine's own alongside it would be talking
    // over them — and a character meant to answer by moving, by handing
    // something over, or by saying nothing at all would have no way to ask for
    // the silence.
    if (onInteract !== undefined) {
      // Through runHook and never a try/catch here: one route into
      // world-authored code is what that file exists for, and a second one
      // written locally would relearn half of what it already knows.
      // IEngineAPI and never GameEngine, so the entity layer's dependency does
      // not point back at the thing that builds it.
      runHook({
        invoke: () => onInteract(playerId, engine),
        hookName: 'onInteract',
        entity: this.hookEntityLabel(),
        entityId: this.id,
        playerId,
        logger,
      });
      return;
    }

    // Second, the conventional key: one line of text and no code is what a
    // creator writes to give a character something to say. Sent as the
    // character speaking rather than narrated about them — `from` is what a
    // client needs to draw speech as speech, and it carries the name the world
    // gave, never an id.
    const greeting = this.dialogue?.greeting;
    if (greeting !== undefined) {
      engine.sendTo(playerId, {
        type: 'dialogue',
        content: greeting,
        from: this.name,
      });
      return;
    }

    // Third, because a player who typed a command at somebody is owed an
    // answer: silence reads as an engine that broke, not as a character with
    // nothing to say, and they would type it again to find out which.
    //
    // Narrative and not dialogue, with no `from`. This is the engine reporting
    // what happened, and giving the character a voice — a shrug, a grunt, a
    // turned back — would be the engine inventing a personality for somebody
    // the world creator has not finished writing.
    engine.sendTo(playerId, {
      type: 'narrative',
      content: `${this.name} does not respond.`,
    });
  }

  getValue(key: string): JsonValue | undefined {
    return this.values.get(key);
  }

  // Takes a value already validated and frozen: deciding what a world may store
  // is the engine's, at the one boundary world-authored code calls through.
  setValue(key: string, value: JsonValue): void {
    this.values.set(key, value);
  }

  clearValues(): void {
    this.values.clear();
  }

  // Replaces the list with a copy, so a caller keeping the array it passed in
  // holds nothing that reaches this one.
  setStats(stats: readonly IStat[]): void {
    this.stats = stats.map(copyStat);
  }

  // Fresh objects and not only a fresh array: a stat is plain data with public
  // fields, so a shallow copy would let a reader rewrite what the next is told.
  getStats(): IStat[] {
    return this.stats.map(copyStat);
  }

  clearStats(): void {
    this.stats = [];
  }

  // What a failed onInteract is blamed on. A method rather than a literal at
  // the call site so that Enemy can answer for itself (§8.1): the two share
  // this code, and a creator sent to the NPC class by a report about their
  // goblin has been sent to a file that is fine. protected, because the label
  // is nothing outside this pair has a use for.
  protected hookEntityLabel(): string {
    return 'NPC';
  }

  // What this builds is an INPCPublic exactly — the base entity, the kind, the
  // definition's id and any stats the world published — and the local below is
  // typed as one so the compiler says so. The signature is the pair, and that
  // is where the sibling contract shows through into this class: Enemy extends
  // NPC, so a reference typed NPC may be holding an enemy, and IEnemyPublic is
  // deliberately not an INPCPublic (§6.1) — an override narrowing the return to
  // IEnemyPublic only typechecks against a declaration wide enough to contain
  // it. Enemy's is narrow, so a caller holding an enemy gets IEnemyPublic and
  // nothing else; a caller holding a character switches on `kind`, which is the
  // whole reason the field is there.
  //
  // Built as a fresh literal rather than spread from `this`, the way
  // Room.toState() builds its own — and here the spread would do real damage
  // rather than merely too much: `private` is a compile-time word, so
  // `{ ...this }` puts the dialogue, the hook and the spawn room on the wire,
  // typed as though they were not there.
  toPublic(): INPCPublic | IEnemyPublic {
    const npc: INPCPublic = {
      id: this.id,
      name: this.name,
      // The client's discriminant, and the reason INPCPublic and IEnemyPublic
      // are siblings rather than a hierarchy: which array a character arrived
      // in is not something the client should have to rely on.
      kind: 'npc',
      protoId: this.protoId,
    };

    // This literal is the last place absence can still be decided: a key set to
    // undefined outlives every reader that does not go through JSON.
    if (this.description !== undefined) {
      npc.description = this.description;
    }
    if (this.image !== undefined) {
      npc.image = this.image;
    }
    // Only a list with something in it, so a character showing nothing has no
    // key at all rather than an empty one.
    const stats = this.getStats();
    if (stats.length > 0) {
      npc.stats = stats;
    }

    return npc;
  }
}

// Field by field, with max assigned only when there is one: under
// exactOptionalPropertyTypes an absent max and one holding undefined are
// different things, and only the first is an IStat.
function copyStat(stat: IStat): IStat {
  const copy: IStat = { id: stat.id, label: stat.label, value: stat.value };
  if (stat.max !== undefined) {
    copy.max = stat.max;
  }
  return copy;
}
