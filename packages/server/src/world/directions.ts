// Which exit a player meant. It lives in the engine rather than in whatever
// command took the word, because it is part of validating the exit: `go north`,
// a bare `north` and a world-authored `crawl north` all have to resolve the
// same way, and a rule copied into nine command files is a rule that holds in
// eight of them.

// The eight points the compass ships. The world is not held to them —
// IRoomDef.exits is an open record, so `up`, `in` and `portal` are exits like
// any other and reach a room by being named — but an abbreviation has to expand
// to something, and this is the list it expands into.
export const COMPASS_DIRECTIONS = [
  'north',
  'south',
  'east',
  'west',
  'northeast',
  'northwest',
  'southeast',
  'southwest',
] as const;

export type CompassDirection = (typeof COMPASS_DIRECTIONS)[number];

// The abbreviation a player types, and the compass point it stands for. Typed
// against CompassDirection so the two exports cannot drift: a value misspelled
// here, or a direction renamed above, fails the build rather than silently
// becoming an abbreviation for a direction no room can have.
//
// A Map and not an object literal, because the key comes from whatever the
// player typed: an object answers a lookup for `constructor` or `toString` out
// of its prototype, and a Map holds the eight entries actually put in it.
export const DIRECTION_ABBREVIATIONS: ReadonlyMap<string, CompassDirection> = new Map<
  string,
  CompassDirection
>([
  ['n', 'north'],
  ['s', 'south'],
  ['e', 'east'],
  ['w', 'west'],
  ['ne', 'northeast'],
  ['nw', 'northwest'],
  ['se', 'southeast'],
  ['sw', 'southwest'],
]);

// The exit the word names, spelled as the room spells it, so the caller can
// index `exits` with what comes back. Undefined when the room has no such way
// out — which is not an error here: only the caller knows whether that is a
// player walking into a wall or a world moving somebody by force.
//
// The room's own exit names are matched first and the abbreviations are only a
// fallback. That order is the whole of the rule: a world that genuinely names
// an exit `n` keeps it, instead of the engine quietly redirecting the player to
// a `north` the room may not even have.
export function resolveDirection(
  input: string,
  exits: Readonly<Record<string, string>>,
): string | undefined {
  // Folded on both sides throughout: a creator may write `North` in the
  // definition and a player types whatever their keyboard was doing.
  const wanted = input.trim().toLowerCase();

  if (wanted === '') {
    return undefined;
  }

  const own = findExit(exits, wanted);
  if (own !== undefined) {
    return own;
  }

  const expanded = DIRECTION_ABBREVIATIONS.get(wanted);
  if (expanded === undefined) {
    return undefined;
  }

  // The expansion is matched against the exit names by the same rule rather
  // than returned on its own: `n` resolves only if the room actually has a
  // north exit, and it comes back spelled the way that room spells it.
  return findExit(exits, expanded);
}

// Linear over eight-ish keys, and deliberately not a folded index built per
// call: a room holds a handful of exits, and building a Map to look one of them
// up allocates more than it saves.
function findExit(exits: Readonly<Record<string, string>>, folded: string): string | undefined {
  for (const name of Object.keys(exits)) {
    if (name.toLowerCase() === folded) {
      return name;
    }
  }

  return undefined;
}
