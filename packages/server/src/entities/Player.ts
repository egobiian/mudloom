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
  // The one thing about a player that is not fixed for life, which is why it is
  // the one field of the three that is not readonly: a reconnection hands the
  // same player a different socket. Private, so the rebinding goes through
  // attach() instead of being a write anybody can make in passing.
  private currentSocket: PlayerSocket;
  // Absent until the player is placed, because that moment is real: both '' and
  // a guessed room id would be lies about it.
  currentRoomId: string | undefined;

  constructor(username: string, socket: PlayerSocket) {
    this.id = randomUUID();
    this.username = username;
    this.currentSocket = socket;
  }

  // A getter and not a method, so every call site keeps reading
  // `player.socket.emit(...)`: whoever wants to talk to a player has no reason
  // to know that which socket they hold can change.
  get socket(): PlayerSocket {
    return this.currentSocket;
  }

  // What a reconnection does: the player keeps their identity and gets a new
  // socket, and nothing else about them changes — same id, same username, same
  // room. The room is not told, because from its side nothing happened.
  attach(socket: PlayerSocket): void {
    this.currentSocket = socket;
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
