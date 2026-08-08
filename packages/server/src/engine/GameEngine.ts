import { join } from 'node:path';

import type { GameOutput, IEngineAPI } from '@mudloom/shared';

const DEFAULT_PORT = 3000;

// This monorepo's client build. Both the authored layout (src/engine/) and the
// emitted one (dist/engine/) sit two levels below the package root, so one
// expression is correct either way. Anchored to the module rather than to the
// working directory, which differs between launch modes.
const DEFAULT_CLIENT_PATH = join(import.meta.dirname, '..', '..', '..', 'client', 'dist');

// The engine's own options, which is why they live here and not in
// @mudloom/shared: a port, a path on the server's disk and a directory of
// static files are none of the client's business. It grows one field at a time,
// as the code that reads a field arrives.
export interface GameEngineConfig {
  name: string;
  port?: number;
  gamePath: string;
  clientPath?: string;
}

export class GameEngine implements IEngineAPI {
  private readonly name: string;
  private readonly port: number;
  private readonly gamePath: string;
  private readonly clientPath: string;

  constructor(config: GameEngineConfig) {
    this.name = config.name;
    this.port = config.port ?? DEFAULT_PORT;
    this.gamePath = config.gamePath;
    this.clientPath = config.clientPath ?? DEFAULT_CLIENT_PATH;
  }

  // Reports where it would read from rather than reading: the loader and the
  // world content it reads arrive together, and claiming to have read an empty
  // game/ is a lie the next slice would have to undo.
  async loadWorld(): Promise<void> {
    console.log(`[${this.name}] loadWorld: stub — no world read from ${this.gamePath} yet`);
  }

  async start(): Promise<void> {
    console.log(`[${this.name}] start: stub — nothing is listening on port ${this.port} yet`);
    console.log(`[${this.name}] clientPath: ${this.clientPath}`);
  }

  // Nothing is open, so there is nothing to close. It still resolves, so the
  // shutdown a creator wires around it is written once and stays written.
  async stop(): Promise<void> {}

  // The configured port, which is all there is to report while nothing is
  // bound. Once a listener exists this answers with the port it actually got,
  // which is what makes asking the OS for a free one usable.
  getPort(): number {
    return this.port;
  }

  // No transport yet, so there is nowhere to send and nobody to send to.
  // Dropping the output is the honest stub; nothing calls either method until
  // connections exist.
  sendTo(_playerId: string, _output: GameOutput): void {}

  broadcastToRoom(_roomId: string, _output: GameOutput): void {}
}
