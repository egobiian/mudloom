import type { ReactNode } from 'react';

import type { IEnemyPublic, IGroupPublic, IItemPublic, INPCPublic, IPlayerPublic, IRoomState, IStat } from '@mudloom/shared';

import { GroupPanel } from './GroupPanel.js';
import { Inventory } from './Inventory.js';
import { StatBar } from './StatBar.js';

export interface SidebarProps {
  room: IRoomState;
  // The player's own inventory, separate from the room: IRoomState carries
  // what a room holds, and inventory:update carries what the player holds,
  // two lists the server never merges into one.
  inventory: IItemPublic[];
  // The player's group as group:update last sent it, null when ungrouped. It
  // is its own prop for the same reason: a group follows the player from room
  // to room, so it is no part of what a room holds.
  group: IGroupPublic | null;
  // Lets the group mark the player's own entry.
  playerId: string;
  onCommand: (input: string) => void;
}

// Who else is in the room, plus what the player is carrying and who they are
// grouped with, as the right column shows it: the group first, since it is the
// one panel that is about people rather than the room, then Inventory, then
// three sibling presence panels, each with its count and its own accent.
//
// Not collapsible. The design has them always open, and a section that already
// disappears when it is empty gains nothing from also being foldable — the fold
// would only ever hide something the player asked to see.
export function Sidebar({ room, inventory, group, playerId, onCommand }: SidebarProps) {
  return (
    <>
      <GroupPanel group={group} playerId={playerId} />
      <Inventory items={inventory} onCommand={onCommand} />

      {/* Players are listed and not clickable. `interact` searches characters —
          NPCs and enemies — so a click here would always come back "there is
          nobody called that", which is the control that is visible, pressable
          and does nothing. It becomes a link the day there is a verb aimed at
          another player. */}
      <Presence title="Players" accent="players" count={room.players.length}>
        {room.players.map((player: IPlayerPublic) => (
          <div key={player.id} className="presence-row">
            <span className="presence-name">{player.username}</span>
          </div>
        ))}
      </Presence>

      {/* Both of these are hidden rather than shown with a zero when a room
          has none: a heading over nothing would describe the engine's
          roster, not the room the player is standing in. game/npcs/ and
          game/enemies/ are populated now, so this is a per-room emptiness,
          not a permanent one. */}
      <Presence title="NPCs" accent="npcs" count={room.npcs.length}>
        {room.npcs.map((npc: INPCPublic) => (
          <InteractRow key={npc.id} name={npc.name} {...statsProp(npc.stats)} onCommand={onCommand} />
        ))}
      </Presence>

      <Presence title="Enemies" accent="enemies" count={room.enemies.length}>
        {room.enemies.map((enemy: IEnemyPublic) => (
          <InteractRow key={enemy.id} name={enemy.name} {...statsProp(enemy.stats)} onCommand={onCommand} />
        ))}
      </Presence>
    </>
  );
}

interface PresenceProps {
  title: string;
  accent: string;
  count: number;
  children: ReactNode;
}

function Presence({ title, accent, count, children }: PresenceProps) {
  if (count === 0) {
    return null;
  }

  return (
    <div className={`panel presence presence-${accent}`}>
      <div className="presence-header">
        <span className="section-label">{title}</span>
        <span className="presence-count">{count}</span>
      </div>
      {children}
    </div>
  );
}

// Stats are optional on a character and exactOptionalPropertyTypes forbids
// passing undefined to an optional prop, so the prop is spread in only when
// there is something to show.
function statsProp(stats: IStat[] | undefined): { stats?: readonly IStat[] } {
  return stats !== undefined ? { stats } : {};
}

interface InteractRowProps {
  name: string;
  stats?: readonly IStat[];
  onCommand: (input: string) => void;
}

function InteractRow({ name, stats, onCommand }: InteractRowProps) {
  return (
    <div className="presence-row">
      <button
        type="button"
        className="presence-name presence-interact"
        onClick={() => onCommand(`interact ${name}`)}
      >
        {name}
      </button>
      {stats !== undefined && stats.length > 0 && (
        <div className="presence-stats">
          {stats.map((stat) => (
            <StatBar key={stat.id} stat={stat} />
          ))}
        </div>
      )}
    </div>
  );
}
