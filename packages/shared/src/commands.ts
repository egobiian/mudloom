import type { IEngineAPI } from './engine.js';

export interface ICommandDef {
  name: string;
  aliases?: string[];
  description: string;
  usage: string;
  execute: (playerId: string, args: string[], engine: IEngineAPI) => void;
}
