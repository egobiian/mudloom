import type { IPlayerPublic } from '@mudloom/shared';

// There is no `health` anywhere on IPlayerPublic, or on any player type in
// @mudloom/shared: combat, and a real health field with it, arrives much
// later. These two numbers are the client's own placeholder until the
// server has something to say about them — taken as props with a default
// rather than read off the player, so that wiring in a real value later is a
// prop change here, not a rewrite.
const DEFAULT_HEALTH = 100;
const DEFAULT_MAX_HEALTH = 100;

export interface CharacterPanelProps {
  player: IPlayerPublic;
  health?: number;
  maxHealth?: number;
}

// The one number on this component that is data rather than styling, which is
// why it reaches the element as a custom property instead of a class. A class
// per width would have to quantise — 58 of 70 is 83%, and a bar that rounds it
// to 80 is reporting a health the player does not have. global.css still owns
// the height, the colour and the radius; only the extent comes from here.
function healthPercent(health: number, maxHealth: number): number {
  if (maxHealth <= 0) {
    return 0;
  }
  const percent = (health / maxHealth) * 100;
  return Math.min(100, Math.max(0, percent));
}

// The portrait, the name and a health bar, in the panel treatment the
// design uses. This is not a horizontal bar across the page: the design puts
// health inside this card, at the top of the left column. Only health — no
// mana, no energy, no level, no class: none of those exist in the contract.
export function CharacterPanel({
  player,
  health = DEFAULT_HEALTH,
  maxHealth = DEFAULT_MAX_HEALTH,
}: CharacterPanelProps) {
  const percent = healthPercent(health, maxHealth);

  return (
    <div className="panel character-panel">
      <span className="section-label">Character</span>
      {/* 56x56 placeholder: there is no portrait in the contract, so none is
          invented. The hatched fill this class draws is the design's stand-in
          for every entity that has no image. */}
      <div className="character-panel-portrait" />
      <p className="character-panel-name">{player.username}</p>
      <div className="character-panel-health">
        <div className="character-panel-health-label">
          <span className="character-panel-health-caption">Health</span>
          <span className="character-panel-health-value">
            {health}/{maxHealth}
          </span>
        </div>
        <div className="character-panel-health-track">
          <div
            className="character-panel-health-fill"
            style={{ width: `${percent}%` }}
          />
        </div>
      </div>
    </div>
  );
}
