import type { IEngineAPI } from '@mudloom/shared';

// The one place in tests/ that spells out every method of IEngineAPI. Each
// suite that needs a stand-in builds it on this and overrides only what it
// records or answers, so a method added to the interface breaks typecheck
// here once instead of in every suite that fakes an engine.
//
// Not a *.test.ts file on purpose: vitest only collects that suffix, so this
// is a helper the suites import, never a suite of its own.
//
// Every default is the answer of an engine with no world and nobody in it:
// readers find nothing, and an operation answers the member of its result
// type that says the player is gone, which every caller already has to
// handle. A test that cares what an operation did passes its own.
export function createStubEngine(overrides: Partial<IEngineAPI> = {}): IEngineAPI {
  return {
    sendTo: () => {},
    broadcastToRoom: () => {},
    getPlayer: () => undefined,
    getPlayerRoomId: () => undefined,
    getPlayers: () => [],
    getRoom: () => undefined,
    broadcastChat: () => {},
    movePlayer: () => ({ status: 'no-player' }),
    movePlayerTo: () => ({ status: 'no-player' }),
    interactWith: () => ({ status: 'no-player' }),
    getInventory: () => undefined,
    takeItem: () => ({ status: 'no-player' }),
    dropItem: () => ({ status: 'no-player' }),
    createItem: () => ({ status: 'no-place' }),
    destroyItem: () => ({ status: 'no-place' }),
    getItemValue: () => undefined,
    setItemValue: () => ({ status: 'no-target' }),
    getPlayerValue: () => undefined,
    setPlayerValue: () => ({ status: 'no-target' }),
    getCharacterValue: () => undefined,
    setCharacterValue: () => ({ status: 'no-target' }),
    getCharacterRoomId: () => undefined,
    removeCharacter: () => ({ status: 'not-found' }),
    placeCharacter: () => ({ status: 'not-found' }),
    setCharacterStats: () => ({ status: 'no-target' }),
    setPlayerStats: () => ({ status: 'no-target' }),
    getGroup: () => undefined,
    createGroup: () => ({ status: 'no-player' }),
    joinGroup: () => ({ status: 'no-player' }),
    leaveGroup: () => ({ status: 'no-player' }),
    setGroupLeader: () => ({ status: 'no-group' }),
    broadcastToGroup: () => {},
    getCommands: () => [],
    ...overrides,
  };
}
