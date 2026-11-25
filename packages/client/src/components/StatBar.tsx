import type { IStat } from '@mudloom/shared';

import { toneOf } from './stat-tones.js';

export interface StatBarProps {
  stat: IStat;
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

// One stat, drawn the same way wherever it appears — the player's panel or a
// character in the sidebar. The engine gives a stat no meaning beyond its
// label, value and optional max, so with a max it gets a bar, and without one
// it is a label and a number. Its tone comes from the id (see stat-tones.ts)
// and reaches the stylesheet as a modifier class.
export function StatBar({ stat }: StatBarProps) {
  return (
    <div className={`stat-bar stat-bar-${toneOf(stat.id)}`}>
      <div className="stat-bar-label">
        <span className="stat-bar-caption">{stat.label}</span>
        <span className="stat-bar-value">
          {stat.max !== undefined ? `${stat.value} / ${stat.max}` : stat.value}
        </span>
      </div>
      {stat.max !== undefined && (
        <div className="stat-bar-track">
          <div className="stat-bar-fill" style={{ width: `${barPercent(stat.value, stat.max)}%` }} />
        </div>
      )}
    </div>
  );
}
