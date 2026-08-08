import { join } from 'node:path';

import { GameEngine } from '@mudloom/server';

// Anchored to the module, not the working directory: the latter changes with
// the launch mode. This file runs as authored in every mode, so its own
// location never moves.
const root = join(import.meta.dirname, '..');

// An environment variable is a string, so `??` alone is the wrong fallback: it
// fires on `undefined` and nothing else, while an empty variable is just as
// unset and reads as `''` — or, through `Number()`, as `0`, which is a real
// port meaning "ask the OS for a free one". Both readers below treat absent
// and empty as the same thing and fall back quietly, because neither asked for
// anything. A value that was written but cannot be honoured is reported first:
// an operator who put `PORT=abc` in a `.env` file wants to hear about it, not
// to discover later that the engine has been serving somewhere else.

function envText(name: string, fallback: string): string {
  const value = process.env[name]?.trim();
  if (!value) return fallback;
  return value;
}

function envPort(name: string, fallback: number): number {
  const value = process.env[name]?.trim();
  if (!value) return fallback;
  // A TCP port is an integer from 0 to 65535. Matching the digits rather than
  // asking `Number()` keeps it from widening `1e3` or `0x10` into a port the
  // operator never typed.
  if (!/^\d+$/.test(value) || Number(value) > 65535) {
    console.warn(`${name}="${value}" is not a port number (0-65535); using ${fallback}`);
    return fallback;
  }
  return Number(value);
}

const engine = new GameEngine({
  name: envText('MUD_NAME', 'Mudloom'),
  port: envPort('PORT', 3000),
  gamePath: join(root, 'game'),
});

await engine.loadWorld();
await engine.start();
