import type { IRoomState } from '@mudloom/shared';

export interface RoomPanelProps {
  room: IRoomState;
  // The same seam Header uses: this panel names a command and something else
  // decides how it reaches the engine. A panel holding a socket could emit
  // anything at all, and nothing about a room needs that.
  onCommand: (input: string) => void;
}

// Where the player is standing, as the left column shows it.
//
// The brief line and not the full prose. A room carries both on purpose:
// `description` is the short line beside the name, and `detail` is what the
// world's own `look` prints — which arrives through the log. Rendering `detail`
// here would put the whole room on screen twice the moment somebody types look.
export function RoomPanel({ room, onCommand }: RoomPanelProps) {
  return (
    <div className="panel room-panel">
      <span className="section-label">Room</span>
      <p className="room-panel-name">{room.name}</p>

      {/* Only when there is one. exactOptionalPropertyTypes makes absent and
          empty different things, and an empty frame is not what absent means.
          The room's name is the alt text because it is the caption the image
          would have had. */}
      {room.image !== undefined ? (
        <img className="room-panel-image" src={room.image} alt={room.name} />
      ) : null}

      {room.description !== undefined ? (
        <p className="room-panel-description">{room.description}</p>
      ) : null}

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
              {exit}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
