import { pathToFileURL } from 'node:url';

import type { ICommandDef } from '@mudloom/shared';

import { listContentFiles } from '../world/content-files.js';
import type { CommandRegistry } from './CommandRegistry.js';

// Everything game/commands/ authored, read in one pass and registered into a
// vocabulary the engine's three defaults are already in. Through the same
// content-files helper as the rooms: dotfiles and .d.ts declarations are
// skipped, .ts and .js are accepted, and the names arrive sorted, which is what
// §6.4 leans on when it says an alias is declared rather than derived — load
// order that depended on the filesystem would make `n` a different command on a
// different machine.
//
// One loader per read of the directory, and it is a startup object rather than
// a field of the engine: the sources map below records which file claimed which
// word during *this* read, so a loader that outlived it would answer a second
// read by reporting every word as a duplicate of itself.
export class CommandLoader {
  private readonly registry: CommandRegistry;
  // Folded word -> the file that claimed it.
  //
  // CommandRegistry.register already refuses two world commands sharing a word
  // and stays the authority on it — it is the one door anything registering
  // without a loader goes through. What it cannot do is name the files: it
  // receives definitions, so two files both declaring `look` get
  // "'look' and 'look'", which is true and useless. The loader is the only
  // thing that knows which file it imported a definition from, so the check
  // that names both lives here, one step ahead of the registry's.
  private readonly sources = new Map<string, string>();
  private loaded = 0;

  constructor(registry: CommandRegistry) {
    this.registry = registry;
  }

  // A failed load leaves a half-registered vocabulary behind, which is correct:
  // every failure here is a startup failure, so the caller's next move is to
  // stop rather than to inspect what made it in.
  async loadCommands(dirPath: string): Promise<void> {
    const listing = await listContentFiles(dirPath);

    // Missing is a startup failure here and not in game/npcs/, and the
    // difference is what the absence means: a world with no characters is a
    // quiet world, while a world whose only verbs are help, who and quit is a
    // server nobody can play. That is the creator's mistake, and it is better
    // reported at startup than discovered by a player typing `look`.
    if (listing.status === 'missing') {
      throw new Error(
        `No commands directory at ${listing.path}. A world whose only verbs are help, ` +
          'who and quit cannot be played, so this is a startup failure rather than a ' +
          'world without a vocabulary: create the directory and give it at least one ' +
          'command definition.',
      );
    }

    // One file at a time, in the order content-files sorted them, and each
    // registered as it is read. Awaiting the imports together would register in
    // whichever order they happened to resolve, and registration order is what
    // help prints the world's group in — a world's own vocabulary would be
    // listed back to it in the order a disk answered.
    for (const file of listing.files) {
      const def = await importCommandDef(file);

      this.claim(def, file);

      // register() and never registerDefaults(): a world command taking one of
      // the engine's three names replaces it rather than colliding with it,
      // which is the whole reason the defaults go in before this runs (§6.4).
      this.registry.register(def);
      this.loaded += 1;
    }
  }

  // How many definitions were read out of game/commands/, which is one per file
  // — a command file default-exports exactly one. Not the registry's count:
  // that includes the engine's own, and this answers what the world declared,
  // the way the room count does.
  getCommandCount(): number {
    return this.loaded;
  }

  private claim(command: ICommandDef, file: string): void {
    // Deduped, so a command naming itself among its aliases claims one word
    // instead of colliding with itself: both point at the same definition, and
    // there is nothing there for a creator to resolve.
    const words = new Set(wordsOf(command));

    for (const word of words) {
      const declaredIn = this.sources.get(word);

      // Two authored commands claiming one word is a contradiction only the
      // creator can settle, and letting alphabetical order settle it is worse
      // than a startup that stops: the loser would simply never run.
      if (declaredIn !== undefined) {
        throw new Error(
          `Two world commands claim '${word}': ${declaredIn} and ${file}. A name or an ` +
            'alias belongs to one command; rename one of them.',
        );
      }

      this.sources.set(word, file);
    }
  }
}

async function importCommandDef(file: string): Promise<ICommandDef> {
  let module: unknown;

  try {
    // A file URL, not the path. import() takes a module specifier, and an
    // absolute Windows path reads as one with a protocol on the front; the
    // conversion is what makes an absolute path work on every platform.
    module = await import(pathToFileURL(file).href);
  } catch (error) {
    // A definition that throws while being imported, or that fails to parse,
    // reports as the file it is. `cause` keeps the original for anyone reading
    // a stack, and its message is inlined so the creator does not have to.
    throw new Error(`Could not load command definition ${file}: ${messageOf(error)}`, {
      cause: error,
    });
  }

  if (typeof module !== 'object' || module === null || !('default' in module)) {
    throw new Error(
      `${file} has no default export. A command file exports one ICommandDef as its ` +
        'default export: `export default myCommand;`.',
    );
  }

  const def = module.default;
  assertCommandDef(def, file);
  return def;
}

// Node type-strips game/, so a definition reaches the loader having passed no
// check at all: a mistyped export is a runtime value rather than a compiler
// error, and without this the creator's reward is a TypeError from somewhere
// inside the engine.
//
// It checks the fields whose wrong value would corrupt the vocabulary in
// silence, plus `category`, whose wrong value would corrupt help's layout in
// silence, and only those. `description` and `usage` are left alone: a number
// where prose belongs prints as a number in help, which the creator sees the
// first time they type the word. Nothing here rejects fields it does not know
// about — a world extending ICommandDef is expected to.
function assertCommandDef(value: unknown, file: string): asserts value is ICommandDef {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(
      `${file} default-exports ${describe(value)}, not a command definition. A command ` +
        'file exports one ICommandDef object as its default export.',
    );
  }

  // The name is the word a player types and the key the vocabulary is held by.
  // Without a usable one there is nothing to register, and nothing to name in
  // the collision a later file would run into.
  if (!('name' in value) || typeof value.name !== 'string' || value.name.trim() === '') {
    throw new Error(
      `${file} default-exports a command with no name. A command definition needs a ` +
        'non-empty string name — it is the word a player types.',
    );
  }

  const name = value.name;

  // Registrable and untypeable: the parser reads the first word of a line as the
  // verb and the rest as arguments, so `sit down` is looked up as `sit` and
  // never found. It would print in help exactly as written, which is the silent
  // half — the vocabulary would advertise a command no player can reach, and the
  // creator would go looking at the parser rather than at their own file.
  if (/\s/.test(name)) {
    throw new Error(
      `${file}: command '${name}' has whitespace in its name. A command is one word: ` +
        'a player types it as the first word of a line, so a name with a space in it ' +
        'would be listed in help and never match anything.',
    );
  }

  // execute is the command. Absent, the definition registers, prints in help
  // and fails only when a player types it, as a TypeError inside runCommand:
  // that player is told something went wrong, the log names the engine's own
  // containment, and nothing anywhere names the file that is missing a line.
  if (!('execute' in value) || typeof value.execute !== 'function') {
    throw new Error(
      `${file}: command '${name}' has no execute function. execute(playerId, args, ` +
        'engine) is what the command does when a player types it.',
    );
  }

  // help groups the world's commands by this exact value and prints it as a
  // heading, so a wrong one is never loud: a number would print as a heading
  // of digits, and an empty or blank string would print a section whose
  // heading is nothing at all — rows under a bare rule, reading as a fault in
  // help rather than in the file. Undeclared is fine and means "Other".
  if ('category' in value && value.category !== undefined) {
    if (typeof value.category !== 'string' || value.category.trim() === '') {
      throw new Error(
        `${file}: command '${name}' has ${describeCategory(value.category)} where its ` +
          'category should be. category is a non-empty heading help lists the command ' +
          'under; leave it out to list the command under Other.',
      );
    }
  }

  if ('aliases' in value && value.aliases !== undefined) {
    // The registry spreads aliases into the words it claims, and spreading
    // anything but an array is quiet nonsense: `aliases: 'ne'` becomes two
    // aliases, `n` and `e`, each taking a word off whatever else wanted it.
    if (!Array.isArray(value.aliases)) {
      throw new Error(
        `${file}: command '${name}' has ${describe(value.aliases)} where its aliases ` +
          'should be. aliases is an array of the extra words that reach this command.',
      );
    }

    const aliases: readonly unknown[] = value.aliases;

    // A folded alias is a key in the registry's word map, so a number folds to a
    // TypeError, and an empty one or one with a space in it claims a key no
    // player can type — the same untypeable entry the name is checked for above.
    // The position is named because the aliases have no other handle to point at.
    const broken = aliases.findIndex(
      (alias) => typeof alias !== 'string' || alias.trim() === '' || /\s/.test(alias),
    );

    if (broken !== -1) {
      throw new Error(
        `${file}: command '${name}' has an alias at position ${broken} that is not a ` +
          'word. Each alias is a single non-empty word a player can type instead of ' +
          'the name.',
      );
    }
  }
}

// The complete set of words one command claims, folded the way the registry
// folds them. The same lowercase and nothing else, so `Look` in one file and
// `look` in another collide here — where both filenames are in hand — instead
// of falling through to a registry that can only name the definitions.
function wordsOf(command: ICommandDef): string[] {
  return [command.name, ...(command.aliases ?? [])].map((word) => word.toLowerCase());
}

// Enough of a value to recognise the mistake, and none of the value itself: a
// definition's contents belong in the creator's editor, not in a log line.
function describe(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return 'an array';
  }
  return `a ${typeof value}`;
}

// A string is a string to describe(), so the blank case gets its own words:
// "a string where its category should be" would name the right type and leave
// the creator looking for what is wrong with it.
function describeCategory(value: unknown): string {
  return typeof value === 'string' ? 'an empty or blank string' : describe(value);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
