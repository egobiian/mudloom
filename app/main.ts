import { join } from 'node:path';

import { GameEngine } from '@mudloom/server';

// Anchored to the module, not the working directory: the latter changes with
// the launch mode. This file runs as authored in every mode, so its own
// location never moves.
const root = join(import.meta.dirname, '..');

const engine = new GameEngine({
  name: process.env.MUD_NAME ?? 'Mudloom',
  port: Number(process.env.PORT ?? 3000),
  gamePath: join(root, 'game'),
});

await engine.loadWorld();
await engine.start();
