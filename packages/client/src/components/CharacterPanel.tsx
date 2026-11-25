import type { IPlayerPublic, IStat } from '@mudloom/shared';

import { StatBar } from './StatBar.js';
import { isLevel, levelBadge } from './stat-tones.js';

export interface CharacterPanelProps {
  player: IPlayerPublic;
  stats: readonly IStat[];
}

// The name, the level badge and whatever stats the world publishes for this
// player, at the top of the left column. There is no portrait: the contract
// carries none for a player, and the UI draws no images.
export function CharacterPanel({ player, stats }: CharacterPanelProps) {
  const badge = levelBadge(stats);
  // Level is already on the badge, so it is not repeated as a row.
  const rows = stats.filter((stat) => !isLevel(stat));

  return (
    <div className="panel character-panel">
      <span className="section-label">Character</span>
      <div className="character-panel-identity">
        <p className="character-panel-name">{player.username}</p>
        {badge !== undefined && <span className="character-panel-level">{badge}</span>}
      </div>
      {rows.length > 0 && (
        <div className="character-panel-stats">
          {rows.map((stat) => (
            <StatBar key={stat.id} stat={stat} />
          ))}
        </div>
      )}
    </div>
  );
}
