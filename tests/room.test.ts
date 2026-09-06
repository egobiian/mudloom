import { describe, expect, it } from 'vitest';

import type { IRoomDef, IRoomState } from '@mudloom/shared';

// Not exported from @mudloom/server's public entry point on purpose: the
// client only ever sees the IRoomState toState() builds. Imported by relative
// path straight from source rather than through the package, the same way
// @mudloom/shared is aliased to source above — there is no dist/ boundary to
// cross here at all, so a relative import is the direct route to the code
// Vitest actually runs.
import { Room } from '../packages/server/src/entities/Room.ts';

describe('Room', () => {
  it('builds from the minimal IRoomDef: id, name and exits only', () => {
    const def: IRoomDef = { id: 'cave', name: 'Cave', exits: {} };

    const room = new Room(def);

    expect(room.id).toBe('cave');
    expect(room.name).toBe('Cave');
    expect(room.exits).toEqual({});
    expect(room.start).toBe(false);
  });

  it('adds a player, and getPlayers() reflects it', () => {
    const room = new Room({ id: 'cave', name: 'Cave', exits: {} });

    room.addPlayer('player-1');

    expect(room.getPlayers()).toEqual(['player-1']);
  });

  it('does not produce two entries when the same player id is added twice', () => {
    const room = new Room({ id: 'cave', name: 'Cave', exits: {} });

    room.addPlayer('player-1');
    room.addPlayer('player-1');

    expect(room.getPlayers()).toEqual(['player-1']);
  });

  it('removes a present player and reports it absent afterwards', () => {
    const room = new Room({ id: 'cave', name: 'Cave', exits: {} });
    room.addPlayer('player-1');

    expect(room.hasPlayer('player-1')).toBe(true);

    room.removePlayer('player-1');

    expect(room.hasPlayer('player-1')).toBe(false);
    expect(room.getPlayers()).toEqual([]);
  });

  it('treats removePlayer and hasPlayer on an absent id as a no-op false', () => {
    const room = new Room({ id: 'cave', name: 'Cave', exits: {} });

    expect(room.hasPlayer('nobody')).toBe(false);
    expect(() => room.removePlayer('nobody')).not.toThrow();
    expect(room.getPlayers()).toEqual([]);
  });

  it('produces a toState() with empty npcs and enemies, and description/detail/image carried over', () => {
    const def: IRoomDef = {
      id: 'cave',
      name: 'Cave',
      exits: { north: 'exit-1' },
      description: 'A damp, dark cave.',
      detail: 'Water drips somewhere out of sight, and the air smells of moss.',
      image: 'cave.png',
    };

    const room = new Room(def);
    const state: IRoomState = room.toState();

    expect(state.npcs).toEqual([]);
    expect(state.enemies).toEqual([]);
    expect(state.description).toBe('A damp, dark cave.');
    expect(state.detail).toBe('Water drips somewhere out of sight, and the air smells of moss.');
    expect(state.image).toBe('cave.png');
  });

  it('leaves description, detail and image out of toState() entirely when the room does not declare them', () => {
    // toEqual ignores keys whose value is undefined, so it would pass whether
    // toState() left these keys out or set them to `undefined` explicitly —
    // exactly the bug this test exists to catch. The `in` operator does not:
    // it answers whether the key exists at all, undefined value or not, which
    // is the only check that fails if toState() ever regresses to
    // `state.description = undefined`.
    const room = new Room({ id: 'cave', name: 'Cave', exits: {} });

    const state: IRoomState = room.toState();

    expect('description' in state).toBe(false);
    expect('detail' in state).toBe(false);
    expect('image' in state).toBe(false);
  });

  it('reports items empty from toState(), the same shape players takes', () => {
    const room = new Room({ id: 'cave', name: 'Cave', exits: {} });

    const state: IRoomState = room.toState();

    // This case used to assert the key was absent, back when the contract had
    // not declared it. The contract now has, and the list is empty for the
    // reason players is: a room tracks what the world declares in it, and an
    // instance is recorded by a store rather than declared — so whoever holds
    // the instances is what projects them into this slot.
    expect(state.items).toEqual([]);
  });

  it('exposes the exit direction names in toState(), not the rooms they lead to', () => {
    const room = new Room({
      id: 'cave',
      name: 'Cave',
      exits: { north: 'exit-1', down: 'exit-2' },
    });

    const state = room.toState();

    expect(state.exits).toEqual(['north', 'down']);
  });

  it('does not let the exits it hands out mutate its own copy', () => {
    const defExits = { north: 'exit-1' };
    const room = new Room({ id: 'cave', name: 'Cave', exits: defExits });

    // Mutating the definition object after construction must not reach the
    // room: exits is built from a copy, not a reference.
    defExits.north = 'somewhere-else';
    expect(room.exits.north).toBe('exit-1');

    // The exits Room hands out are frozen, so writing through them throws
    // rather than silently rewiring the room.
    expect(() => {
      (room.exits as Record<string, string>).north = 'somewhere-else';
    }).toThrow();
    expect(room.exits.north).toBe('exit-1');
  });
});
