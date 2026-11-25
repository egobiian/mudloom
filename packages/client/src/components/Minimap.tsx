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

export interface MinimapProps {
  // Room id to where it sits. Only rooms the player has actually stood in.
  visited: ReadonlyMap<string, VisitedRoom>;
  currentRoomId: string;
  // The exits of the room the player is in. They alone decide what the map
  // offers: a neighbour is shown because an exit leads there, whether or not
  // the player has been.
  currentExits: readonly string[];
  onCommand: (input: string) => void;
}

interface Cell {
  key: string;
  glyph: string;
  label: string;
  state: 'here' | 'visited' | 'known' | 'empty';
  // Offset from the centre, which is also where the cell sits on the grid.
  dx: number;
  dy: number;
  // The exit's own name, as the room lists it. Present only on a cell that
  // can be walked into.
  exit?: string;
}

// A fixed 3x3 window centred on the player, not a map of everywhere they have
// been: the grid answers "where can I go from here", so it never grows and a
// visited room that no exit from here reaches is not drawn. Exits that are
// not compass points (up, portal) have no square and are left to the room
// bar, which lists every exit.
export function Minimap({ visited, currentRoomId, currentExits, onCommand }: MinimapProps) {
  const here = visited.get(currentRoomId);

  // Nothing has been walked yet, so there is no frame to draw one.
  if (here === undefined) {
    return null;
  }

  // Turned around once, so each square can ask "what room is at this
  // coordinate?" directly instead of scanning the whole map.
  const byPosition = new Map<string, VisitedRoom>();
  for (const room of visited.values()) {
    byPosition.set(`${room.x},${room.y}`, room);
  }

  const cells: Cell[] = [];
  for (let dy = -1; dy <= 1; dy += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      cells.push(cellAt(dx, dy));
    }
  }

  function cellAt(dx: number, dy: number): Cell {
    const key = `${dx},${dy}`;
    if (dx === 0 && dy === 0) {
      return { key, dx, dy, glyph: '■', label: `${here?.name ?? ''} (you are here)`, state: 'here' };
    }

    const exit = currentExits.find((name) => {
      const offset = offsetOf(name);
      return offset !== undefined && offset.x === dx && offset.y === dy;
    });
    if (exit === undefined || here === undefined) {
      return { key, dx, dy, glyph: '', label: '', state: 'empty' };
    }

    const room = byPosition.get(`${here.x + dx},${here.y + dy}`);
    return room !== undefined
      ? { key, dx, dy, glyph: '□', label: room.name, state: 'visited', exit }
      : { key, dx, dy, glyph: '·', label: `Unexplored, ${exit}`, state: 'known', exit };
  }

  // The centre cell reaches exactly the cells that exist, and no others: a
  // cell is drawn only because the current room has an exit that way, so each
  // line is a real connection. Nothing is ever joined by adjacency alone.
  const links = cells.filter((cell) => cell.exit !== undefined && cell.state !== 'here');

  return (
    <div className="panel">
      <div className="minimap-header">
        <span className="section-label">Minimap</span>
        {/* Orientation only: north is up, as the grid is drawn. */}
        <span className="minimap-north" aria-hidden="true">N ↑</span>
      </div>
      <div className="minimap-board">
        {/* The grid is three equal tracks, so in a 3x3 viewBox a cell's centre
            is its row and column plus a half, whatever size the stylesheet
            gives the cells. Drawn behind the buttons, which cover the line's
            ends and leave only the stretch between cells visible. */}
        <svg className="minimap-lines" viewBox="0 0 3 3" aria-hidden="true">
          {links.map((cell) => (
            <line
              key={cell.key}
              className="minimap-line"
              x1={1.5}
              y1={1.5}
              x2={cell.dx + 1.5}
              y2={cell.dy + 1.5}
            />
          ))}
        </svg>
        <div className="minimap-grid" role="group" aria-label="Exits from this room">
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
                title={cell.label}
                aria-current={cell.state === 'here' ? 'location' : undefined}
                disabled={cell.exit === undefined}
                onClick={cell.exit === undefined ? undefined : () => onCommand(`go ${cell.exit ?? ''}`)}
              >
                {cell.glyph}
              </button>
            ),
          )}
        </div>
      </div>
      <div className="minimap-legend">
        <span>■ here</span>
        <span>□ visited</span>
        <span>· unexplored</span>
      </div>
    </div>
  );
}
