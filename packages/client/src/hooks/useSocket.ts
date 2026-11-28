import { useEffect, useRef, useState } from 'react';
import { io, type Socket } from 'socket.io-client';

import type { ClientToServerEvents, ServerToClientEvents } from '@mudloom/shared';

// socket.io-client's Socket<Listen, Emit> takes the events it listens for
// first and the ones it emits second — the mirror of the server's
// Server<ClientToServerEvents, ServerToClientEvents> in
// packages/server/src/entities/Player.ts. Reversed, it still typechecks and
// then rejects every emit the client makes.
type AppSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

// The typed socket and its live connection state.
//
// Anchored to the origin the page was served from rather than a literal host:
// in development Vite proxies /socket.io to the engine (see vite.config.ts),
// and in production the engine serves this bundle itself. A hardcoded host
// would work in one of those and break in the other.
export function useSocket(): { socket: AppSocket; connected: boolean } {
  // A ref, not a lazy useState initializer: React calls a useState
  // initializer twice in Strict Mode and discards one result, which would
  // open and leak a second connection. The null check guards the ref
  // against the same double render without that cost, because the ref
  // object — unlike the discarded render — is shared across both calls.
  //
  // Created without connecting: the effect below is what connects, and it is
  // the only place that does. With socket.io's default autoConnect the socket
  // would start connecting here as well, and the effect's connect() — landing
  // once the manager had already opened — sent the namespace CONNECT a second
  // time on the same session, which dropped it as its websocket upgrade began
  // and left the page reconnecting a second later.
  const socketRef = useRef<AppSocket | null>(null);
  if (socketRef.current === null) {
    socketRef.current = io({ autoConnect: false });
  }
  const socket = socketRef.current;

  // Read the socket's own current state as the starting point rather than
  // assuming disconnected: Strict Mode replays the effect below against
  // this same socket, and by the second run the connection may already
  // have settled one way or the other.
  const [connected, setConnected] = useState(socket.connected);

  useEffect(() => {
    const handleConnect = (): void => setConnected(true);
    const handleDisconnect = (): void => setConnected(false);

    socket.on('connect', handleConnect);
    socket.on('disconnect', handleDisconnect);
    setConnected(socket.connected);

    // Reconnection stays enabled: a socket that drops and comes back sends its
    // name again, which recovers the player whenever the server held their
    // session (App's handleConnect). Strict Mode's replay disconnects
    // this same socket on its simulated unmount, so connect() here is what
    // brings it back for the second, real mount rather than leaving it dead.
    socket.connect();

    return () => {
      socket.off('connect', handleConnect);
      socket.off('disconnect', handleDisconnect);
      socket.disconnect();
    };
  }, [socket]);

  return { socket, connected };
}
