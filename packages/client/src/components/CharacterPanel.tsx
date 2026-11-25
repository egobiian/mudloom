import type { IPlayerPublic, IStat } from '@mudloom/shared';

import { StatBar } from './StatBar.js';

export interface CharacterPanelProps {
  player: IPlayerPublic;
  stats: readonly IStat[];
}

// The portrait, the name and whatever stats the world publishes for this
// player, in the panel treatment the design uses.
export function CharacterPanel({ player, stats }: CharacterPanelProps) {
  return (
    <div className="panel character-panel">
      <span className="section-label">Character</span>
      {/* 56x56 placeholder: there is no portrait in the contract, so none is
          invented. The hatched fill this class draws is the design's stand-in
          for every entity that has no image. */}
      <div className="character-panel-portrait" />
      <p className="character-panel-name">{player.username}</p>
      {stats.length > 0 && (
        <div className="character-panel-stats">
          {stats.map((stat) => (
            <StatBar key={stat.id} stat={stat} />
          ))}
        </div>
      )}
    </div>
  );
}
