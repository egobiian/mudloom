import { readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';

// What counts as authored content in a subdirectory of game/, decided once.
// game/ already holds commands/, npcs/, enemies/ and items/ beside rooms/, and
// a near-copy per loader is how two of them end up disagreeing about whether a
// .d.ts is content.

// A world normally runs as authored, but a creator who ships a compiled one
// hands over .js, and nothing about a definition changes between the two.
const CONTENT_EXTENSIONS = ['.ts', '.js'] as const;

// A declaration describes a module rather than exporting a definition, so it is
// types, not content: importing one yields an empty namespace object.
const DECLARATION_EXTENSION = '.d.ts';

// Two outcomes rather than a throw, because the callers disagree about which is
// a failure: game/rooms/ and game/commands/ missing is a startup failure, while
// game/npcs/ missing is just a world without characters. Both carry the resolved
// directory, so a loader reporting either names the path actually read.
export type ContentFilesResult =
  | { status: 'ok'; path: string; files: readonly string[] }
  | { status: 'missing'; path: string };

// Absolute paths, ordered by file name. Paths and not bare names because every
// caller dynamic-imports what it gets and names it back in an error message;
// returning names would put the same join in five loaders, one of which forgets
// it and resolves against the working directory, which differs by launch mode.
export async function listContentFiles(dirPath: string): Promise<ContentFilesResult> {
  const path = resolve(dirPath);

  let names: string[];
  try {
    names = await readdir(path);
  } catch (error) {
    // ENOENT is the only failure a caller can have a policy about. A `rooms`
    // that is a file, or a directory that cannot be read, is a broken checkout
    // rather than a case in a world's design.
    if (isMissingDirectory(error)) {
      return { status: 'missing', path };
    }
    throw error;
  }

  const files = names
    .filter(isContentFile)
    // By code unit and without a locale: load order is part of a world's
    // behaviour — later phases resolve declared command aliases in it — so a
    // world whose behaviour shifted with directory read order, or with the
    // machine's collation, would be unreproducible.
    .sort()
    .map((name) => join(path, name));

  return { status: 'ok', path, files };
}

function isContentFile(name: string): boolean {
  // Load-bearing rather than defensive: game/npcs/, game/enemies/ and
  // game/items/ each hold a .gitkeep today, and a loader that tried to import
  // one would break a world whose only mistake is being empty.
  if (name.startsWith('.')) {
    return false;
  }

  // Case-folded, because on a case-insensitive filesystem `entities.D.TS` is
  // the same declaration file as `entities.d.ts`.
  const lowered = name.toLowerCase();
  if (lowered.endsWith(DECLARATION_EXTENSION)) {
    return false;
  }

  return CONTENT_EXTENSIONS.some((extension) => lowered.endsWith(extension));
}

function isMissingDirectory(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
  );
}
