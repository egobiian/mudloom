// Where a room sits relative to the one the player started in. The client has
// to keep this itself: IRoomState.exits names directions and never says which
// room a direction leads to, so the only way a map exists at all is by
// remembering which way the player walked and what arrived afterwards.
export interface VisitedRoom {
  x: number;
  y: number;
  name: string;
}

// The eight the compass ships, as offsets. Read both ways below: to turn a
// step into a coordinate, and to turn the gap between two cells back into the
// word a player would have typed.
const OFFSETS: Record<string, { x: number; y: number }> = {
  north: { x: 0, y: -1 },
  south: { x: 0, y: 1 },
  east: { x: 1, y: 0 },
  west: { x: -1, y: 0 },
  northeast: { x: 1, y: -1 },
  northwest: { x: -1, y: -1 },
  southeast: { x: 1, y: 1 },
  southwest: { x: -1, y: 1 },
};

// The abbreviations the engine also accepts, kept beside OFFSETS because the
// two lists have to agree on the same eight directions: a client copy of this
// table drifting from the server's would draw a neighbourhood that does not
// exist.
const ABBREVIATIONS: Record<string, string> = {
  n: 'north',
  s: 'south',
  e: 'east',
  w: 'west',
  ne: 'northeast',
  nw: 'northwest',
  se: 'southeast',
  sw: 'southwest',
};

// Exported because App does the walking: it is the only thing that sees both
// the command that was sent and the room:update that came back, so it is the
// only thing that can say a step happened. The arithmetic lives here beside the
// table it depends on, and App calls it — which keeps this component
// renderable from a plain Map in a test, with no socket anywhere near it.
export function offsetOf(direction: string): { x: number; y: number } | undefined {
  return OFFSETS[direction.toLowerCase()];
}

// The first word of a line, when it is a step the map can follow. `go north`
// and a bare `north` are the same move to a player, so both are read. Here and
// not in App because it is the offsets table above that decides what counts as
// a direction, and two lists of the eight would disagree the day a world adds
// `up`.
//
// The current room's own exit names are checked before the abbreviations,
// matching how the engine itself resolves a move: a world that names an exit
// `n` keeps it rather than being redirected to `north`. That also means a
// name that is not a compass point at all — `portal`, `up` — is returned as
// honestly unmappable: offsetOf cannot place it, and placeRoom already knows
// what to do with a step it cannot offset.
export function directionOf(input: string, exits: readonly string[]): string | undefined {
  const words = input.trim().toLowerCase().split(/\s+/);
  const candidate = words[0] === 'go' ? words[1] : words[0];
  if (candidate === undefined) {
    return undefined;
  }

  const own = findExit(exits, candidate);
  if (own !== undefined) {
    return own;
  }

  const expanded = ABBREVIATIONS[candidate];
  if (expanded === undefined) {
    return undefined;
  }

  // The expansion is matched against the exit names too, rather than returned
  // on its own. `n` in a room with no north exit is a move the engine refuses,
  // so no room:update follows it — and a direction remembered for a step that
  // never happened is one that would place whatever arrives next in the wrong
  // square.
  return findExit(exits, expanded);
}

function findExit(exits: readonly string[], folded: string): string | undefined {
  return exits.find((exit) => exit.toLowerCase() === folded);
}

// Where a room goes on the map, as a pure function of what was already known.
// Pulled out of the socket handler that calls it because it is the one piece of
// this component's logic with branches worth being sure about, and a function
// taking a Map and returning a Map can be checked without a browser.
export function placeRoom(
  known: ReadonlyMap<string, VisitedRoom>,
  next: { id: string; name: string },
  from: string | undefined,
  direction: string | undefined,
): ReadonlyMap<string, VisitedRoom> {
  if (known.has(next.id)) {
    // Kept where it was first seen. Re-placing it would let a room drift around
    // the grid depending on which way it was walked into.
    return known;
  }

  // The first room seen anchors the grid; there is nothing yet to be relative to.
  if (known.size === 0) {
    return new Map(known).set(next.id, { x: 0, y: 0, name: next.name });
  }

  const origin = from === undefined ? undefined : known.get(from);
  const offset = direction === undefined ? undefined : offsetOf(direction);

  if (origin === undefined || offset === undefined) {
    // Arrived at without a step: the world moved the player. Every coordinate
    // already held was relative to somewhere they are no longer connected to,
    // so the map starts again here rather than drawing a neighbourhood that
    // does not exist.
    return new Map([[next.id, { x: 0, y: 0, name: next.name }]]);
  }

  return new Map(known).set(next.id, {
    x: origin.x + offset.x,
    y: origin.y + offset.y,
    name: next.name,
  });
}

function directionBetween(from: VisitedRoom, to: VisitedRoom): string | undefined {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  for (const [direction, offset] of Object.entries(OFFSETS)) {
    if (offset.x === dx && offset.y === dy) {
      return direction;
    }
  }
  return undefined;
}

export interface MinimapProps {
  // Room id to where it sits. Only rooms the player has actually stood in.
  visited: ReadonlyMap<string, VisitedRoom>;
  currentRoomId: string;
  // The exits of the room the player is in, which is what lets the map show a
  // neighbour it has never been to: the room itself is unknown, but the fact
  // that something is that way is not.
  currentExits: readonly string[];
  onCommand: (input: string) => void;
}

interface Cell {
  key: string;
  glyph: string;
  label: string;
  state: 'here' | 'visited' | 'known' | 'empty';
  direction?: string;
}

export function Minimap({ visited, currentRoomId, currentExits, onCommand }: MinimapProps) {
  const here = visited.get(currentRoomId);

  // Nothing has been walked yet, so there is no frame to draw one.
  if (here === undefined) {
    return null;
  }

  // Turned around once, so the grid can ask "what is at this square?" directly.
  // Scanning the whole map per cell would make drawing it quadratic in the
  // number of rooms, for an answer that does not change while it is drawn.
  const byPosition = new Map<string, { roomId: string; room: VisitedRoom }>();
  for (const [roomId, room] of visited) {
    byPosition.set(`${room.x},${room.y}`, { roomId, room });
  }

  // Somewhere an exit points but the player has not been. Placed by offset from
  // where they stand, and only from there: an exit of a room two steps back
  // would need that room's exits, which the client no longer holds.
  const frontier = new Map<string, string>();
  for (const exit of currentExits) {
    const offset = offsetOf(exit);
    if (offset === undefined) {
      continue;
    }
    const key = `${here.x + offset.x},${here.y + offset.y}`;
    if (!byPosition.has(key)) {
      frontier.set(key, exit);
    }
  }

  const points = [...visited.values(), ...[...frontier.keys()].map(toPoint)];
  const minX = Math.min(...points.map((p) => p.x));
  const maxX = Math.max(...points.map((p) => p.x));
  const minY = Math.min(...points.map((p) => p.y));
  const maxY = Math.max(...points.map((p) => p.y));

  const cells: Cell[] = [];
  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      cells.push(cellAt(x, y));
    }
  }

  function cellAt(x: number, y: number): Cell {
    const key = `${x},${y}`;

    const entry = byPosition.get(key);
    if (entry !== undefined) {
      const { roomId, room } = entry;
      if (roomId === currentRoomId) {
        return { key, glyph: '■', label: `${room.name} (you are here)`, state: 'here' };
      }
      // Offered only when it is one step away. A click on somewhere further off
      // would have to be a route, and the engine answers one direction at a
      // time — so the button would send a move the player cannot make.
      const direction = here === undefined ? undefined : directionBetween(here, room);
      const cell: Cell = { key, glyph: '□', label: room.name, state: 'visited' };
      if (direction !== undefined) {
        cell.direction = direction;
      }
      return cell;
    }

    const exit = frontier.get(key);
    if (exit !== undefined) {
      return { key, glyph: '·', label: `Unexplored, ${exit}`, state: 'known', direction: exit };
    }

    return { key, glyph: '', label: '', state: 'empty' };
  }

  const columns = maxX - minX + 1;

  return (
    <div className="panel minimap">
      <span className="section-label">Minimap</span>
      <div
        className="minimap-grid"
        role="group"
        aria-label="Map of the rooms you have visited"
        // The one value here that is data rather than styling: the grid is
        // derived from where the player has been, so its width cannot live in
        // a stylesheet that was written before they walked anywhere.
        style={{ gridTemplateColumns: `repeat(${columns}, 1fr)` }}
      >
        {cells.map((cell) =>
          cell.state === 'empty' ? (
            <div key={cell.key} className="minimap-cell minimap-cell-empty" aria-hidden="true" />
          ) : (
            <button
              key={cell.key}
              type="button"
              className={`minimap-cell minimap-cell-${cell.state}`}
              // A grid of single glyphs says nothing to a screen reader, so
              // every cell that means something carries the name of what it is.
              aria-label={cell.label}
              aria-current={cell.state === 'here' ? 'location' : undefined}
              disabled={cell.direction === undefined}
              onClick={cell.direction === undefined ? undefined : () => onCommand(`go ${cell.direction ?? ''}`)}
            >
              {cell.glyph}
            </button>
          ),
        )}
      </div>
      <div className="minimap-legend">
        <span>■ here</span>
        <span>□ visited</span>
        <span>· unexplored</span>
      </div>
    </div>
  );
}

function toPoint(key: string): { x: number; y: number } {
  const [x, y] = key.split(',');
  return { x: Number(x), y: Number(y) };
}
