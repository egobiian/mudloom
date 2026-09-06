export interface HeaderProps {
  // Sends a player:command, the same path a typed `quit` would take. The
  // socket itself stays out of this component: teardown lives in the
  // server's disconnect handler, and this button is one more door to that
  // same operation rather than a second implementation of it. Closing the
  // socket here instead would work by accident today and diverge the moment
  // `quit` grows a goodbye — which it already has.
  onCommand: (input: string) => void;
}

export function Header({ onCommand }: HeaderProps) {
  return (
    <header className="app-header">
      <div className="app-header-logo">
        <span className="app-header-logo-mud">Mud</span>
        <span className="app-header-logo-loom">loom</span>
      </div>
      <button
        type="button"
        className="app-header-disconnect"
        onClick={() => onCommand('quit')}
      >
        Disconnect
      </button>
    </header>
  );
}
