import { pathToFileURL } from 'node:url';

import type { IRoomDef } from '@mudloom/shared';

import { Room } from '../entities/Room.js';
import { listContentFiles } from './content-files.js';

// The loaded world: every room the creator authored, held by id, and the one
// room a new player begins in.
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
  private readonly loadedFrom: string[] = [];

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
