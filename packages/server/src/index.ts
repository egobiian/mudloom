// The library entry point. It exports the engine and its types; it starts
// nothing, and importing it must stay free of side effects. The runnable entry
// point is app/main.ts, which is the creator's and lives outside this package.
export { GameEngine } from './engine/GameEngine.js';
export type { GameEngineConfig } from './engine/GameEngine.js';
// Named so a caller can build one apart from the config that carries it. Declared
// beside the session rules that enforce it, which is why it is exported from
// there and not from the engine.
export type { CommandLimit } from './net/ConnectionHandler.js';
// A caller who wants their own logger has to be able to declare it, and the
// default is exported beside the type because a process has more than one thing
// to write for: a store implementation living outside this package must not pick
// its own stream either, so the entry point hands the same logger to the engine
// and to whatever it built the engine's stores with.
export type { ILogger } from './logging/logger.js';
export { consoleLogger } from './logging/logger.js';
// The transport seam. Public because it is what somebody bringing another
// protocol implements: the engine declares what it needs from a transport, and
// the implementation is constructed outside this package and handed in.
export type {
  ClientMessage,
  IHealthSnapshot,
  IPlayerConnection,
  ITransport,
  ITransportHost,
  ServerMessage,
} from './net/transport.js';
// The store seam, on the same terms as the transport one above: the engine
// declares what it needs from a store, and the implementation is built outside
// this package and handed in. Nothing here names a database — this is what
// somebody bringing another one implements.
export type {
  IItemStore,
  INewItem,
  INewPlayer,
  IPlayerStore,
  IStoredItem,
  IStoredPlayer,
  IStoredPlayerValue,
  IStores,
  ItemHolder,
} from './persistence/stores.js';
