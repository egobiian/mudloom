import { randomUUID } from 'node:crypto';

import type { ClientToServerEvents, IPlayerPublic, ServerToClientEvents } from '@mudloom/shared';
import type { Socket } from 'socket.io';

// Exported because ConnectionHandler names the same socket, and two spellings of
// it would drift apart. Listen events first, emit events second: reversed, the
// generics still typecheck and then reject every emit the server makes.
export type PlayerSocket = Socket<ClientToServerEvents, ServerToClientEvents>;

// A connected player, internal to the server like Room: the client only ever
// sees the IPlayerPublic that toPublic() builds.
export class Player {
  // Generated in here rather than accepted, so nothing outside a player gets to
  // choose its identity. An id that survives a session comes from a store.
  readonly id: string;
  readonly username: string;
  readonly socket: PlayerSocket;
  // Absent until the player is placed, because that moment is real: both '' and
  // a guessed room id would be lies about it.
  currentRoomId: string | undefined;

  constructor(username: string, socket: PlayerSocket) {
    this.id = randomUUID();
    this.username = username;
    this.socket = socket;
  }

  // A fresh literal rather than a spread of `this`, the way Room.toState()
  // builds its own: the socket must not be reachable from what crosses the
  // wire, and which room a player is in is the room's to report.
  toPublic(): IPlayerPublic {
    return {
      id: this.id,
      username: this.username,
    };
  }
}
