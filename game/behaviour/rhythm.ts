// The periods this world keeps, counted in pulses.
//
// The engine beats and nothing more: a fixed heartbeat, four a second as it is
// configured by default, handed to every room with a number attached. It ships
// no tick, and the omission is deliberate — the long period a MUD runs its
// regeneration and its weather on is a decision about one game, never about all
// of them. So the decision is made here, in the world, and this file is where a
// creator opening game/ finds out that the engine gives a count and the world
// decides what a period of it means.
//
// Two things follow from counting pulses instead of seconds of our own.
// Everything that divides the same number agrees without arranging anything:
// two rooms on the tick below speak on the same beat for free, and no room has
// to know that the other exists. And the rhythm outlives a change of rate —
// slow the engine down and the whole world slows together, still in step with
// itself, because nothing here was written in seconds.
//
// Two periods so far, the tick and the combat round. A world wanting more writes
// more, and each is a line: a wandering trader, a season turning all count off
// the same number, and completesPeriod answers for whichever is being asked
// about.

// The long period of this world, the one a MUD traditionally calls a tick. 120
// pulses is thirty seconds at the engine's default rate: long enough that
// whatever happens on it reads as an event rather than as a room talking, and
// short enough to land while a player who stopped to look around is still
// standing there.
export const TICK_PULSES = 120;

// One exchange of blows. 8 pulses is two seconds at the engine's default rate:
// quick enough that a fight has a pulse of its own, slow enough to read each
// line and decide whether to stay.
export const ROUND_PULSES = 8;

// Against the engine's count rather than a tally of our own. A room keeping its
// own would start counting from the first pulse it saw and drift away from
// every other room doing the same, which is the one thing a shared number is
// worth having.
export function completesPeriod(pulse: number, period: number): boolean {
  return pulse % period === 0;
}
