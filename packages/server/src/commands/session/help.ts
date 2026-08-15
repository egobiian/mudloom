import type { ICommandDef } from '@mudloom/shared';

import type { CommandRegistry } from '../CommandRegistry.js';

// The vocabulary, read out to whoever asked for it.
//
// The registry itself and not IEngineAPI.getCommands(): help is the one command
// whose *correctness* depends on knowing the complete set, and the flat readonly
// array the API hands out cannot say which half of it is the engine's. That
// method exists for the help a world writes to replace this one (§6.4) — this
// one is allowed to know more, because it ships with the thing it describes.
export function createHelp(registry: CommandRegistry): ICommandDef {
  return {
    name: 'help',
    description: 'List every command, or explain one of them.',
    usage: 'help [command]',
    execute(playerId, args, engine) {
      // The first word and no more. `help say hello` is somebody asking about
      // `say` with a leftover in hand, and refusing it would be pedantry about
      // a request whose meaning is not in doubt.
      const asked = args[0];

      if (asked === undefined) {
        engine.sendTo(playerId, { type: 'info', content: listing(registry) });
        return;
      }

      // Through resolve(), so `help n` explains north: an abbreviation is a word
      // the player has seen printed, and one that answers "no such command"
      // would read as the listing having lied to them.
      const command = registry.resolve(asked);

      if (command === undefined) {
        engine.sendTo(playerId, {
          type: 'error',
          // Named back exactly as typed, case and all, so the player is looking
          // at their own word rather than at a refusal that could mean anything.
          content: `There is no command called '${asked}'. Type help for the whole list.`,
        });
        return;
      }

      engine.sendTo(playerId, { type: 'info', content: detail(command) });
    },
  };
}

// One output, two groups, one grammar. The player is not being told which side
// of the socket a verb was written on — they cannot act on that and it is not
// theirs to care about. The grouping is orientation only, which is why both
// groups print the identical line and share one name column: lined up, the two
// halves read as one list with a heading in the middle rather than as two kinds
// of command.
function listing(registry: CommandRegistry): string {
  const session = registry.getSession();
  const world = registry.getWorld();
  const width = nameWidth([...session, ...world]);
  const lines: string[] = [];

  // Registration order within a group, which is the order the registry already
  // holds: the engine's three as the constructor names them, the world's as the
  // loader read them, sorted by filename. Re-sorting here would put a world's
  // commands in an order its own directory does not have.
  for (const group of [
    { title: 'Session', commands: session },
    { title: 'World', commands: world },
  ]) {
    // A world that has authored nothing yet gets no empty heading. Both groups
    // cannot be empty at once: this command is in one of them, or a world
    // command replaced it and this code is not the one running.
    if (group.commands.length === 0) {
      continue;
    }

    if (lines.length > 0) {
      lines.push('');
    }

    lines.push(`${group.title}:`);

    for (const command of group.commands) {
      lines.push(`  ${command.name.padEnd(width)}  ${command.description}`);
    }
  }

  lines.push('', 'Type help <command> for the detail of one.');

  return lines.join('\n');
}

// What one command is, in the three things ICommandDef knows about itself. The
// aliases are listed because they are otherwise invisible: nothing else the
// player can type reveals that `exit` and `quit` are one command.
function detail(command: ICommandDef): string {
  const lines = [`${command.name}: ${command.description}`, `Usage: ${command.usage}`];
  const aliases = command.aliases ?? [];

  // Declared-and-empty is the same as undeclared. `Aliases: ` with nothing
  // after it is a line that reports the absence of information.
  if (aliases.length > 0) {
    lines.push(`Aliases: ${aliases.join(', ')}`);
  }

  return lines.join('\n');
}

// Measured across both groups at once, so the descriptions start in the same
// column above and below the heading.
function nameWidth(commands: readonly ICommandDef[]): number {
  let width = 0;

  for (const command of commands) {
    width = Math.max(width, command.name.length);
  }

  return width;
}
