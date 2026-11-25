import type { IItemPublic } from '@mudloom/shared';

import { ActionIcon, ActionText } from './ActionIcon.js';
import { groupByProto } from './item-groups.js';
import type { ItemGroup } from './item-groups.js';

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

// What the player is carrying, as the left column shows it — the twin of
// Sidebar's floor items, which share its protoId grouping for what is lying
// on the ground instead. Hidden entirely rather than shown empty, the same
// rule Sidebar's own panels follow.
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
// row in this UI: clicking it sends `consider <name>`, the exact word a player
// could have typed. The button beside it, when the item proposes a verb, sends
// `<verb> <name>`; matchByName picks the first instance either way, so one
// click acts on one item from a stack rather than the whole stack at once.
function InventoryRow({ group, onCommand }: InventoryRowProps) {
  return (
    <div className="presence-row">
      <span className="presence-marker" aria-hidden="true">▪</span>
      <div className="presence-body">
        <button
          type="button"
          className="presence-name presence-interact"
          aria-label={`Look at ${group.name}`}
          title={`Look at ${group.name}`}
          onClick={() => onCommand(`consider ${group.name}`)}
        >
          {group.name}
          {group.count > 1 ? ` ×${group.count}` : ''}
        </button>
      </div>
      {group.verb !== undefined && (
        <VerbButton verb={group.verb} name={group.name} onCommand={onCommand} />
      )}
    </div>
  );
}

// Words with an icon; any other the world proposes gets a text button, so a
// verb the client has never heard of is still offered.
const VERB_ICONS = { equip: 'equip', use: 'use' } as const;

interface VerbButtonProps {
  verb: string;
  name: string;
  onCommand: (input: string) => void;
}

function VerbButton({ verb, name, onCommand }: VerbButtonProps) {
  const label = `${verb.charAt(0).toUpperCase()}${verb.slice(1)} ${name}`;
  const send = () => onCommand(`${verb} ${name}`);
  const icon = verb in VERB_ICONS ? VERB_ICONS[verb as keyof typeof VERB_ICONS] : undefined;
  return icon !== undefined ? (
    <ActionIcon kind={icon} label={label} onClick={send} />
  ) : (
    <ActionText text={verb} label={label} onClick={send} />
  );
}
