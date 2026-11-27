import { lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import type {
  IEngineAPI,
  IItemDef,
  INPCDef,
  IRoomDef,
  IWorldDef,
} from '@mudloom/shared';

import { Enemy } from '../entities/Enemy.js';
import type { IEnemyNumbers } from '../entities/Enemy.js';
import { runHook } from '../entities/entity-hooks.js';
import { NPC } from '../entities/NPC.js';
import { Room } from '../entities/Room.js';
import type { ILogger } from '../logging/logger.js';
import { listContentFiles } from './content-files.js';

// The two names a world may declare itself under, for the reason content-files
// accepts both extensions: a creator who ships a compiled world hands over .js,
// and nothing about the definition changes between the two.
const WORLD_FILE_NAMES = ['world.ts', 'world.js'] as const;

type WorldJoinHook = NonNullable<IWorldDef['onPlayerJoin']>;
type WorldLeaveHook = NonNullable<IWorldDef['onPlayerLeave']>;
type WorldPulseHook = NonNullable<IWorldDef['onPulse']>;

// What is kept from a world definition. Every key is always present, with the
// undefined in the type rather than in a question mark, so the loader cannot
// forget one of them: a world that declared no hook answers undefined for it.
interface IWorldHooks {
  readonly onPlayerJoin: WorldJoinHook | undefined;
  readonly onPlayerLeave: WorldLeaveHook | undefined;
  readonly onPulse: WorldPulseHook | undefined;
}

// What a message about one kind of character calls it, and the definition it
// tells the creator to write. Both come from the same fact — which directory is
// being read — so they travel together: a report about a goblin that called it
// an NPC would send its author to game/npcs/, which is a directory their
// mistake is not in.
interface ICharacterKind {
  readonly label: string;
  readonly defName: string;
}

// Lowercase for the enemy and uppercase for the NPC because both are read as
// prose in the middle of a sentence, and one of them is an acronym.
const NPC_KIND: ICharacterKind = { label: 'NPC', defName: 'INPCDef' };
const ENEMY_KIND: ICharacterKind = { label: 'enemy', defName: 'IEnemyDef' };

// The loaded world: every room the creator authored, held by id, and the one
// room a new player begins in. Each character is attached to the room its own
// definition names, because placement is declared by the thing being placed
// (§6.1) and a room is what a client asks for when it wants to know who is
// standing in it. They are indexed here by id as well, for whatever addresses
// one character without knowing where it stands.
//
// What it refuses to decide is the point. A world that contradicts itself
// throws at load naming the files that disagree, because the alternatives are
// worse than a failed startup: a room the creator wrote, discarded in silence,
// or a spawn point that comes down to the order a directory was read in.
export class WorldManager {
  private readonly rooms = new Map<string, Room>();
  // roomId -> the file that declared it. Kept so a duplicate id can name both
  // files rather than only the one that arrived second, which on its own tells
  // the creator nothing about where the other half of the mistake lives.
  private readonly sources = new Map<string, string>();
  // The rooms that declared an onPulse, in the order they loaded. Held apart
  // rather than found again on every beat: the engine pulses several times a
  // second, and walking the whole world each time to pick out the two rooms
  // that do something is work that grows with the world and produces nothing.
  // An array and not a Set because what the engine wants is to walk it in a
  // fixed order — content-files sorts the filenames, so the order rooms load in
  // is the order they pulse in, and it does not depend on the filesystem.
  private readonly pulsing: Room[] = [];
  private startRoom: { room: Room; file: string } | undefined = undefined;
  // Read back only into an error message: getStartRoom fails after loading, and
  // by then "which directory did you read?" is the creator's first question.
  // The rooms directory and no other: a character loader that pushed its own
  // path here would have getStartRoom blame game/npcs/ for a missing start flag.
  private readonly loadedFrom: string[] = [];
  // How many characters were placed, counted as they load rather than found
  // again afterwards: the index below holds both kinds together, so measuring
  // either would mean classifying every character a second time. Two counters
  // and not one, because what a creator reads back at startup has to be what
  // they wrote — thirty NPCs and no enemies is a different world from fifteen of
  // each, and one number cannot tell them apart.
  private npcCount = 0;
  private enemyCount = 0;
  // Every character by id, both kinds in one index because the id is what a
  // world addresses one by and it does not say which kind it means. Each sits
  // beside the file that declared it, so a duplicate can name both. A namespace
  // of its own: a room and a character may both be called 'well'.
  private readonly characters = new Map<string, { character: NPC; file: string }>();
  // The item definitions, held here by id and in no room, unlike the characters:
  // a prototype declares no single place — spawn may name several rooms or none
  // — and what reads one is the engine at load, pairing each stored instance
  // with the definition it was made from. The instances themselves never live
  // here; they are recorded by a store and dealt to the rooms and inventories
  // that hold them.
  private readonly itemPrototypes = new Map<string, IItemDef>();
  // itemId -> the file that declared it, kept apart from `sources` above
  // because items and rooms are different namespaces: a world naming both a
  // room and an item 'well' has made no mistake for a duplicate check to find.
  private readonly itemSources = new Map<string, string>();
  // The hooks a world file declared, each beside the file that declared it: a
  // world has no id of its own, so the path is the only name a failure report
  // can give the creator to open.
  private joinHook: { hook: WorldJoinHook; file: string } | undefined = undefined;
  private leaveHook: { hook: WorldLeaveHook; file: string } | undefined = undefined;
  private pulseHook: { hook: WorldPulseHook; file: string } | undefined = undefined;

  // A failed load leaves a half-built world behind, which is correct: every
  // failure here is a startup failure, so the caller's next move is to stop,
  // not to inspect what made it in.
  async loadRooms(dirPath: string): Promise<void> {
    const listing = await listContentFiles(dirPath);

    if (listing.status === 'missing') {
      throw new Error(
        `No rooms directory at ${listing.path}. A world with no rooms cannot be ` +
          'entered, so this is a startup failure rather than an empty world: create ' +
          'the directory and give it at least one room definition.',
      );
    }

    this.loadedFrom.push(listing.path);

    // One file at a time, in the order content-files sorted them. Awaiting the
    // imports together would register rooms in whichever order they happened to
    // resolve, which would make both the winner of a duplicate id and the file
    // named in the error depend on how fast a disk answered.
    for (const file of listing.files) {
      const def = await importRoomDef(file);
      const room = new Room(def);

      const declaredIn = this.sources.get(room.id);
      if (declaredIn !== undefined) {
        throw new Error(
          `Duplicate room id '${room.id}', declared in ${declaredIn} and in ${file}. ` +
            'An id names exactly one room; rename one of them.',
        );
      }

      if (room.start) {
        if (this.startRoom !== undefined) {
          throw new Error(
            `Two rooms are marked start: true — '${this.startRoom.room.id}' in ` +
              `${this.startRoom.file} and '${room.id}' in ${file}. Exactly one room is ` +
              'where a new player begins; unmark one of them.',
          );
        }
        this.startRoom = { room, file };
      }

      this.rooms.set(room.id, room);
      this.sources.set(room.id, file);
      if (room.hasPulseHook()) {
        this.pulsing.push(room);
      }
    }
  }

  // game/npcs/, which a world is free not to have. A missing directory is
  // nothing here and a startup failure in loadRooms above, and the difference
  // is a decision rather than an oversight: content-files reports an absent
  // directory instead of throwing in one precisely so each caller keeps its own
  // policy, and this one's is the opposite of the rule game/commands/ has. A
  // world with no characters is a quiet world; a world with no rooms cannot be
  // entered and one whose only verbs are help, who and quit cannot be played,
  // which is what makes those two the exceptions.
  //
  // Every room the world has must already be loaded when this runs. A character
  // is attached to the room its definition names, and that name is only
  // answerable once the world is whole: read halfway, a room still waiting in a
  // file further down the directory is indistinguishable from one that does not
  // exist, and the loader would reject a placement that is perfectly correct.
  async loadNPCs(dirPath: string): Promise<void> {
    this.npcCount += await this.loadCharacters(
      dirPath,
      NPC_KIND,
      (def) => (id) => new NPC(def, id),
    );
  }

  // The same read against game/enemies/, under the same policy. Two entry
  // points rather than one taking a directory name, because what differs is the
  // class that comes out: Room.addCharacter asks the object what it is instead
  // of trusting the door it arrived through, so the constructor named here is
  // what decides whether a client draws a shopkeeper or a threat.
  //
  // The shared path checks what every character has, and IEnemyDef adds health
  // and damage on top, so those two are checked here, in the one step only an
  // enemy goes through. It runs once per definition, before the constructor and
  // before placement, so a refused definition is neither built nor standing in
  // a room, and an NPC never reaches it: a stray health on one stays a field
  // nothing reads.
  async loadEnemies(dirPath: string): Promise<void> {
    this.enemyCount += await this.loadCharacters(dirPath, ENEMY_KIND, (def, file) => {
      const numbers = readEnemyNumbers(def, file);
      return (id) => new Enemy(def, id, numbers);
    });
  }

  // One body for both kinds, unlike Room's two hook methods written out side by
  // side: those differ in when the caller runs them, which is a fact only the
  // caller knows, while these differ in the build step each passes in and one
  // word in a message. A second copy would be somewhere for the two policies to
  // drift apart, and the policy is the whole of what this method is.
  //
  // prepare runs once per definition and answers with what builds one character
  // of it, so a check on the definition is not repeated for each of its count.
  //
  // Answers with how many it placed rather than counting for the callers, so
  // each adds to the counter that is its own and neither has to classify what
  // it just built a second time.
  private async loadCharacters(
    dirPath: string,
    kind: ICharacterKind,
    prepare: (def: INPCDef, file: string) => (id: string) => NPC,
  ): Promise<number> {
    const listing = await listContentFiles(dirPath);

    // Nothing read, nothing placed, and nothing to say about it: a world that
    // never wrote a character never made a mistake.
    if (listing.status === 'missing') {
      return 0;
    }

    let placed = 0;

    // One file at a time, in the order content-files sorted them, exactly as
    // the rooms are read: a room hands its characters out in the order they
    // were added, and a client draws them in that order, so awaiting the
    // imports together would order a room's occupants by how fast a disk
    // answered.
    for (const file of listing.files) {
      const def = await importCharacterDef(file, kind);
      const build = prepare(def, file);
      const count = def.count ?? 1;

      for (let ordinal = 1; ordinal <= count; ordinal += 1) {
        const character = build(ordinal === 1 ? def.id : `${def.id}#${ordinal}`);

        // Against both kinds, since an NPC and an enemy sharing an id would leave
        // a world's call addressing whichever happened to load last. A generated
        // id goes through this too, because another file may have written it.
        const declaredIn = this.characters.get(character.id)?.file;
        if (declaredIn !== undefined) {
          throw new Error(
            `Duplicate character id '${character.id}', declared in ${declaredIn} and in ` +
              `${file}. An id names exactly one character across game/npcs/ and ` +
              'game/enemies/; rename one of them.',
          );
        }

        const room = this.rooms.get(character.authoredRoomId);

        // The other failure rule, and deliberately not the one above: not
        // declaring a character is a decision, while declaring one into a room
        // that is not there is a typo, and the two are not the same mistake. A
        // world that carried on would leave that character nowhere — no error, an
        // empty room where the creator put a merchant, and nothing to search for.
        // Both ids are named because the fix is one of the two: either the room
        // was renamed or the reference was mistyped, and only the author knows
        // which.
        if (room === undefined) {
          throw new Error(
            `${file}: ${kind.label} '${character.id}' is placed in room ` +
              `'${character.authoredRoomId}', which no room in this world declares. ` +
              "A character's room names one of the rooms loaded from game/rooms/.",
          );
        }

        room.addCharacter(character);
        this.characters.set(character.id, { character, file });
        placed += 1;
      }
    }

    return placed;
  }

  // game/items/, under the character loaders' policy for a missing directory:
  // a world with nothing to pick up is a world, so nothing is read and nothing
  // is said about it. What this loads is prototypes, not placements — where
  // instances of a definition stand is recorded by a store and reconciled by
  // the engine, so nothing here builds an object or touches a room's lists.
  //
  // Every room must already be loaded, for the reason the character loaders
  // demand it: spawn names rooms, and a name is only answerable once the world
  // is whole. A spawn naming a room the world does not declare is the same
  // startup failure as a character placed in one — a typo, not a decision —
  // and carrying on would seed an instance into a room nobody can enter,
  // where it would sit unfindable with nothing to search for.
  async loadItems(dirPath: string): Promise<void> {
    const listing = await listContentFiles(dirPath);

    if (listing.status === 'missing') {
      return;
    }

    // One file at a time, in the order content-files sorted them, so the file
    // named as a duplicate's first declaration never depends on how fast a
    // disk answered.
    for (const file of listing.files) {
      const def = await importItemDef(file);

      const declaredIn = this.itemSources.get(def.id);
      if (declaredIn !== undefined) {
        throw new Error(
          `Duplicate item id '${def.id}', declared in ${declaredIn} and in ${file}. ` +
            'An id names exactly one prototype; rename one of them.',
        );
      }

      // A room repeated in spawn is deliberately not refused: each entry seeds
      // one instance, so naming a room twice is how an author starts two of
      // these there. Only the entry that answers to no room is a mistake.
      for (const roomId of def.spawn ?? []) {
        if (this.rooms.get(roomId) === undefined) {
          throw new Error(
            `${file}: item '${def.id}' spawns in room '${roomId}', which no room in ` +
              'this world declares. Each spawn entry names one of the rooms loaded ' +
              'from game/rooms/.',
          );
        }
      }

      this.itemPrototypes.set(def.id, def);
      this.itemSources.set(def.id, file);
    }
  }

  // The optional world.ts or world.js at the root of game/. Neither is a world
  // with nothing to say about itself; both is a contradiction, because which one
  // ran would come down to an order nobody chose, so it fails like a duplicate
  // id and names the two files.
  async loadWorldDef(gamePath: string): Promise<void> {
    const root = resolve(gamePath);
    const found: string[] = [];

    for (const name of WORLD_FILE_NAMES) {
      const candidate = join(root, name);
      if (await isPresent(candidate)) {
        found.push(candidate);
      }
    }

    const [file, second] = found;

    if (second !== undefined) {
      throw new Error(
        `Two world definitions, ${file} and ${second}. A world declares itself in one ` +
          'file; remove one of them.',
      );
    }

    if (file === undefined) {
      this.joinHook = undefined;
      this.leaveHook = undefined;
      this.pulseHook = undefined;
      return;
    }

    const { onPlayerJoin, onPlayerLeave, onPulse } = await importWorldHooks(file);
    this.joinHook = onPlayerJoin === undefined ? undefined : { hook: onPlayerJoin, file };
    this.leaveHook = onPlayerLeave === undefined ? undefined : { hook: onPlayerLeave, file };
    this.pulseHook = onPulse === undefined ? undefined : { hook: onPulse, file };
  }

  // Room.runEnterHook's shape and its reasons: the containment sits behind the
  // call so no call site can forget it, and a world that declared no hook is the
  // ordinary world rather than an incomplete one.
  runJoinHook(playerId: string, engine: IEngineAPI, logger: ILogger): void {
    const joinHook = this.joinHook;
    if (joinHook === undefined) {
      return;
    }

    const { hook, file } = joinHook;

    runHook({
      invoke: () => hook(playerId, engine),
      hookName: 'onPlayerJoin',
      entity: 'World',
      entityId: file,
      playerId,
      logger,
    });
  }

  // runJoinHook's shape and its reasons, for the other end of a session.
  runPlayerLeaveHook(playerId: string, engine: IEngineAPI, logger: ILogger): void {
    const leaveHook = this.leaveHook;
    if (leaveHook === undefined) {
      return;
    }

    const { hook, file } = leaveHook;

    runHook({
      invoke: () => hook(playerId, engine),
      hookName: 'onPlayerLeave',
      entity: 'World',
      entityId: file,
      playerId,
      logger,
    });
  }

  // Room.runPulseHook's shape and its reasons: no playerId goes in and none
  // comes out in a failure report, because the world pulses with nobody attached,
  // and the number is the engine's own so a world's rhythm and a room's stay in
  // step.
  runPulseHook(pulse: number, engine: IEngineAPI, logger: ILogger): void {
    const pulseHook = this.pulseHook;
    if (pulseHook === undefined) {
      return;
    }

    const { hook, file } = pulseHook;

    runHook({
      invoke: () => hook(pulse, engine),
      hookName: 'onPulse',
      entity: 'World',
      entityId: file,
      logger,
    });
  }

  // The rooms with something to do on a pulse, for the engine's loop. The array
  // itself is handed out rather than copied: it is read on every beat and never
  // written after loading, and a fresh copy several times a second would be
  // garbage produced for an answer that cannot have changed. Readonly is what
  // says so; unlike getAllRooms(), nothing here is worth defending with a copy,
  // because an emptied list costs a world its rhythm rather than its rooms.
  getPulsingRooms(): readonly Room[] {
    return this.pulsing;
  }

  getRoom(id: string): Room | undefined {
    return this.rooms.get(id);
  }

  // Throws rather than returning undefined, and it is the one reader here that
  // does: a room a player asked for may genuinely not exist, but a world with
  // nowhere to begin is unplayable, and every caller would have to answer the
  // undefined by giving up anyway.
  getStartRoom(): Room {
    if (this.startRoom !== undefined) {
      return this.startRoom.room;
    }

    const where = this.loadedFrom.join(', ');

    if (this.loadedFrom.length === 0) {
      throw new Error('No start room: no rooms have been loaded.');
    }

    if (this.rooms.size === 0) {
      throw new Error(
        `No start room: no room definitions were found in ${where}. A world needs at ` +
          'least one room, marked start: true.',
      );
    }

    throw new Error(
      `No start room: none of the ${this.rooms.size} room definitions in ${where} sets ` +
        'start: true. Exactly one room marks where a new player begins; add start: true ' +
        'to one of them.',
    );
  }

  // A copy, typed readonly. The rooms themselves are shared and mutable on
  // purpose — players come and go — but the *set* of rooms is the loaded world,
  // and a caller holding the engine's own Map could empty it in one line. The
  // type says not to; the copy means it does not matter, which is the half that
  // counts for game/, where Node strips the types and checks nothing. Callers
  // reach a single room through getRoom(), so this allocates only for the rare
  // sweep over the whole world, which is O(n) before it starts.
  getAllRooms(): ReadonlyMap<string, Room> {
    return new Map(this.rooms);
  }

  // How many rooms are loaded, without the map. /healthz reports the count on
  // every probe, and getAllRooms() answers that question by allocating a copy of
  // the whole world — a copy that exists to be measured and thrown away.
  getRoomCount(): number {
    return this.rooms.size;
  }

  // The two the loaders counted, for the line loadWorld() writes at startup.
  getNPCCount(): number {
    return this.npcCount;
  }

  getEnemyCount(): number {
    return this.enemyCount;
  }

  getCharacter(id: string): NPC | undefined {
    return this.characters.get(id)?.character;
  }

  // The characters outlive a run, being the loaded world, and what a world set
  // on them during one does not: their values and their stats. Where they stand
  // is restoreCharacterPlacement's. The engine calls both as a run begins.
  clearCharacterRuntimeState(): void {
    for (const { character } of this.characters.values()) {
      character.clearValues();
      character.clearStats();
    }
  }

  // The one route a character takes between rooms, so that its roomId and the
  // rooms' lists change together and it is never in two at once. An undefined
  // destination takes it out of the world. Answers with the room it left, which
  // is what a caller has to notify.
  moveCharacter(character: NPC, destination: Room | undefined): Room | undefined {
    const roomId = character.roomId;
    const origin = roomId === undefined ? undefined : this.rooms.get(roomId);

    origin?.removeCharacter(character.id);
    destination?.addCharacter(character);
    character.setRoomId(destination?.id);

    return origin;
  }

  // Every character back in its authored room, for the start of a run. Two
  // passes, because a room's list is ordered by arrival: emptying them all first
  // and refilling in load order is what makes each read as it did at load, even
  // for a character that left and came back to the same room. Sends nothing,
  // since this holds no connections, and with no world loaded there is nothing
  // to walk.
  restoreCharacterPlacement(): void {
    for (const { character } of this.characters.values()) {
      this.moveCharacter(character, undefined);
    }

    for (const { character } of this.characters.values()) {
      this.moveCharacter(character, this.rooms.get(character.authoredRoomId));
    }
  }

  getItemPrototype(id: string): IItemDef | undefined {
    return this.itemPrototypes.get(id);
  }

  // A copy, typed readonly, on getAllRooms()'s reasoning: the set of
  // prototypes is the loaded world. It is read once per load — the engine
  // walks it to decide what to seed — so the copy is paid for about as rarely
  // as anything can be.
  getItemPrototypes(): ReadonlyMap<string, IItemDef> {
    return new Map(this.itemPrototypes);
  }

  // For the line loadWorld() writes at startup, without the copy above.
  getItemPrototypeCount(): number {
    return this.itemPrototypes.size;
  }
}

async function importRoomDef(file: string): Promise<IRoomDef> {
  let module: unknown;

  try {
    // A file URL, not the path. import() takes a module specifier, and an
    // absolute Windows path reads as one with a protocol on the front; the
    // conversion is what makes an absolute path work on every platform.
    module = await import(pathToFileURL(file).href);
  } catch (error) {
    // A definition that throws while being imported, or that fails to parse,
    // reports as the file it is. `cause` keeps the original for anyone reading
    // a stack, and its message is inlined so the creator does not have to.
    throw new Error(`Could not load room definition ${file}: ${messageOf(error)}`, {
      cause: error,
    });
  }

  if (typeof module !== 'object' || module === null || !('default' in module)) {
    throw new Error(
      `${file} has no default export. A room file exports one IRoomDef as its ` +
        'default export: `export default myRoom;`.',
    );
  }

  const def = module.default;
  assertRoomDef(def, file);
  return def;
}

// Node type-strips game/, so a definition reaches the loader having passed no
// check at all: a mistyped export is a runtime value rather than a compiler
// error, and without this the creator's reward is a TypeError from somewhere
// inside the engine.
//
// It checks the fields whose wrong value would corrupt the world in silence,
// and only those. `description`, `detail` and `image` are left alone: a number
// where prose belongs renders as a number, which the creator sees the first
// time they walk into the room, and that field set is the one a world is most
// likely to extend. Nothing here rejects fields it does not know about — a
// world extending IRoomDef is expected to.
function assertRoomDef(value: unknown, file: string): asserts value is IRoomDef {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(
      `${file} default-exports ${describe(value)}, not a room definition. A room file ` +
        'exports one IRoomDef object as its default export.',
    );
  }

  // The id keys the world and is what a duplicate is reported about, so a room
  // without one cannot be held, let alone named in a later error.
  if (!('id' in value) || typeof value.id !== 'string' || value.id.trim() === '') {
    throw new Error(
      `${file} default-exports a room with no id. A room definition needs a non-empty ` +
        'string id, unique across game/rooms/.',
    );
  }

  const id = value.id;

  // Every client renders the name as the room's title, and there is no second
  // field to fall back on.
  if (!('name' in value) || typeof value.name !== 'string' || value.name.trim() === '') {
    throw new Error(
      `${file}: room '${id}' has no name. A room definition needs a non-empty string ` +
        'name — it is what a client shows as the room title.',
    );
  }

  // exits is the one required field a room with nowhere to go still declares,
  // as {}. Absent, it is more likely a definition half written than one that
  // meant to be a dead end.
  if (!('exits' in value)) {
    throw new Error(
      `${file}: room '${id}' declares no exits. exits maps a direction to the id of the ` +
        'room it leads to, and is {} for a room with none.',
    );
  }

  // Room spreads exits into a frozen map, and spreading anything but an object
  // is quiet nonsense: the string 'north' becomes five exits named 0 to 4, each
  // leading one letter nowhere.
  if (typeof value.exits !== 'object' || value.exits === null || Array.isArray(value.exits)) {
    throw new Error(
      `${file}: room '${id}' has ${describe(value.exits)} where its exits should be. ` +
        'exits maps a direction to the id of the room it leads to.',
    );
  }

  // A target that is not a room id is a wall the creator cannot see from the
  // file they wrote, so the direction is named: it is the key they have to fix.
  const brokenExit = findBrokenExit(value.exits);
  if (brokenExit !== undefined) {
    throw new Error(
      `${file}: room '${id}' has an exit '${brokenExit}' that does not name a room. ` +
        'Each exit maps a direction to the id of the room it leads to.',
    );
  }

  // `start` decides where every new player wakes up, through `def.start ?? false`
  // — so any truthy value marks the room, and the string 'false' marks it too.
  if ('start' in value && value.start !== undefined && typeof value.start !== 'boolean') {
    throw new Error(
      `${file}: room '${id}' has start set to ${describe(value.start)}, not a boolean. ` +
        'start: true marks the one room a new player begins in; leave it out otherwise.',
    );
  }
}

// The character equivalent of importRoomDef, and separate from it rather than
// one function taking a checker: the two differ in what they assert and in
// every word of what they say when it fails, which is most of what either does.
async function importCharacterDef(file: string, kind: ICharacterKind): Promise<INPCDef> {
  let module: unknown;

  try {
    // A file URL, not the path, for the reason importRoomDef converts one:
    // import() takes a module specifier, and an absolute Windows path reads as
    // one with a protocol on the front.
    module = await import(pathToFileURL(file).href);
  } catch (error) {
    throw new Error(`Could not load ${kind.label} definition ${file}: ${messageOf(error)}`, {
      cause: error,
    });
  }

  if (typeof module !== 'object' || module === null || !('default' in module)) {
    throw new Error(
      `${file} has no default export. An ${kind.label} file exports one ${kind.defName} ` +
        'as its default export: `export default myCharacter;`.',
    );
  }

  const def = module.default;
  assertCharacterDef(def, file, kind);
  return def;
}

// The same reason assertRoomDef exists: Node type-strips game/, so a definition
// reaches the loader having passed no check at all, and a mistyped export is a
// runtime value rather than a compiler error.
//
// It checks the fields whose wrong value would corrupt the world in silence and
// only those, so `description` and `image` are left alone here as they are
// there — a number where prose belongs renders as a number, which the creator
// sees the first time they walk in.
function assertCharacterDef(
  value: unknown,
  file: string,
  kind: ICharacterKind,
): asserts value is INPCDef {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(
      `${file} default-exports ${describe(value)}, not a character definition. An ` +
        `${kind.label} file exports one ${kind.defName} object as its default export.`,
    );
  }

  // The id is what every message about this character names, including the one
  // about its room below, so without a usable one a placement failure would
  // report a mistake in a file and be unable to say which character made it.
  if (!('id' in value) || typeof value.id !== 'string' || value.id.trim() === '') {
    throw new Error(
      `${file} default-exports an ${kind.label} with no id. A character definition needs ` +
        'a non-empty string id.',
    );
  }

  const id = value.id;

  // The name is the character, twice over: it is what a client draws, and it is
  // what a player types to reach them, since name matching is the only handle
  // anyone has on somebody standing in a room.
  if (!('name' in value) || typeof value.name !== 'string' || value.name.trim() === '') {
    throw new Error(
      `${file}: ${kind.label} '${id}' has no name. A character definition needs a ` +
        'non-empty string name — it is what a client shows and what a player types to ' +
        'reach them.',
    );
  }

  // Absent, this is the mistake the loader cannot tell from the other one: a
  // character with no room would be reported as one placed in a room called
  // 'undefined', sending its author to look for a room they never wrote.
  if (!('room' in value) || typeof value.room !== 'string' || value.room.trim() === '') {
    throw new Error(
      `${file}: ${kind.label} '${id}' declares no room. room is the id of the room the ` +
        'character stands in — placement is declared by the character, and a room lists ' +
        'no occupants.',
    );
  }

  // The loader counts up to this, so a fraction would place a number nobody
  // wrote and NaN would place nobody, in silence. Safe integers only, because
  // past them adding one stops changing the number and the count never ends.
  if (
    'count' in value &&
    value.count !== undefined &&
    (typeof value.count !== 'number' || !Number.isSafeInteger(value.count) || value.count <= 0)
  ) {
    throw new Error(
      `${file}: ${kind.label} '${id}' has count set to ${describeNumber(value.count)}, not a ` +
        'positive whole number. count is how many of this character its room starts with, ' +
        'such as 3; leave it out for one.',
    );
  }

  // NPC spreads dialogue into a frozen record, and spreading anything but an
  // object is quiet nonsense in the same way spreading a room's exits is: the
  // string 'Hello.' becomes six lines keyed 0 to 5, none of them the greeting,
  // and the character answers as though it had nothing to say.
  if ('dialogue' in value && value.dialogue !== undefined) {
    if (
      typeof value.dialogue !== 'object' ||
      value.dialogue === null ||
      Array.isArray(value.dialogue)
    ) {
      throw new Error(
        `${file}: ${kind.label} '${id}' has ${describe(value.dialogue)} where its dialogue ` +
          'should be. dialogue maps a key to a line the character says, and the greeting ' +
          'key is the one the engine reaches on its own.',
      );
    }
  }

  // NPC.interact takes the hook branch on the field being present rather than
  // on it being callable, so anything else here silences the dialogue beneath
  // it and reports once per interaction as a hook that threw — naming the
  // engine's containment, and never the file with the mistake in it.
  if (
    'onInteract' in value &&
    value.onInteract !== undefined &&
    typeof value.onInteract !== 'function'
  ) {
    throw new Error(
      `${file}: ${kind.label} '${id}' has ${describe(value.onInteract)} where its ` +
        'onInteract should be. onInteract(playerId, engine) is what the character does ' +
        'when a player interacts with them; leave it out for one that only talks.',
    );
  }
}

// Apart from assertCharacterDef because that one runs for NPCs too, and a field
// an NPC never declared is not a mistake in its file. Each number is held as
// unknown, because type stripping means IEnemyDef has promised nothing yet.
//
// Zero is refused for health and accepted for damage: a creature with no health
// is a contradiction, while one that deals no damage is a thing a world can
// want. NaN and Infinity are typeof 'number', so the type alone would pass them.
//
// Answers with what it checked, because a definition can hold a getter and a
// second read could return a number nobody validated. Only the two numbers are
// copied: the definition stays whole, with whatever else the world put on it.
function readEnemyNumbers(def: INPCDef, file: string): IEnemyNumbers {
  const health: unknown = 'health' in def ? def.health : undefined;

  if (
    health !== undefined &&
    (typeof health !== 'number' || !Number.isFinite(health) || health <= 0)
  ) {
    throw new Error(
      `${file}: enemy '${def.id}' has health set to ${describeNumber(health)}, not a ` +
        'positive finite number. health is a number above 0, such as 20; leave it out for ' +
        'an enemy without one.',
    );
  }

  const damage: unknown = 'damage' in def ? def.damage : undefined;

  if (
    damage !== undefined &&
    (typeof damage !== 'number' || !Number.isFinite(damage) || damage < 0)
  ) {
    throw new Error(
      `${file}: enemy '${def.id}' has damage set to ${describeNumber(damage)}, not a ` +
        'non-negative finite number. damage is 0 or a number above it, such as 4; leave ' +
        'it out for an enemy without one.',
    );
  }

  const numbers: IEnemyNumbers = {};

  if (typeof health === 'number') {
    numbers.health = health;
  }
  if (typeof damage === 'number') {
    numbers.damage = damage;
  }

  return numbers;
}

// describe() with the one answer that would read as nonsense here: "health set
// to a number, not a positive finite number". The value itself stays out for
// describe()'s reason.
function describeNumber(value: unknown): string {
  return typeof value === 'number' ? 'an out-of-range number' : describe(value);
}

// The item equivalent of importRoomDef, separate for the reason
// importCharacterDef is: the three differ in what they assert and in every
// word of what they say when it fails, which is most of what any of them does.
async function importItemDef(file: string): Promise<IItemDef> {
  let module: unknown;

  try {
    // A file URL, not the path, for the reason the other importers convert
    // one: import() takes a module specifier, and an absolute Windows path
    // reads as one with a protocol on the front.
    module = await import(pathToFileURL(file).href);
  } catch (error) {
    throw new Error(`Could not load item definition ${file}: ${messageOf(error)}`, {
      cause: error,
    });
  }

  if (typeof module !== 'object' || module === null || !('default' in module)) {
    throw new Error(
      `${file} has no default export. An item file exports one IItemDef as its ` +
        'default export: `export default myItem;`.',
    );
  }

  const def = module.default;
  assertItemDef(def, file);
  return def;
}

// The same reason the other two asserts exist: Node type-strips game/, so a
// definition reaches the loader having passed no check at all. It checks the
// fields whose wrong value would corrupt the world in silence and only those —
// `description` and `image` are left alone here as they are everywhere, since
// a number where prose belongs renders as a number the creator sees.
function assertItemDef(value: unknown, file: string): asserts value is IItemDef {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(
      `${file} default-exports ${describe(value)}, not an item definition. An item ` +
        'file exports one IItemDef object as its default export.',
    );
  }

  // The id keys the prototypes and is what every stored instance names, so an
  // item without one cannot be held, paired or reported about.
  if (!('id' in value) || typeof value.id !== 'string' || value.id.trim() === '') {
    throw new Error(
      `${file} default-exports an item with no id. An item definition needs a ` +
        'non-empty string id, unique across game/items/.',
    );
  }

  const id = value.id;

  // The name is the item, twice over, exactly as it is for a character: it is
  // what a client draws, and it is the only handle a player has on a thing
  // lying on a floor.
  if (!('name' in value) || typeof value.name !== 'string' || value.name.trim() === '') {
    throw new Error(
      `${file}: item '${id}' has no name. An item definition needs a non-empty string ` +
        'name — it is what a client shows and what a player types to reach it.',
    );
  }

  // spawn is read at load and seeds instances, so a wrong shape corrupts the
  // world in silence: iterated, the string 'cave' is four spawn rooms of one
  // letter each, none of them the cave.
  if ('spawn' in value && value.spawn !== undefined) {
    if (!Array.isArray(value.spawn)) {
      throw new Error(
        `${file}: item '${id}' has ${describe(value.spawn)} where its spawn should be. ` +
          'spawn lists the ids of the rooms this item starts in; leave it out for one ' +
          'that only exists where something places it.',
      );
    }

    for (const roomId of value.spawn) {
      if (typeof roomId !== 'string' || roomId.trim() === '') {
        throw new Error(
          `${file}: item '${id}' has a spawn entry that does not name a room. Each ` +
            'spawn entry is the id of a room loaded from game/rooms/.',
        );
      }
    }
  }

  // portable decides what takeItem refuses, through `portable ?? true` — so
  // the string 'false' would read as an item anybody can pocket, which is the
  // start-flag mistake with a heavier ending.
  if ('portable' in value && value.portable !== undefined && typeof value.portable !== 'boolean') {
    throw new Error(
      `${file}: item '${id}' has portable set to ${describe(value.portable)}, not a ` +
        'boolean. portable: false marks an item a take refuses; leave it out for one ' +
        'that can be picked up.',
    );
  }

  // verb reaches every client as the word a button sends ahead of the item's
  // name, so anything but one word breaks that line in silence: an empty one
  // sends the bare name as a command, and one with a space in it sends two
  // words the player never chose. The engine gives the word no other meaning,
  // so the shape is the whole of what is checked — whether a command answers
  // to it is the world's business, and a typo there fails at the click.
  // A string is shown quoted through JSON, so the space or the empty string
  // that made it wrong is visible in the message rather than read as 'a string'.
  if (
    'verb' in value &&
    value.verb !== undefined &&
    (typeof value.verb !== 'string' || !/^\S+$/.test(value.verb))
  ) {
    const shown =
      typeof value.verb === 'string' ? JSON.stringify(value.verb) : describe(value.verb);
    throw new Error(
      `${file}: item '${id}' has verb set to ${shown}, not a single ` +
        'word. verb is the one command word this item proposes to its holder, such as ' +
        "'equip' or 'use', with no spaces; leave it out for an item that offers none.",
    );
  }
}

// Whether a world file is there, with ENOENT as the only answer that means no.
// lstat rather than stat, because stat follows a symlink and reports a dangling
// one as ENOENT: a world.ts the creator can see in their editor would then be
// skipped in silence instead of failing at its import, naming the file.
async function isPresent(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

// The world equivalent of importRoomDef, answering with the hooks kept from the
// definition. Each is read here, once, so what was checked is what runs: a getter
// read again at each join, departure or pulse could hand back something else.
async function importWorldHooks(file: string): Promise<IWorldHooks> {
  let module: unknown;

  try {
    // A file URL, not the path, for the reason the other importers convert
    // one: import() takes a module specifier, and an absolute Windows path
    // reads as one with a protocol on the front.
    module = await import(pathToFileURL(file).href);
  } catch (error) {
    throw new Error(`Could not load world definition ${file}: ${messageOf(error)}`, {
      cause: error,
    });
  }

  if (typeof module !== 'object' || module === null || !('default' in module)) {
    throw new Error(
      `${file} has no default export. A world file exports one IWorldDef as its ` +
        'default export: `export default myWorld;`.',
    );
  }

  const def = module.default;

  if (!isPlainObject(def)) {
    throw new Error(
      `${file} default-exports ${describeWorldExport(def)}, not a world definition. A ` +
        'world file exports one plain IWorldDef object as its default export.',
    );
  }

  let onPlayerJoin: unknown;
  let onPlayerLeave: unknown;
  let onPulse: unknown;

  try {
    // A getter is the creator's code too, and one that throws here would
    // otherwise surface as a bare error with no file attached.
    onPlayerJoin = 'onPlayerJoin' in def ? def.onPlayerJoin : undefined;
    onPlayerLeave = 'onPlayerLeave' in def ? def.onPlayerLeave : undefined;
    onPulse = 'onPulse' in def ? def.onPulse : undefined;
  } catch (error) {
    throw new Error(`Could not load world definition ${file}: ${messageOf(error)}`, {
      cause: error,
    });
  }

  assertJoinHook(onPlayerJoin, file);
  assertLeaveHook(onPlayerLeave, file);
  assertPulseHook(onPulse, file);
  return { onPlayerJoin, onPlayerLeave, onPulse };
}

// Stricter than the other definitions' object check, because nothing else here
// would catch the difference: a world has no required field, so a Map or a class
// instance would pass as a world that declares nothing, and its author would
// never learn why the hook they wrote does not run.
function isPlainObject(value: unknown): value is object {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// describe() with the two answers it has no grammar for at this call site: the
// objects that reach here are the ones that are not plain, and `export default
// undefined` is a value rather than "a undefined".
function describeWorldExport(value: unknown): string {
  if (value === undefined) {
    return 'undefined';
  }
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return 'a non-plain object';
  }
  return describe(value);
}

// Refused at load because runHook would otherwise report it once per join, as a
// hook that threw, naming the containment rather than the mistake.
function assertJoinHook(value: unknown, file: string): asserts value is WorldJoinHook | undefined {
  if (value !== undefined && typeof value !== 'function') {
    throw new Error(
      `${file}: the world has ${describe(value)} where its onPlayerJoin should be. ` +
        'onPlayerJoin(playerId, engine) is what the world does each time a player enters ' +
        'the game; leave it out for a world with nothing to do then.',
    );
  }
}

// Refused at load for assertJoinHook's reason, once per departure instead.
function assertLeaveHook(
  value: unknown,
  file: string,
): asserts value is WorldLeaveHook | undefined {
  if (value !== undefined && typeof value !== 'function') {
    throw new Error(
      `${file}: the world has ${describe(value)} where its onPlayerLeave should be. ` +
        "onPlayerLeave(playerId, engine) is what the world does each time a player's " +
        'session ends; leave it out for a world with nothing to do then.',
    );
  }
}

// Refused at load for assertJoinHook's reason, and with more at stake: a join is
// occasional, while a pulse would repeat the same misleading report several
// times a second for as long as the server stayed up.
function assertPulseHook(
  value: unknown,
  file: string,
): asserts value is WorldPulseHook | undefined {
  if (value !== undefined && typeof value !== 'function') {
    throw new Error(
      `${file}: the world has ${describe(value)} where its onPulse should be. ` +
        'onPulse(pulse, engine) is what the world as a whole does on every engine pulse, ' +
        'whether or not anyone is connected; leave it out for a world with no rhythm of ' +
        'its own.',
    );
  }
}

// The first direction whose target is not a room id, or undefined when every
// exit leads somewhere nameable. Whether the room it names exists is not asked
// here: that is a question about the whole world rather than about one file, and
// it belongs with the code that walks an exit.
function findBrokenExit(exits: object): string | undefined {
  for (const [direction, target] of Object.entries(exits)) {
    if (typeof target !== 'string' || target.trim() === '') {
      return direction;
    }
  }
  return undefined;
}

// Enough of a value to recognise the mistake, and none of the value itself: a
// definition's contents belong in the creator's editor, not in a log line.
function describe(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return 'an array';
  }
  return `a ${typeof value}`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
