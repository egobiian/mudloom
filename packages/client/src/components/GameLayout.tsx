import type { ReactNode } from 'react';

// Takes the four regions as props rather than composing them itself: what
// renders inside each column is App's decision, not this component's, and a
// layout that imports its own children could never be looked at, or tested,
// on its own.
export interface GameLayoutProps {
  header: ReactNode;
  left: ReactNode;
  centre: ReactNode;
  right: ReactNode;
}

// A full-viewport shell: the header on top and, under it, three edge-to-edge
// columns — the player's own panels, the room and the log, and what is
// around the player. The shell never scrolls on a wide screen; each side
// column scrolls on its own and the log scrolls inside the centre.
//
// The class names below are the only thing this component owns; every rule
// that makes them behave — the grid tracks, the `min-height: 0` that lets a
// column shrink below its content, the narrow-screen fallbacks — belongs to
// the stylesheet.
export function GameLayout({ header, left, centre, right }: GameLayoutProps) {
  return (
    <div className="game-layout">
      <div className="game-layout-header">{header}</div>
      <main className="game-layout-main">
        <aside className="game-layout-left">{left}</aside>
        <div className="game-layout-centre">{centre}</div>
        <aside className="game-layout-right">{right}</aside>
      </main>
    </div>
  );
}
