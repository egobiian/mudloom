// The library entry point. It exports the engine and its types; it starts
// nothing, and importing it must stay free of side effects. The runnable entry
// point is app/main.ts, which is the creator's and lives outside this package.
export { GameEngine } from './engine/GameEngine.js';
export type { GameEngineConfig } from './engine/GameEngine.js';
