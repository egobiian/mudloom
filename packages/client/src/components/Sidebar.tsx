import type { ReactNode } from 'react';

import type { IEnemyPublic, INPCPublic, IPlayerPublic, IRoomState, IStat } from '@mudloom/shared';

import { ActionIcon } from './ActionIcon.js';
import { groupByProto } from './item-groups.js';
import { StatBar } from './StatBar.js';

export interface SidebarProps {
  room: IRoomState;
  // Only used to mark the player's own entry; nothing is decided from it.
  playerId: string;
  onCommand: (input: string) => void;
}

// Everything in the room besides the room itself, as the right column shows
// it: players, NPCs, enemies and what lies on the floor, each with its count
// and its own accent. The player's own panels are in the left column. Text is
// primary; the only decoration is a small geometric marker per kind.
//
// Not collapsible: a section that already disappears when it is empty gains
// nothing from also being foldable.
export function Sidebar({ room, playerId, onCommand }: SidebarProps) {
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
            <span className="presence-marker presence-marker-dot" aria-hidden="true">●</span>
            <div className="presence-body">
              <span className="presence-name">
                {player.username}
                {player.id === playerId && <span className="presence-self">{' (you)'}</span>}
              </span>
            </div>
          </div>
        ))}
      </Presence>

      {/* Held apart, in their own section each, because IRoomState carries them
          apart: that separation is the entire reason IEnemyPublic exists as a
          sibling type rather than a flag on INPCPublic, so a shopkeeper and a
          thing that attacks you cannot render alike. A section with nothing in
          it is hidden rather than shown with a zero. */}
      <Presence title="NPCs" accent="npcs" count={room.npcs.length}>
        {withOrdinals(room.npcs).map((entry) => (
          <CharacterRow key={entry.character.id} marker="◇" action="talk" entry={entry} onCommand={onCommand} />
        ))}
      </Presence>

      <Presence title="Enemies" accent="enemies" count={room.enemies.length}>
        {withOrdinals(room.enemies).map((entry) => (
          <CharacterRow key={entry.character.id} marker="◆" action="attack" entry={entry} onCommand={onCommand} />
        ))}
      </Presence>

      {/* Grouped by prototype rather than listed once per instance. The name
          is a button: clicking it sends `consider <name>`, the exact word a
          player could have typed, and the take button beside it sends `take`. The count renders only past one, so a lone rusty
          sword still reads as "Rusty Sword" and not "Rusty Sword ×1". */}
      <Presence title="Items on the floor" accent="items" count={room.items.length}>
        {groupByProto(room.items).map((group) => (
          <div key={group.protoId} className="presence-row">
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
            {/* A hint for drawing, not a rule: a fixed item gets no button, and
                the server still decides what `take` does. */}
            {group.portable !== false && (
              <ActionIcon
                kind="take"
                label={`Take ${group.name}`}
                onClick={() => onCommand(`take ${group.name}`)}
              />
            )}
          </div>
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

interface CharacterEntry {
  character: INPCPublic | IEnemyPublic;
  // "#01", "#02"… in list order, only when the name is shared within the list.
  ordinal?: string;
}

// Characters that share a name are told apart by an ordinal, in the order the
// server sent them. Every one stays its own row — each has its own stats and
// its own id — and the click still sends the bare name either way, so this is
// presentation and never merges or reorders anything.
function withOrdinals(characters: readonly (INPCPublic | IEnemyPublic)[]): CharacterEntry[] {
  const totals = new Map<string, number>();
  for (const character of characters) {
    totals.set(character.name, (totals.get(character.name) ?? 0) + 1);
  }

  const seen = new Map<string, number>();
  return characters.map((character) => {
    const index = (seen.get(character.name) ?? 0) + 1;
    seen.set(character.name, index);
    const shared = (totals.get(character.name) ?? 0) > 1;
    return {
      character,
      ...(shared ? { ordinal: `#${String(index).padStart(2, '0')}` } : {}),
    };
  });
}

// Stats are optional on a character, so the list is checked before use.
function hasStats(stats: IStat[] | undefined): stats is IStat[] {
  return stats !== undefined && stats.length > 0;
}

interface CharacterRowProps {
  entry: CharacterEntry;
  marker: string;
  // The button at the row's right: talk for an NPC, attack for an enemy.
  action: 'talk' | 'attack';
  onCommand: (input: string) => void;
}

// One row per character, id-keyed above rather than name-keyed: the id is
// stable across sessions and a display name is not what tells two occupants
// apart. The name is a button and not a label, because clicking it has to
// walk the same path a typed command would — it sends `consider <name>`,
// which prints the character's description and stats in the log. Nothing is
// described in the row itself: a description is read on demand.
function CharacterRow({ entry, marker, action, onCommand }: CharacterRowProps) {
  const { character } = entry;
  return (
    <div className="presence-row">
      <span className="presence-marker" aria-hidden="true">{marker}</span>
      <div className="presence-body">
        <div className="presence-line">
          <button
            type="button"
            className="presence-name presence-interact"
            aria-label={`Look at ${character.name}`}
            title={`Look at ${character.name}`}
            onClick={() => onCommand(`consider ${character.name}`)}
          >
            {character.name}
          </button>
          {entry.ordinal !== undefined && <span className="presence-tag">{entry.ordinal}</span>}
        </div>
        {hasStats(character.stats) && (
          <div className="presence-stats">
            {character.stats.map((stat) => (
              <StatBar key={stat.id} stat={stat} />
            ))}
          </div>
        )}
      </div>
      {/* The verb the name click does not say: talk to an NPC, attack an enemy.
          With
          several of one name each row keeps its own button, and the server
          takes the first match, as it does for interact. */}
      <ActionIcon
        kind={action}
        label={action === 'attack' ? `Attack ${character.name}` : `Talk to ${character.name}`}
        onClick={() =>
          onCommand(action === 'attack' ? `attack ${character.name}` : `interact ${character.name}`)
        }
      />
    </div>
  );
}
