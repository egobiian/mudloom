import type { IEnemyPublic, IItemPublic, INPCPublic, IRoomState } from '@mudloom/shared';

export interface RoomPanelProps {
  room: IRoomState;
  // The same seam Header uses: this panel names a command and something else
  // decides how it reaches the engine. A panel holding a socket could emit
  // anything at all, and nothing about a room needs that.
  onCommand: (input: string) => void;
}

// The asset a character falls back to when its own definition carries no
// image. One file per kind, not one for both: the fallback still has to say
// "shopkeeper" or "threat" on sight, the same job an authored image does.
function defaultImage(kind: 'npc' | 'enemy'): string {
  return kind === 'npc' ? '/game/npc.svg' : '/game/enemy.svg';
}

// Items carry no kind — there is only ever one fallback for a thing on the
// floor, so no switch is needed the way defaultImage above needs one.
const DEFAULT_ITEM_IMAGE = '/game/item.svg';

// One row per prototype rather than one per instance. IItemPublic.protoId is
// what makes two instances of the same rusty sword interchangeable, and
// count is the only thing that tells them apart once grouped — the name,
// description and image all come from whichever instance is seen first,
// since a prototype's instances agree on all three.
interface ItemGroup {
  protoId: string;
  name: string;
  description?: string;
  image?: string;
  count: number;
}

// Insertion order, not sorted: the room's own items order is the order the
// server sent, and a group takes the position of its first instance in it.
function groupByProto(items: IItemPublic[]): ItemGroup[] {
  const groups = new Map<string, ItemGroup>();

  for (const item of items) {
    const existing = groups.get(item.protoId);
    if (existing !== undefined) {
      existing.count += 1;
      continue;
    }
    groups.set(item.protoId, {
      protoId: item.protoId,
      name: item.name,
      count: 1,
      // exactOptionalPropertyTypes: a property built with `undefined` is not
      // the same as one left off, so an absent field is spread away rather
      // than assigned.
      ...(item.description !== undefined ? { description: item.description } : {}),
      ...(item.image !== undefined ? { image: item.image } : {}),
    });
  }

  return [...groups.values()];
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

      {/* What is lying on the ground, grouped by prototype rather than listed
          once per instance — Inventory.tsx is the other view of the same
          protoId, for what the player already carries. The name is a button
          and not a label: clicking it sends `take <name>`, the exact word a
          player could have typed, and the server resolves it the same way
          either path. */}
      {room.items.length > 0 ? (
        <div className="room-panel-section room-panel-items">
          <span className="section-label">Items</span>
          {groupByProto(room.items).map((group) => (
            <ItemRow key={group.protoId} group={group} onCommand={onCommand} />
          ))}
        </div>
      ) : null}

      {/* Held apart, in their own section each, because IRoomState carries them
          apart: that separation is the entire reason IEnemyPublic exists as a
          sibling type rather than a flag on INPCPublic, so a shopkeeper and a
          thing that attacks you cannot render alike. Neither section appears
          when there is nothing in it — an empty heading would describe the
          engine's roster, not the room the player is standing in. */}
      {room.npcs.length > 0 ? (
        <div className="room-panel-section room-panel-characters">
          <span className="section-label">Characters</span>
          {room.npcs.map((npc) => (
            <CharacterRow key={npc.id} character={npc} onCommand={onCommand} />
          ))}
        </div>
      ) : null}

      {room.enemies.length > 0 ? (
        <div className="room-panel-section room-panel-dangers">
          <span className="section-label">Dangers</span>
          {room.enemies.map((enemy) => (
            <CharacterRow key={enemy.id} character={enemy} onCommand={onCommand} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

interface CharacterRowProps {
  character: INPCPublic | IEnemyPublic;
  onCommand: (input: string) => void;
}

// One row per character, id-keyed above rather than name-keyed: the id is
// stable across sessions and a display name is not what tells two occupants
// apart. The name is a button and not a label, because clicking it has to
// walk the same path a typed command would — it sends `interact <name>`,
// nothing the server could not already resolve from a keyboard.
function CharacterRow({ character, onCommand }: CharacterRowProps) {
  return (
    <div className="room-panel-character-row">
      <img
        className="room-panel-character-image"
        src={character.image ?? defaultImage(character.kind)}
        alt={character.name}
      />
      <div className="room-panel-character-body">
        <button
          type="button"
          className="room-panel-character-name"
          onClick={() => onCommand(`interact ${character.name}`)}
        >
          {character.name}
        </button>
        {/* exactOptionalPropertyTypes again: absent and empty are different
            things, and this component invents no description for a character
            whose definition carries none. */}
        {character.description !== undefined ? (
          <p className="room-panel-character-description">{character.description}</p>
        ) : null}
      </div>
    </div>
  );
}

interface ItemRowProps {
  group: ItemGroup;
  onCommand: (input: string) => void;
}

// One row per prototype present, protoId-keyed above rather than id-keyed —
// there is no single instance id left once instances are grouped, and
// protoId is the one thing every member of the group agrees on. The name is
// a button for the same reason CharacterRow's is: it sends `take <name>`,
// the word a player could have typed, and a stack of two drops to one row
// showing one fewer the moment room:update says so. The count renders only
// past one, so a lone rusty sword still reads as "Rusty Sword" and not
// "Rusty Sword ×1".
function ItemRow({ group, onCommand }: ItemRowProps) {
  return (
    <div className="room-panel-item-row">
      <img
        className="room-panel-item-image"
        src={group.image ?? DEFAULT_ITEM_IMAGE}
        alt={group.name}
      />
      <div className="room-panel-item-body">
        <button
          type="button"
          className="room-panel-item-name"
          onClick={() => onCommand(`take ${group.name}`)}
        >
          {group.name}
          {group.count > 1 ? ` ×${group.count}` : ''}
        </button>
        {group.description !== undefined ? (
          <p className="room-panel-item-description">{group.description}</p>
        ) : null}
      </div>
    </div>
  );
}
