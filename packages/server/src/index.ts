// The library entry point. It exports the engine and its types; it starts
// nothing, and importing it must stay free of side effects. The runnable entry
// point is app/main.ts, which is the creator's and lives outside this package.
export { GameEngine } from './engine/GameEngine.js';
export type { GameEngineConfig } from './engine/GameEngine.js';
// The type only: the default console implementation is reached by leaving
// `logger` out, and a caller who wants their own has to be able to declare it.
export type { ILogger } from './logging/logger.js';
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
