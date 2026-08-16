import type { ReactNode } from 'react';

// Takes the four regions as props rather than composing them itself: what
// renders inside each column is Task 5.6's decision, not this component's,
// and a layout that imports its own children could never be looked at, or
// tested, on its own.
export interface GameLayoutProps {
  header: ReactNode;
  left: ReactNode;
  centre: ReactNode;
  right: ReactNode;
}

// Three columns, not two, laid out with flex rather than CSS Grid: the
// design gives the left and right asides a fixed basis and lets the centre
// absorb every spare pixel through a `flex-grow` of 999, which a grid with
// fixed tracks would not do without an extra rule. The same `flex-wrap` that
// makes that work is also the entire responsive story — the columns stack on
// a narrow screen with no media query at all.
//
// The class names below are the only thing this component owns; every rule
// that makes them look like the design — including the centre column's
// `overflow: hidden` and `min-height: 0`, both load-bearing for the log that
// lands in Task 5.4 — belongs to the stylesheet Task 5.7 writes.
export function GameLayout({ header, left, centre, right }: GameLayoutProps) {
  return (
    <div className="game-layout">
      <div className="game-layout-header">{header}</div>
      <main className="game-layout-main">
        <div className="game-layout-left">{left}</div>
        <div className="game-layout-centre">{centre}</div>
        <div className="game-layout-right">{right}</div>
      </main>
    </div>
  );
}
