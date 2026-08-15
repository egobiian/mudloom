import type { ICommandDef, IEngineAPI } from '@mudloom/shared';

import type { ILogger } from '../logging/logger.js';

// The one place that runs code the world creator wrote: runCommand here for
// every verb a world ships, and from Phase 7 runHook beside it for the three
// lifecycle hooks. They share a file because a call site able to reach authored
// code without the containment will eventually be written — one function to go
// through is what stops the next one from rolling its own try/catch and
// forgetting the half of the problem this one already learned.

// Named fields and not positional arguments: playerId and input are both
// strings the player produced, and swapped they would log the wrong line and
// address the wrong player with the compiler agreeing throughout.
export interface RunCommandOptions {
  command: ICommandDef;
  playerId: string;
  args: string[];
  // The line as typed, whole. Logged rather than rebuilt from args: a report of
  // what broke a command is worth nothing if it is not what was actually sent.
  input: string;
  engine: IEngineAPI;
  logger: ILogger;
}

export function runCommand(options: RunCommandOptions): void {
  const { command, playerId, args, input, engine, logger } = options;

  // Both failures answer the same way, and answering at all is the point: a
  // player left without a reply cannot tell a command that broke from one that
  // did nothing, so they type it again, and again.
  const fail = (error: unknown): void => {
    logger.error('Command failed', {
      command: command.name,
      player: playerId,
      // The input and the error's own message stay here. What a creator's
      // mistake throws can name a filesystem path, and a log is where that
      // belongs — not on the screen of whoever typed the word.
      input,
      error: messageOf(error),
    });

    engine.sendTo(playerId, {
      type: 'error',
      content: `Something went wrong running '${command.name}'.`,
    });
  };

  let result: unknown;

  try {
    result = command.execute(playerId, args, engine);
  } catch (error) {
    // A synchronous throw: a typo in one file of game/commands/, costing that
    // one command and nothing else.
    fail(error);
    return;
  }

  // execute is declared void, but void is bivariant as a return type, so an
  // async execute typechecks against the signature and hands back a promise
  // anyway — invisible in review, because the type says the value is void. An
  // unhandled rejection terminates the Node process, so this is the failure
  // that costs every player in the world rather than the one who typed it.
  //
  // Attaching the handler is containment, not support for async commands
  // (§6.4): what comes back is never awaited, so an async execute still has its
  // output arrive after commands issued behind it, reversing cause and effect
  // for the player. Awaiting would hold every later command behind a slow one.
  if (isThenable(result)) {
    void Promise.resolve(result).catch(fail);
  }
}

// Any thenable, not `instanceof Promise`: a command reaching for a library that
// hands back its own promise-like would fail the instanceof and go uncontained,
// which is the single outcome this exists to prevent.
function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'then' in value &&
    typeof value.then === 'function'
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
