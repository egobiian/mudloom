import type { ReactNode } from 'react';

import type { IEnemyPublic, INPCPublic, IPlayerPublic, IRoomState } from '@mudloom/shared';

export interface SidebarProps {
  room: IRoomState;
  onCommand: (input: string) => void;
}

// Who else is in the room, as the right column shows it: three sibling panels,
// each with its count and its own accent.
//
// Not collapsible. The design has them always open, and a section that already
// disappears when it is empty gains nothing from also being foldable — the fold
// would only ever hide something the player asked to see.
export function Sidebar({ room, onCommand }: SidebarProps) {
  return (
    <>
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

      {/* Both of these are empty until Phase 8 fills game/npcs/ and
          game/enemies/, and an empty section is hidden rather than shown with a
          zero: a heading over nothing tells the player about the engine's
          roadmap instead of about the room they are standing in. */}
      <Presence title="NPCs" accent="npcs" count={room.npcs.length}>
        {room.npcs.map((npc: INPCPublic) => (
          <InteractRow key={npc.id} name={npc.name} onCommand={onCommand} />
        ))}
      </Presence>

      <Presence title="Enemies" accent="enemies" count={room.enemies.length}>
        {/* No health bar. The design draws one, but IEnemyPublic carries no
            health and there is no combat until Phase 8 — a bar over an invented
            number would be the interface lying about the world. */}
        {room.enemies.map((enemy: IEnemyPublic) => (
          <InteractRow key={enemy.id} name={enemy.name} onCommand={onCommand} />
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

interface InteractRowProps {
  name: string;
  onCommand: (input: string) => void;
}

function InteractRow({ name, onCommand }: InteractRowProps) {
  return (
    <div className="presence-row">
      <button
        type="button"
        className="presence-name presence-interact"
        onClick={() => onCommand(`interact ${name}`)}
      >
        {name}
      </button>
    </div>
  );
}
