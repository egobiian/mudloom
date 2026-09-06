import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

// Not exported from @mudloom/server's public entry point on purpose. Imported
// straight from source by relative path, same reasoning as in room.test.ts:
// there is no package boundary to cross here, so no alias is needed to land
// on the code Vitest actually runs.
import { Room } from '../packages/server/src/entities/Room.ts';
import { WorldManager } from '../packages/server/src/world/WorldManager.ts';

// Every world built here lives under the OS temp directory and is removed
// once the test that built it is done — never under the project's own
// game/rooms/, so a test never depends on (or breaks) the template world.
async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'mudloom-world-manager-'));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function writeRoom(dir: string, filename: string, def: Record<string, unknown>): Promise<void> {
  const content = `export default ${JSON.stringify(def, null, 2)};\n`;
  return writeFile(join(dir, filename), content, 'utf8');
}

// A helper rather than .rejects.toThrow(): the failure-case tests below
// assert on the exact ids and file paths a message names, which needs the
// Error object in hand rather than a pattern match against it.
async function captureError(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) {
      return error;
    }
    throw error;
  }
  throw new Error('Expected the promise to reject, but it resolved.');
}

describe('WorldManager', () => {
  it('loads rooms from a directory and returns them through getRoom()', async () => {
    await withTempDir(async (dir) => {
      await writeRoom(dir, 'start.ts', {
        id: 'start-room',
        name: 'Start Room',
        start: true,
        exits: { north: 'second-room' },
      });
      await writeRoom(dir, 'second.ts', { id: 'second-room', name: 'Second Room', exits: {} });

      const world = new WorldManager();
      await world.loadRooms(dir);

      const start = world.getRoom('start-room');
      const second = world.getRoom('second-room');

      expect(start).toBeInstanceOf(Room);
      expect(start?.name).toBe('Start Room');
      expect(second).toBeInstanceOf(Room);
      expect(second?.name).toBe('Second Room');
    });
  });

  it('getStartRoom() returns the room marked start: true', async () => {
    await withTempDir(async (dir) => {
      await writeRoom(dir, 'start.ts', { id: 'start-room', name: 'Start Room', start: true, exits: {} });
      await writeRoom(dir, 'second.ts', { id: 'second-room', name: 'Second Room', exits: {} });

      const world = new WorldManager();
      await world.loadRooms(dir);

      expect(world.getStartRoom().id).toBe('start-room');
    });
  });

  it('getRoom() returns undefined for an id no loaded room declares', async () => {
    await withTempDir(async (dir) => {
      await writeRoom(dir, 'start.ts', { id: 'start-room', name: 'Start Room', start: true, exits: {} });

      const world = new WorldManager();
      await world.loadRooms(dir);

      expect(world.getRoom('does-not-exist')).toBeUndefined();
    });
  });

  it('does not try to import a .gitkeep placeholder in the rooms directory', async () => {
    await withTempDir(async (dir) => {
      // Every one of the project's own empty content directories holds
      // exactly this file, so this is the case that matters most.
      await writeFile(join(dir, '.gitkeep'), '', 'utf8');
      await writeRoom(dir, 'start.ts', { id: 'start-room', name: 'Start Room', start: true, exits: {} });

      const world = new WorldManager();
      await world.loadRooms(dir);

      expect(world.getAllRooms().size).toBe(1);
    });
  });

  it('fails to load when two rooms declare the same id, naming both files', async () => {
    await withTempDir(async (dir) => {
      await writeRoom(dir, 'room-a.ts', { id: 'dup', name: 'Room A', exits: {} });
      await writeRoom(dir, 'room-b.ts', { id: 'dup', name: 'Room B', exits: {} });

      const world = new WorldManager();
      const error = await captureError(world.loadRooms(dir));

      expect(error.message).toContain('dup');
      expect(error.message).toContain(join(dir, 'room-a.ts'));
      expect(error.message).toContain(join(dir, 'room-b.ts'));
    });
  });

  it('fails to load when two rooms are marked start: true, naming both files', async () => {
    await withTempDir(async (dir) => {
      await writeRoom(dir, 'room-a.ts', { id: 'room-a', name: 'Room A', start: true, exits: {} });
      await writeRoom(dir, 'room-b.ts', { id: 'room-b', name: 'Room B', start: true, exits: {} });

      const world = new WorldManager();
      const error = await captureError(world.loadRooms(dir));

      expect(error.message).toContain('room-a');
      expect(error.message).toContain('room-b');
      expect(error.message).toContain(join(dir, 'room-a.ts'));
      expect(error.message).toContain(join(dir, 'room-b.ts'));
    });
  });

  it('fails from getStartRoom() when no loaded room is marked start: true', async () => {
    await withTempDir(async (dir) => {
      await writeRoom(dir, 'only.ts', { id: 'only-room', name: 'Only Room', exits: {} });

      const world = new WorldManager();
      await world.loadRooms(dir);

      let error: unknown;
      try {
        world.getStartRoom();
      } catch (thrown) {
        error = thrown;
      }

      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(message).toContain('start: true');
      expect(message).toContain(dir);
    });
  });

  it('fails to load from a missing rooms directory, naming the path it looked for', async () => {
    await withTempDir(async (dir) => {
      const missing = join(dir, 'does-not-exist');
      const world = new WorldManager();

      const error = await captureError(world.loadRooms(missing));

      expect(error.message).toContain(missing);
    });
  });

  it('does not hand out a getAllRooms() map that can empty the world', async () => {
    await withTempDir(async (dir) => {
      await writeRoom(dir, 'start.ts', { id: 'start-room', name: 'Start Room', start: true, exits: {} });

      const world = new WorldManager();
      await world.loadRooms(dir);

      const rooms = world.getAllRooms();
      // ReadonlyMap has no clear() in its type — the cast mirrors the one in
      // room.test.ts's exits check: the type says not to, and this proves
      // the copy is what makes that hold at runtime too.
      (rooms as Map<string, Room>).clear();

      expect(world.getAllRooms().size).toBe(1);
      expect(world.getRoom('start-room')).toBeInstanceOf(Room);
    });
  });
});
