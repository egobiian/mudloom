import type { ICommandDef, IEngineAPI } from '@mudloom/shared';

import { runCommand } from '../entities/entity-hooks.js';
import type { ILogger } from '../logging/logger.js';
import type { CommandRegistry } from './CommandRegistry.js';

// Three outcomes, and not the `{ command, args } | null` a nullable would
// collapse them into. A null cannot tell input that matched no command — a
// mistake the player can fix, and one that has to name the word so they can see
// their own typo — from input that was blank, which is a player pressing Enter
// and is owed no output at all. `Unknown command ''` would be the engine
// inventing a mistake nobody made.
export type ParseResult =
  | { status: 'ok'; command: ICommandDef; args: string[] }
  | { status: 'unknown'; word: string }
  | { status: 'empty' };

// What a line typed into the client becomes.
//
// No prefix and no chat fallback: the first word is the verb, always, and
// speech carries its own — `say hello`. That removes a whole class of
// collision, because a world command named `hello` can no longer swallow a
// greeting, and it keeps a typo a typo: with a fallback, `lok` became
// "User1 says: lok" — noise for the room and bewilderment for whoever wrote it.
export class CommandParser {
  private readonly registry: CommandRegistry;
  private readonly logger: ILogger;

  constructor(registry: CommandRegistry, logger: ILogger) {
    this.registry = registry;
    this.logger = logger;
  }

  parse(input: string): ParseResult {
    // Split on runs of whitespace, so two spaces between arguments never make a
    // third, empty one; trimmed first, or a leading space would put the empty
    // string where the verb goes.
    const parts = input.trim().split(/\s+/);
    const word = parts[0];

    // ''.split(/\s+/) is [''] and not [], so a blank line arrives here as an
    // empty first word rather than a missing one. noUncheckedIndexedAccess
    // makes the other half of the check the compiler's business too.
    if (word === undefined || word === '') {
      return { status: 'empty' };
    }

    const command = this.registry.resolve(word);
    if (command === undefined) {
      return { status: 'unknown', word };
    }

    // Only the verb is folded; the arguments keep the case the player typed.
    // `say Hello` is not `say hello`, and a name being searched for is matched
    // by matchByName later, which owns that comparison and its rules.
    return { status: 'ok', command, args: parts.slice(1) };
  }

  // What ConnectionHandler routes player:command to. `input` is a string by
  // the time it arrives: the socket boundary is where a payload that could be
  // anything at all gets checked, and this is downstream of it.
  execute(playerId: string, input: string, engine: IEngineAPI): void {
    const parsed = this.parse(input);

    // Nothing at all, on purpose. A player who pressed Enter on an empty prompt
    // made no mistake, and an error about one they did not make reads as the
    // engine being broken.
    if (parsed.status === 'empty') {
      return;
    }

    if (parsed.status === 'unknown') {
      engine.sendTo(playerId, {
        type: 'error',
        // Names the word as typed, case and all, so the player is looking at
        // their own typo rather than at a refusal that could mean anything.
        content: `Unknown command '${parsed.word}'. Type help to see what you can do.`,
      });
      return;
    }

    // Never `parsed.command.execute(...)`. Reaching world-authored code without
    // the containment is precisely what runCommand exists to make impossible,
    // and this is the call site with the most to lose by forgetting (§8.1).
    runCommand({
      command: parsed.command,
      playerId,
      args: parsed.args,
      input,
      engine,
      logger: this.logger,
    });
  }
}
