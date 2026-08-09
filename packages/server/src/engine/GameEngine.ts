import { join } from 'node:path';

import type { GameOutput, IEngineAPI } from '@mudloom/shared';

import type { ILogger } from '../logging/logger.js';
import { consoleLogger } from '../logging/logger.js';
import { WorldManager } from '../world/WorldManager.js';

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
  // Defaulted rather than required, so the template runs unconfigured; replaced
  // by anyone who wants levels, structured fields or silence under test.
  logger?: ILogger;
}

export class GameEngine implements IEngineAPI {
  private readonly name: string;
  private readonly port: number;
  private readonly gamePath: string;
  private readonly clientPath: string;
  private readonly logger: ILogger;
  // Built empty and filled by loadWorld(), so an engine that has not loaded
  // holds a world with no rooms rather than no world at all.
  private readonly world = new WorldManager();

  constructor(config: GameEngineConfig) {
    this.name = config.name;
    this.port = config.port ?? DEFAULT_PORT;
    this.gamePath = config.gamePath;
    this.clientPath = config.clientPath ?? DEFAULT_CLIENT_PATH;
    this.logger = config.logger ?? consoleLogger;
  }

  // The subdirectory is the engine's to name, not the creator's to configure:
  // the loaders walk game/ by fixed names, so the only path a world declares is
  // its own root. A missing rooms/ throws from the loader naming the path.
  async loadWorld(): Promise<void> {
    const roomsPath = join(this.gamePath, 'rooms');
    await this.world.loadRooms(roomsPath);

    // The count and the path are fields rather than prose, so a caller with an
    // aggregator can read them. `world` is one of them for the same reason: as a
    // prefix on the message it is unfilterable, and formatted by the default
    // logger it would be information a replacement logger could never reach.
    this.logger.info('World loaded', {
      world: this.name,
      rooms: this.world.getAllRooms().size,
      from: roomsPath,
    });
  }

  // Nothing binds a port yet, and it logs nothing: a line announcing a stub is a
  // note to whoever is building the engine, not output for whoever runs it. It
  // still resolves, so a creator's startup sequence is written once.
  async start(): Promise<void> {}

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
