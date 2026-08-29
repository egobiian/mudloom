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

// How many hooks are on the current synchronous call stack.
// GameEngine.movePlayer reads it through isHookRunning() below, so that a move
// a hook asks for is carried out on the next pulse rather than nested inside
// the move already running. runHook is the only route into a lifecycle hook,
// so it is the only thing that can answer the question at all.
//
// Module state, and deliberately not a token threaded GameEngine -> Room ->
// runHook and back. What is recorded is a property of the current synchronous
// call stack, and a single-threaded runtime has exactly one of those, so one
// variable describes it exactly. A token would have to travel down into the
// hook and back up to movePlayer, which means a mutable handle held by the
// engine and passed at every runHook call site — including the ones not written
// yet: the same process-wide fact with more places to forget it, in the one
// file whose whole purpose is that no call site gets the chance to forget.
//
// Two engines in one process is the case that makes this shape look risky, and
// being synchronous is what answers it. The count is above zero only between
// invoke() being entered and returning, and nothing else in the process runs in
// that window — no timer fires, no socket event is dispatched, no other
// engine advances a line until this stack unwinds. So one engine can never
// read a count another engine put here. The one stack that could span two of
// them is a hook of one calling into the other, and there both engines want
// the same answer: that move is being asked for from inside a hook.
//
// A count and not a flag. A flag cleared by the innermost hook returning would
// report an outer hook still on the stack as not running, and defending a flag
// means proving that nothing reachable from a hook ever reaches runHook
// again, for every hook this engine has and every one it gains. A count needs
// no such proof and costs an addition.
let hookDepth = 0;

// Whether code the world creator wrote is running on this stack right now.
export function isHookRunning(): boolean {
  return hookDepth > 0;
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

  // Bracketing the call and nothing wider, in a finally so that the two always
  // match: every way out of invoke() — returning, or throwing into the catch
  // below — leaves through here, and a count left standing would defer every
  // move the engine made from then on.
  hookDepth += 1;

  try {
    result = invoke();
  } catch (error) {
        // Whatever the hook belonged to — a move, a login, a disconnect — carries
    // on from here exactly as if it had returned normally (§8.1). A room that
    // greets badly is still a room a player can be standing in.
    fail(error);
    return;
  } finally {
    hookDepth -= 1;
  }

  // The same bivariant void as execute above, and the same consequence: an
  // async hook, or one that merely forgot an await, typechecks against a
  // signature promising void and hands back a promise regardless. One unhandled
  // rejection terminates the process, long after and far from the entity that
  // caused it, which is precisely the failure nobody would trace back to a
  // property in a room file.
  //
  // The count above is not extended to cover this, and the boundary is worth
  // stating rather than leaving to be discovered. It brackets the hook's
  // synchronous body, because that is the stack a move could nest inside; this
  // .catch runs on a later turn, and so does everything an async hook does
  // after its first await. A hook that awaits and then moves the player is
  // therefore outside the deferral and moves immediately. That is not the
  // failure the deferral exists to stop — by then movePlayer has returned, so
  // there is no move in progress to nest inside and no result left to go stale
  // — but it is a second rule for the same line of code, and a creator who
  // finds it should find it written down.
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
