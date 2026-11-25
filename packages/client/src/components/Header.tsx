export interface HeaderProps {
  // Sends a player:command, the same path a typed `quit` would take. The
  // socket itself stays out of this component: teardown lives in the
  // server's disconnect handler, and this button is one more door to that
  // same operation rather than a second implementation of it. Closing the
  // socket here instead would work by accident today and diverge the moment
  // `quit` grows a goodbye — which it already has.
  onCommand: (input: string) => void;
  // Whether the socket is up right now. Only displayed; socket.io retries on
  // its own, so there is nothing for the player to do about it.
  connected: boolean;
}

export function Header({ onCommand, connected }: HeaderProps) {
  return (
    <header className="app-header">
      <div className="app-header-logo">
        <span className="app-header-logo-mud">Mud</span>
        <span className="app-header-logo-loom">loom</span>
      </div>
      <div className="app-header-actions">
        <span
          className={`app-header-status ${connected ? 'app-header-status-online' : 'app-header-status-offline'}`}
          role="status"
        >
          <span className="app-header-dot" aria-hidden="true" />
          {connected ? 'Online' : 'Reconnecting…'}
        </span>
        <button
          type="button"
          className="app-header-disconnect"
          onClick={() => onCommand('quit')}
        >
          Disconnect
        </button>
      </div>
    </header>
  );
}
