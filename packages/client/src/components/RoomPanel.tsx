import type { IRoomState } from '@mudloom/shared';

export interface RoomPanelProps {
  room: IRoomState;
  // The same seam Header uses: this panel names a command and something else
  // decides how it reaches the engine. A panel holding a socket could emit
  // anything at all, and nothing about a room needs that.
  onCommand: (input: string) => void;
}

// A glyph before a compass exit's name, as decoration only. An exit that is
// not a compass point (up, portal) has none; the button still says its name.
const EXIT_GLYPHS: Readonly<Record<string, string>> = {
  north: '↑',
  south: '↓',
  east: '→',
  west: '←',
  northeast: '↗',
  northwest: '↖',
  southeast: '↘',
  southwest: '↙',
};

// Where the player is standing, as the bar above the log shows it: the name,
// the brief line and the ways out. No image: the UI draws none. What is in the room — players, characters,
// items — lives in Sidebar, so nothing is drawn twice.
//
// The brief line and not the full prose. A room carries both on purpose:
// `description` is the short line beside the name, and `detail` is what the
// world's own `look` prints — which arrives through the log. Rendering `detail`
// here would put the whole room on screen twice the moment somebody types look.
export function RoomPanel({ room, onCommand }: RoomPanelProps) {
  return (
    <section className="room-panel">
      <div className="room-panel-body">
        <p className="room-panel-name">{room.name}</p>
        {room.description !== undefined ? (
          <p className="room-panel-description">{room.description}</p>
        ) : null}
      </div>

      {/* A room with nowhere to go renders no row rather than an empty one. */}
      {room.exits.length > 0 ? (
        <div className="room-panel-exits">
          {room.exits.map((exit) => (
            <button
              key={exit}
              type="button"
              className="room-panel-exit"
              onClick={() => onCommand(`go ${exit}`)}
            >
              {EXIT_GLYPHS[exit.toLowerCase()] !== undefined && (
                <span className="room-panel-exit-glyph" aria-hidden="true">
                  {EXIT_GLYPHS[exit.toLowerCase()]}
                </span>
              )}
              {exit}
            </button>
          ))}
        </div>
      ) : null}
    </section>
  );
}
