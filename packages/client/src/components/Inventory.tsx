import type { IItemPublic } from '@mudloom/shared';

export interface InventoryProps {
  // The player's whole inventory, as inventory:update last sent it —
  // authoritative and replacing, the same rule room:update follows for a
  // room. Nothing here is persisted client-side: a reconnection gets this
  // again behind every game:welcome, so there is nothing to recover on its
  // own.
  items: IItemPublic[];
  // The same seam every other command-emitting panel uses: this component
  // names a command and something else decides how it reaches the engine.
  onCommand: (input: string) => void;
}

// Items carry no kind — unlike a character, which falls back to npc.svg or
// enemy.svg depending on what it is, there is only ever one fallback for a
// thing the player is carrying.
const DEFAULT_ITEM_IMAGE = '/game/item.svg';

// One row per prototype rather than one per instance, mirroring RoomPanel's
// own ItemGroup: two rusty swords are interchangeable and share a name, so
// they draw as one entry with a count rather than as two identical lines.
interface ItemGroup {
  protoId: string;
  name: string;
  description?: string;
  image?: string;
  count: number;
}

// Insertion order, not sorted: a group takes the position of its first
// instance in `items`, the order the server sent.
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

// What the player is carrying, as the right column shows it — the twin of
// RoomPanel's items section, which shows the same protoId grouping for what
// is lying on the ground instead. Hidden entirely rather than shown empty,
// the same rule Sidebar's own panels follow: an empty heading here would
// describe the shape of the feature, not what the player is holding.
export function Inventory({ items, onCommand }: InventoryProps) {
  if (items.length === 0) {
    return null;
  }

  return (
    <div className="panel presence presence-inventory">
      <div className="presence-header">
        <span className="section-label">Inventory</span>
        <span className="presence-count">{items.length}</span>
      </div>
      {groupByProto(items).map((group) => (
        <InventoryRow key={group.protoId} group={group} onCommand={onCommand} />
      ))}
    </div>
  );
}

interface InventoryRowProps {
  group: ItemGroup;
  onCommand: (input: string) => void;
}

// The name is a button and not a label, the same as every other clickable
// row in this UI: clicking it sends `drop <name>`, the exact word a player
// could have typed. matchByName picks the first instance either way, so one
// click drops one item from a stack rather than the whole stack at once.
function InventoryRow({ group, onCommand }: InventoryRowProps) {
  return (
    <div className="presence-row inventory-row">
      <img
        className="inventory-row-image"
        src={group.image ?? DEFAULT_ITEM_IMAGE}
        alt={group.name}
      />
      <div className="inventory-row-body">
        <button
          type="button"
          className="presence-name presence-interact"
          onClick={() => onCommand(`drop ${group.name}`)}
        >
          {group.name}
          {group.count > 1 ? ` ×${group.count}` : ''}
        </button>
        {/* exactOptionalPropertyTypes again: absent and empty are different
            things, and this component invents no description for an item
            whose prototype carries none. */}
        {group.description !== undefined ? (
          <p className="inventory-row-description">{group.description}</p>
        ) : null}
      </div>
    </div>
  );
}
