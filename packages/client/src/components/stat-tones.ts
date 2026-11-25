import type { IStat } from '@mudloom/shared';

// How a stat is tinted. This is presentation for the demo's stat ids, with a
// neutral fallback: the engine gives a stat no meaning beyond its id, label,
// value and optional max, so a world that publishes other stats still renders
// every one of them, just without a tone. Red is reserved for health.
export type StatTone = 'danger' | 'magic' | 'reward' | 'neutral';

const TONES: Readonly<Record<string, StatTone>> = {
  health: 'danger',
  experience: 'magic',
  gold: 'reward',
};

export function toneOf(id: string): StatTone {
  return TONES[id] ?? 'neutral';
}

// Level is a badge beside the name rather than a row of its own, so the panel
// takes it out of the list it draws as stats.
const LEVEL_ID = 'level';

export function isLevel(stat: IStat): boolean {
  return stat.id === LEVEL_ID;
}

// "LVL 01": zero-padded to two digits so the badge keeps its width from
// level 1 to level 99.
export function levelBadge(stats: readonly IStat[]): string | undefined {
  const level = stats.find(isLevel);
  return level !== undefined ? `LVL ${String(level.value).padStart(2, '0')}` : undefined;
}
