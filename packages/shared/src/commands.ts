import type { IEngineAPI } from './engine.js';

export interface ICommandDef {
  name: string;
  aliases?: string[];
  description: string;
  usage: string;
  // A short heading the command is listed under in `help`, written as the
  // world wants it shown (e.g. 'Combat & items'). Orientation only: it changes
  // nothing about how the command resolves or runs. A world command that
  // declares none is listed in a catch-all section; the engine's own session
  // commands are listed under their own section regardless. The loader rejects
  // an empty or whitespace-only category.
  category?: string;
  execute: (playerId: string, args: string[], engine: IEngineAPI) => void;
}
