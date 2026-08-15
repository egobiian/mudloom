import type { ICommandDef } from '@mudloom/shared';

// The vocabulary of one running world: the engine's session commands and
// everything game/commands/ authored, indexed by every word that reaches them.
// Two doors and no flag — registerDefaults() for the engine's own, register()
// for the world's. Provenance is this class's bookkeeping, so ICommandDef never
// declares where it came from: a field on the definition would be a field a
// world could set, and the replacement rule below exists to disbelieve exactly
// that claim.
export class CommandRegistry {
  // Folded name to definition, in registration order, one entry per command.
  // Two maps rather than one plus a provenance lookup: they are what help asks
  // for, and they are what makes a replaced command removable as a unit.
  private readonly session = new Map<string, ICommandDef>();
  private readonly world = new Map<string, ICommandDef>();
  // Every word that resolves — folded names and folded aliases alike, pointing
  // at the same definition. Resolution reads this and nothing else, so an alias
  // is never a second-class match reached by a fallback search after the names.
  private readonly words = new Map<string, ICommandDef>();

  // Rebuilt on registration rather than per call: registration happens at
  // startup and then never again, so a fresh array per `help` would be garbage
  // produced on an answer that cannot have changed.
  private sessionList: readonly ICommandDef[] = NO_COMMANDS;
  private worldList: readonly ICommandDef[] = NO_COMMANDS;
  private allList: readonly ICommandDef[] = NO_COMMANDS;

  // The engine's own, registered from the GameEngine constructor before the
  // loader reads game/.
  registerDefaults(...commands: ICommandDef[]): void {
    for (const command of commands) {
      const claimed = wordsOf(command);

      for (const word of claimed) {
        const holder = this.words.get(word);
        // Not the replacement rule: replacement runs one way, world over
        // engine, and nothing the engine registers may take a word off anything
        // else. Two defaults claiming one word is a bug in the engine, and it
        // fails here rather than waiting for a world to expose it.
        if (holder !== undefined) {
          throw new Error(
            `Engine command '${command.name}' claims '${word}', already held by ` +
              `'${holder.name}'. Two defaults cannot share a name or an alias.`,
          );
        }
      }

      this.session.set(fold(command.name), command);
      this.claim(claimed, command);
    }

    this.refresh();
  }

  // The world's, registered by the loader after the defaults are in.
  register(...commands: ICommandDef[]): void {
    for (const command of commands) {
      const claimed = wordsOf(command);
      const replaced = new Set<ICommandDef>();

      // Every word inspected before anything is removed, so a world that fails
      // to load fails without having half-rewritten the vocabulary first.
      for (const word of claimed) {
        const holder = this.words.get(word);
        if (holder === undefined) {
          continue;
        }

        // World over world throws. Two authored commands claiming one word is a
        // contradiction only the creator can resolve, and letting alphabetical
        // order resolve it silently is worse than a startup that stops: the
        // loser would simply never run, and nothing would ever say why.
        if (this.isWorld(holder)) {
          throw new Error(
            `Two world commands claim '${word}': '${holder.name}' and ` +
              `'${command.name}'. A name or an alias belongs to one command.`,
          );
        }

        // World over engine replaces, silently and without error: that is what
        // makes help, who and quit defaults rather than reserved words. The
        // same rule for a name and for an alias, with no special case — a word
        // reaches one command, and asking which half of a definition claimed it
        // would be a second rule to keep in step with this one.
        replaced.add(holder);
      }

      // Removed whole, aliases included. A world `quit` declaring none leaves
      // `exit` and `logout` resolving to nothing, which is the honest reading of
      // replacement — shadowing the name alone would leave the engine's command
      // reachable by its abbreviations and put two entries for one word in help.
      for (const previous of replaced) {
        this.session.delete(fold(previous.name));
        for (const word of wordsOf(previous)) {
          this.words.delete(word);
        }
      }

      this.world.set(fold(command.name), command);
      this.claim(claimed, command);
    }

    this.refresh();
  }

  // Case-folded and exact, never by prefix. Under prefix matching `n` is
  // ambiguous between north, northeast and northwest, and which one won would
  // depend on which directions the world happened to ship (§6.4). Declared, an
  // abbreviation is a word a file claims outright: `n` and `ne` are unrelated,
  // so adding northeast.ts takes nothing away from north.
  resolve(word: string): ICommandDef | undefined {
    return this.words.get(fold(word));
  }

  // Frozen, because this is what IEngineAPI.getCommands() hands to a
  // world-authored command: the contract promises a command cannot register
  // anything through the API it was given, and a fresh mutable copy would let
  // one push onto an array, succeed, and be misled. Frozen, the push throws.
  getAll(): readonly ICommandDef[] {
    return this.allList;
  }

  // The two groups help lists under one grammar, and only the registry can
  // group them: provenance is not on the definition, so a command cannot be
  // asked where it came from.
  getSession(): readonly ICommandDef[] {
    return this.sessionList;
  }

  getWorld(): readonly ICommandDef[] {
    return this.worldList;
  }

  private claim(words: readonly string[], command: ICommandDef): void {
    for (const word of words) {
      this.words.set(word, command);
    }
  }

  // By identity against the world map's own entry: the two maps are keyed by
  // folded name and cannot both hold one, because a world command taking a name
  // already filed under session removes that entry on its way in.
  private isWorld(command: ICommandDef): boolean {
    return this.world.get(fold(command.name)) === command;
  }

  private refresh(): void {
    this.sessionList = Object.freeze([...this.session.values()]);
    this.worldList = Object.freeze([...this.world.values()]);
    this.allList = Object.freeze([...this.sessionList, ...this.worldList]);
  }
}

const NO_COMMANDS: readonly ICommandDef[] = Object.freeze([]);

// Folded in one place, so the keys and every lookup agree on what one word is.
// `Look` and `look` are the same command; nothing else about the input is
// touched here.
function fold(word: string): string {
  return word.toLowerCase();
}

// The complete set of words that reach one command: its name and every alias it
// declares. Declared, never derived by prefix matching — files load in sorted
// order precisely so behaviour never depends on the filesystem, which leaves `s`
// ambiguous between say and south with only the alphabet to break the tie.
function wordsOf(command: ICommandDef): string[] {
  return [command.name, ...(command.aliases ?? [])].map(fold);
}
