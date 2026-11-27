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

// A text table, one section per category, so it reads the same in a monospace
// log and over telnet: no markup, nothing but spaces and line breaks.
//
// The engine's own commands are always the first section, "Session". Then the
// world's categories, each placed where its first command sits in the
// registry's world order. Then whatever the world left uncategorised, under
// "Other". Every section prints the identical row — usage, then description —
// and they share one usage column, so the descriptions start in the same column
// from the first heading to the last and the table reads as one list cut by
// headings rather than as several lists of different kinds.
//
// Provenance decides the first section and a declared category decides the
// rest, and the two never merge. A world category that happens to be called
// 'Session' is still the world's own section: folding it into the engine's
// would let a field the world sets reach into the half of the listing it does
// not own, which is the claim the registry exists to disbelieve.
function listing(registry: CommandRegistry): string {
  const sections = sectionsOf(registry);
  const usageWidth = widest(sections.flatMap((section) => section.commands.map(usageOf)));

  // Two spaces of indent and two between the columns, and no wrapping: a line
  // broken at some guessed width would break again at the client's real one,
  // and a description continued under its own usage column reads as a row.
  const tables = sections.map((section) => ({
    heading: section.title.toUpperCase(),
    rows: section.commands.map(
      (command) => `  ${usageOf(command).padEnd(usageWidth)}  ${command.description}`,
    ),
  }));

  // As wide as the widest line in the table, heading or row, and the same
  // under every heading: a rule that stopped short of its own rows would read
  // as a heading over part of a section.
  const ruleWidth = widest(tables.flatMap((table) => [table.heading, ...table.rows]));
  const lines: string[] = [];

  for (const table of tables) {
    if (lines.length > 0) {
      lines.push('');
    }

    lines.push(table.heading, RULE.repeat(ruleWidth), ...table.rows);
  }

  lines.push('', 'Type help <command> for the detail of one.');

  return lines.join('\n');
}

interface ISection {
  title: string;
  commands: readonly ICommandDef[];
}

// Registration order within a section, which is the order the registry already
// holds: the engine's three as the constructor names them, the world's as the
// loader read them, sorted by filename. Re-sorting here would put a world's
// commands in an order its own directory does not have.
//
// No section is ever printed empty. A world that categorised everything gets
// no "Other" heading over nothing, and the session section is skipped only in
// the case where nothing is in it — which cannot be the case while this code
// runs, because this command is in it, or a world command replaced it and this
// code is not the one running.
function sectionsOf(registry: CommandRegistry): ISection[] {
  const sections: ISection[] = [];
  const session = registry.getSession();

  if (session.length > 0) {
    sections.push({ title: SESSION_TITLE, commands: session });
  }

  // Keyed by the category exactly as declared. Two spellings are two
  // categories: the contract says a category is shown as the world wrote it, so
  // a world with both 'Combat' and 'combat' sees both, and fixes its own files.
  const byCategory = new Map<string, ICommandDef[]>();
  const uncategorised: ICommandDef[] = [];

  for (const command of registry.getWorld()) {
    if (command.category === undefined) {
      uncategorised.push(command);
      continue;
    }

    const commands = byCategory.get(command.category);
    if (commands === undefined) {
      byCategory.set(command.category, [command]);
    } else {
      commands.push(command);
    }
  }

  for (const [title, commands] of byCategory) {
    sections.push({ title, commands });
  }

  if (uncategorised.length > 0) {
    sections.push({ title: OTHER_TITLE, commands: uncategorised });
  }

  return sections;
}

const SESSION_TITLE = 'Session';
const OTHER_TITLE = 'Other';
// U+2500, BOX DRAWINGS LIGHT HORIZONTAL: one character per column in a
// monospace font, which a run of hyphens also is, but this one reads as a rule
// rather than as text.
const RULE = '\u2500';

// Through String() because the loader leaves usage unchecked on purpose — a
// non-string where prose belongs is meant to print as itself, which the creator
// sees the first time they type help. padEnd on a number would instead throw,
// and take the whole listing down for every player over one file's mistake.
function usageOf(command: ICommandDef): string {
  return String(command.usage);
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

// The longest of a set of lines, measured once across the whole table so every
// section pads to the same column.
function widest(lines: readonly string[]): number {
  let width = 0;

  for (const line of lines) {
    width = Math.max(width, line.length);
  }

  return width;
}
