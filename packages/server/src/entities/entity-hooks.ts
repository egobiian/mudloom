import { AsyncLocalStorage } from 'node:async_hooks';

import type { ICommandDef, IEngineAPI, IRoomDef } from '@mudloom/shared';

import type { ILogger } from '../logging/logger.js';

// The one place that runs code the world creator wrote: runCommand for every
// verb a world ships, and runHook for the lifecycle hooks its entities declare.
// They share a file because a call site able to reach authored code without the
// containment will eventually be written — one function to go through is what
// stops the next one from rolling its own try/catch and forgetting the half of
// the problem this one already learned.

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

// Who typed the command now running, across its awaits too. A command receives
// any player's id to act on, so this is what tells a player's own step from one
// player moving another.
const commandActor = new AsyncLocalStorage<string>();

// Whether a move of this player is theirs. Outside any command nobody else is
// acting for them, so a direct call from the code hosting the engine counts.
export function isOwnAction(playerId: string): boolean {
  const actor = commandActor.getStore();
  return actor === undefined || actor === playerId;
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
    result = commandActor.run(playerId, () => command.execute(playerId, args, engine));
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

// The shape every lifecycle hook shares, derived from the contract instead of
// written out a second time: IRoomDef.onEnter, IRoomDef.onLeave and
// INPCDef.onInteract are one signature today, and a copy declared here would go
// on compiling for exactly as long as it took the contract to move off it.
export type EntityHook = NonNullable<IRoomDef['onEnter']>;

// Named fields for the reason above, with more of them at stake: hookName,
// entity, entityId and playerId are four strings in a row, any two of them swap
// without the compiler noticing, and a report naming the wrong room or the
// wrong property is worse than none — it reads as certain, and it sends the
// creator to a file that is fine.
export interface RunHookOptions {
  // The call itself rather than the hook plus its arguments, because the
  // callee's shape is none of this function's business: what it contains is
  // "run something the creator wrote and catch both ways it can fail", and
  // that argument holds whatever the signature is. onEnter is handed a player,
  // onPulse a number, and onInteract will be handed something else again —
  // one thunk covers all three, where a union of signatures would grow a
  // branch per entity and put the shape of every future hook in this file.
  invoke: () => unknown;
  // The property as written in the definition — 'onEnter'. Passed rather than
  // read off the function, which carries whatever name it was declared under:
  // an arrow assigned to the property has the property's, and one handed back
  // by a factory in game/behaviour/ has the factory's, or none.
  hookName: string;
  // Identity in two fields rather than one composed `Room 'dark-cave'` string,
  // and the entity label is the half that composes (§8.1): NPC and Enemy pass
  // their own, and Enemy passing 'Enemy' is what blames a failure on the enemy
  // instead of on the NPC class it extends. Apart rather than joined because a
  // structured logger can filter on entity=Room and cannot on prose.
  entity: string;
  entityId: string;
  // Absent for a hook that has no player, which onPulse is: a room pulses with
  // nobody standing in it. Left out of the line entirely rather than reported
  // as `player=undefined`, which would read as a player the engine lost track
  // of instead of a question that was never asked.
  playerId?: string;
  logger: ILogger;
}

// Set for whatever descends from a lifecycle hook. GameEngine's movePlayer and
// movePlayerTo read it through isHookRunning() below, so that a move a hook asks
// for is carried out on the next pulse rather than nested inside the move
// already running. runHook is the only route into a lifecycle hook, so it is
// the only thing that can answer the question at all.
//
// The scope follows a hook across its awaits and into timers it creates, so
// everything descending from a hook is the world acting and stays under the
// move limit. A command from a client arrives on the transport's own context,
// outside any hook, and that is what makes it the player acting. A nested hook
// needs no bookkeeping: the inner run restores the outer scope when it returns.
//
// Per async context, so two engines in one process cannot read each other's.
// The one chain that could span two of them is a hook of one calling into the
// other, and there both engines want the same answer: that move is being asked
// for by a hook.
const hookScope = new AsyncLocalStorage<true>();

// Whether a hook is on this stack, or this code is a hook's own continuation
// past an await or in a timer it created.
export function isHookRunning(): boolean {
  return hookScope.getStore() === true;
}

export function runHook(options: RunHookOptions): void {
  const { invoke, hookName, entity, entityId, playerId, logger } = options;

  // Logged, and nothing else — the one place this parts company with a failed
  // command. A command is an answer somebody is waiting on; a hook is not. The
  // player walked into a room, which is not a request, so there is nothing they
  // are owed an error about, and an error anyway would report the creator's
  // mistake as though it were theirs.
  const fail = (error: unknown): void => {
    logger.error('Hook failed', {
      // Between them these name a file and a property in it: entity=Room
      // id=dark-cave hook=onEnter is something a creator can act on, and "a
      // hook failed" is something they can only go looking for.
      entity,
      id: entityId,
      ...(playerId === undefined ? {} : { player: playerId }),
      hook: hookName,
      error: messageOf(error),
    });
  };

  let result: unknown;

  try {
    result = hookScope.run(true, invoke);
  } catch (error) {
    // Whatever the hook belonged to — a move, a login, a disconnect — carries
    // on from here exactly as if it had returned normally (§8.1). A room that
    // greets badly is still a room a player can be standing in.
    fail(error);
    return;
  }

  // The same bivariant void as execute above, and the same consequence: an
  // async hook, or one that merely forgot an await, typechecks against a
  // signature promising void and hands back a promise regardless. One unhandled
  // rejection terminates the process, long after and far from the entity that
  // caused it, which is precisely the failure nobody would trace back to a
  // property in a room file.
  //
  // This .catch runs on a later turn, and so does everything an async hook does
  // after its first await. That later stretch is still inside hookScope, so a
  // hook that awaits and then moves the player is deferred like any other:
  // moving at once, two rooms with an async onEnter would hand a player back and
  // forth on the microtask queue, and no timer or socket would ever get another
  // turn.
  if (isThenable(result)) {
    void Promise.resolve(result).catch(fail);
  }
}

// Any thenable, not `instanceof Promise`: a command or a hook reaching for a
// library that hands back its own promise-like would fail the instanceof and go
// uncontained, which is the single outcome this exists to prevent.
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
