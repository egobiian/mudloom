import type { IPlayerPublic, IStat } from '@mudloom/shared';

export interface CharacterPanelProps {
  player: IPlayerPublic;
  stats: readonly IStat[];
}

// The one number on this component that is data rather than styling, which is
// why it reaches the element as an inline width instead of a class. A class
// per width would have to quantise — 58 of 70 is 83%, and a bar that rounds it
// to 80 is reporting a value the player does not have. global.css still owns
// the height, the colour and the radius; only the extent comes from here.
// The server guarantees max is above zero, but a bar that divides by it stays
// guarded anyway, and a value outside the range is clamped rather than drawn
// past the track.
function barPercent(value: number, max: number): number {
  if (max <= 0) {
    return 0;
  }
  const percent = (value / max) * 100;
  return Math.min(100, Math.max(0, percent));
}

// The portrait, the name and whatever stats the world publishes for this
// player, in the panel treatment the design uses. The engine gives a stat no
// meaning beyond its label, value and optional max, so every row is drawn the
// same way: with a max it gets a bar, without one it is a label and a number.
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
            <div key={stat.id} className="character-panel-stat">
              <div className="character-panel-stat-label">
                <span className="character-panel-stat-caption">{stat.label}</span>
                <span className="character-panel-stat-value">
                  {stat.max !== undefined ? `${stat.value}/${stat.max}` : stat.value}
                </span>
              </div>
              {stat.max !== undefined && (
                <div className="character-panel-stat-track">
                  <div
                    className="character-panel-stat-fill"
                    style={{ width: `${barPercent(stat.value, stat.max)}%` }}
                  />
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
