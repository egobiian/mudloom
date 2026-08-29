import type {
  ClientToServerEvents,
  IPlayerPublic,
  IRoomState,
  JoinRejection,
  ServerToClientEvents,
} from '@mudloom/shared';
import { PROTOCOL_VERSION } from '@mudloom/shared';
import type { Server as IOServer } from 'socket.io';

import { Player } from '../entities/Player.js';
import type { PlayerSocket } from '../entities/Player.js';
import type { Room } from '../entities/Room.js';
import type { ILogger } from '../logging/logger.js';
import type { WorldManager } from '../world/WorldManager.js';

// Counted in UTF-16 code units, which is what a client's own maxlength on the
// input counts. A limit the two ends measure differently is one the player hits
// without being told why.
const MAX_USERNAME_LENGTH = 20;

// Unicode's own definition of a control character — C0, C1 and DEL. Spelling the
// ranges out by hand is how one of them gets missed.
const CONTROL_CHARACTERS = /\p{Cc}/u;

// Server-owned, so it stays out of @mudloom/shared.
export interface ConnectionHandlerOptions {
  io: IOServer<ClientToServerEvents, ServerToClientEvents>;
  world: WorldManager;
  logger: ILogger;
  // Only for the greeting. The engine holds the name; the handler prints it.
  worldName: string;
  // One call, and deliberately nothing larger. This class needs a command run;
  // it does not need the parser that resolves one, and it certainly does not
  // need the engine that command runs against — GameEngine holds both and
  // closes over them, the same way `who` and `quit` were each handed the single
  // operation they needed. Not named runCommand: that is the containment in
  // entity-hooks.ts, and one name over two things in one call graph is a trap
  // for whoever reads it next.
  onCommand: (playerId: string, input: string) => void;
  // The other half of what onCommand withholds, and withheld for the same
  // reason. A room's hooks run against an IEngineAPI, and the IEngineAPI is
  // GameEngine: a handler able to run one on its own is a handler holding the
  // engine. It already has the other two arguments Room's methods take — the
  // player, and this logger — so the one it must not have is supplied by
  // whoever does, and the call still lands on Room's own method, which is the
  // only route to the containment (§8.1).
  //
  // Two callbacks and not one taking the hook's name, which is the choice Room
  // made in the same place: a caller free to name the hook is free to name the
  // wrong one. Named after those methods and not after the moments that fire
  // them, because a callback called onLogin invites the next login-time concern
  // into it, and each of these runs one hook and nothing else.
  runEnterHook: (room: Room, playerId: string) => void;
  runLeaveHook: (room: Room, playerId: string) => void;
}

// The session lifecycle: who is connected, who they are, and where they stand.
// Every rule about entering the world lives here, and every one of them is
// checked on this side of the socket — the payload is typed at build time and
// the client can still send anything at all.
export class ConnectionHandler {
  private readonly io: IOServer<ClientToServerEvents, ServerToClientEvents>;
  private readonly world: WorldManager;
  private readonly logger: ILogger;
  private readonly worldName: string;
  private readonly onCommand: (playerId: string, input: string) => void;
  private readonly runEnterHook: (room: Room, playerId: string) => void;
  private readonly runLeaveHook: (room: Room, playerId: string) => void;
  // Three views of the same players, each answering a question the others
  // cannot. socket.id is the teardown key, player.id is what the engine sends
  // to, and the folded name is what answers `name-taken` and what a resumeId is
  // matched against. All three are emptied together: a name index that does not
  // clear leaves the world uninhabitable by accumulated ghosts.
  private readonly bySocketId = new Map<string, Player>();
  private readonly byPlayerId = new Map<string, Player>();
  private readonly byFoldedName = new Map<string, Player>();

  constructor(options: ConnectionHandlerOptions) {
    this.io = options.io;
    this.world = options.world;
    this.logger = options.logger;
    this.worldName = options.worldName;
    this.onCommand = options.onCommand;
    this.runEnterHook = options.runEnterHook;
    this.runLeaveHook = options.runLeaveHook;

    this.io.on('connection', (socket) => {
      // An exception thrown out of a socket.io listener is not caught by
      // socket.io: it surfaces as an uncaught exception and takes the process
      // down with every player in it. All three listeners are wrapped so one
      // malformed message costs one player rather than the world.
      socket.on('player:join', (data) => {
        void this.join(socket, data).catch((error: unknown) => {
          this.logger.error('Join failed', { socket: socket.id, error: messageOf(error) });
          // Disconnected rather than left waiting: this socket is owed an answer
          // that is no longer coming, and it holds no session to protect.
          socket.disconnect(true);
        });
      });

      // The third door into the same building. runCommand already contains the
      // world-authored execute, so what this catches is everything around it —
      // the checks below, the parse, the lookup in the registry — none of which
      // should ever throw, which is exactly why nothing downstream is watching
      // for it. The socket is left open, unlike a failed join: it holds a live
      // session, and one command lost to an engine bug is no reason to end it.
      socket.on('player:command', (data) => {
        try {
          this.command(socket, data);
        } catch (error) {
          this.logger.error('Command dispatch failed', {
            socket: socket.id,
            error: messageOf(error),
          });
        }
      });

      socket.on('disconnect', () => {
        try {
          this.leave(socket);
        } catch (error) {
          this.logger.error('Teardown failed', { socket: socket.id, error: messageOf(error) });
        }
      });
    });
  }

  // What GameEngine.sendTo addresses.
  getPlayer(playerId: string): Player | undefined {
    return this.byPlayerId.get(playerId);
  }

  // What /healthz counts.
  getPlayerCount(): number {
    return this.byPlayerId.size;
  }

  // What the session `who` reads. Public projections and not the Player
  // objects: a command reaching a socket through the list it was handed would
  // be a way around every rule about who may write to whom, and the whole of
  // what `who` has to say is already in IPlayerPublic.
  listPlayers(): IPlayerPublic[] {
    const players: IPlayerPublic[] = [];

    for (const player of this.byPlayerId.values()) {
      players.push(player.toPublic());
    }

    return players;
  }

  // Called when the engine stops, so it can be started again against the same
  // world: the rooms outlive the transport, and a room still holding yesterday's
  // occupants would greet the next session with a crowd of ghosts.
  //
  // No onLeave, unlike the teardown below. Closing the transport disconnects
  // every client, so a player who was connected has already left through that
  // path with their room told and their hook run; whatever this still finds is
  // the residue of a server stopping, and a server stopping is not somebody
  // walking out of a room (§8.1).
  clear(): void {
    for (const player of this.byPlayerId.values()) {
      this.roomOf(player)?.removePlayer(player.id);
    }

    this.bySocketId.clear();
    this.byPlayerId.clear();
    this.byFoldedName.clear();
  }

  private async join(socket: PlayerSocket, data: unknown): Promise<void> {
    // A second join on one socket would leave the first player indexed and
    // unreachable. There is no rejection reason for it and none should be
    // invented: JoinRejection is for what a player can act on, and this is a
    // client bug. §13.3's "never a silent drop" is about a client stuck on the
    // login screen with nowhere to print an error; this one has its welcome.
    if (this.bySocketId.has(socket.id)) {
      this.logger.warn('Ignoring a second join on one socket', { socket: socket.id });
      return;
    }

    if (typeof data !== 'object' || data === null) {
      this.reject(socket, { reason: 'invalid-name', detail: 'A join carries a username.' });
      return;
    }

    // Before the name, because a client that does not agree on the protocol is
    // one whose fields cannot be trusted to mean what they say. A client that
    // sends no protocol at all fails here too, which is right: it predates the
    // handshake.
    const protocol = 'protocol' in data ? data.protocol : undefined;
    if (protocol !== PROTOCOL_VERSION) {
      this.reject(socket, { reason: 'stale-client', expected: PROTOCOL_VERSION });
      return;
    }

    const username = this.validateUsername(socket, 'username' in data ? data.username : undefined);
    if (username === undefined) {
      return;
    }

    // Case-folded, so User1, user1 and USER1 are one name.
    const folded = username.toLowerCase();
    const holder = this.byFoldedName.get(folded);
    if (holder !== undefined) {
      const resumeId = 'resumeId' in data ? data.resumeId : undefined;
      // A resumeId is only ever an answer about the player already holding this
      // name, so it grants nothing a plain join would not.
      if (typeof resumeId === 'string' && resumeId === holder.id) {
        await this.takeOver(holder, socket);
        return;
      }

      this.reject(socket, { reason: 'name-taken' });
      return;
    }

    const room = this.world.getStartRoom();
    const player = new Player(username, socket);
    player.currentRoomId = room.id;

    // Indexed and placed before the welcome is sent, so the state the newcomer
    // receives includes the newcomer: room:update replaces the client's list
    // rather than merging into it, so a list missing its owner is a wrong list.
    room.addPlayer(player.id);
    this.bySocketId.set(socket.id, player);
    this.byPlayerId.set(player.id, player);
    this.byFoldedName.set(folded, player);
    await socket.join(room.id);

    socket.emit('game:welcome', {
      room: this.stateOf(room),
      playerId: player.id,
      protocol: PROTOCOL_VERSION,
      // A greeting and nothing more: the payload already carries the whole
      // IRoomState, so a message repeating the description prints the room twice.
      message: `Welcome to ${this.worldName}, ${player.username}.`,
    });

    // socket.to() excludes the sender, whose own view of this arrived above. No
    // `origin`: it is absent exactly when a player spawns into the world rather
    // than walking in from somewhere (§6.3).
    socket.to(room.id).emit('room:playerJoined', { player: player.toPublic() });

    this.logger.info('Player joined', { player: player.username, room: room.id });

    // Last of everything above, and the welcome is the part that matters: a
    // hook speaks to the player through game:output, and a client that has not
    // been welcomed is still on the login screen with nowhere to print it
    // (§8.1). By this line the newcomer is placed, indexed and in the room's
    // group, so a hook that asks the engine about them is answered about a
    // player who is already wholly in the world. Behind the log line too, so a
    // hook that fails is reported after the join it belongs to.
    this.runEnterHook(room, player.id);
  }

  // The trimmed name, or undefined once the socket has been told why not. Each
  // detail names the rule rather than reporting a refusal, because this is the
  // one class of failure the player can fix from where they are standing.
  private validateUsername(socket: PlayerSocket, raw: unknown): string | undefined {
    if (typeof raw !== 'string') {
      this.reject(socket, { reason: 'invalid-name', detail: 'A username has to be text.' });
      return undefined;
    }

    const username = raw.trim();

    if (username === '') {
      this.reject(socket, { reason: 'invalid-name', detail: 'A username cannot be blank.' });
      return undefined;
    }

    if (username.length > MAX_USERNAME_LENGTH) {
      this.reject(socket, {
        reason: 'invalid-name',
        detail: `A username is at most ${MAX_USERNAME_LENGTH} characters.`,
      });
      return undefined;
    }

    if (CONTROL_CHARACTERS.test(username)) {
      this.reject(socket, {
        reason: 'invalid-name',
        detail: 'A username cannot contain control characters.',
      });
      return undefined;
    }

    return username;
  }

  // A reconnecting player reclaiming their own session. For the room nothing
  // happened, so it is told nothing: no room:playerLeft, no room:playerJoined
  // and no onLeave either — a player who never left is not one the room says
  // goodbye to.
  private async takeOver(player: Player, socket: PlayerSocket): Promise<void> {
    const previous = player.socket;

    // Dropped from the socket index before the old socket is closed, and that
    // order is the whole trick: the disconnect handler keys off this index, so
    // once the entry is gone the teardown it would otherwise run finds nothing.
    // Reversed, the reconnection tears down the session it came to rescue.
    this.bySocketId.delete(previous.id);
    previous.disconnect(true);

    player.attach(socket);
    this.bySocketId.set(socket.id, player);

    // The room the player never left. Unreachable as things stand — a tracked
    // player is a placed one — so it throws rather than relocating anybody: the
    // containment above turns that into one logged line and one dropped socket.
    const room = this.roomOf(player);
    if (room === undefined) {
      throw new Error(
        `Player '${player.username}' is tracked as connected but stands in no room.`,
      );
    }

    await socket.join(room.id);

    socket.emit('game:welcome', {
      room: this.stateOf(room),
      playerId: player.id,
      protocol: PROTOCOL_VERSION,
      message: `Welcome back to ${this.worldName}, ${player.username}.`,
    });

    this.logger.info('Player resumed a session', { player: player.username, room: room.id });
  }

  // Everything a player:command has to survive before there is a line to parse.
  // The payload is typed at build time and the client can still send anything at
  // all, so each of the two things that type asserts is checked here (§13.3).
  private command(socket: PlayerSocket, data: unknown): void {
    const player = this.bySocketId.get(socket.id);

    // A command from a socket that never joined has no player to attribute it
    // to and no session to run it against. Logged and dropped, exactly like the
    // second join above: this client is still on the login screen, where a
    // game:output has nowhere to be printed.
    if (player === undefined) {
      this.logger.warn('Ignoring a command from a socket that never joined', {
        socket: socket.id,
      });
      return;
    }

    // Two ways one payload is malformed — not an object at all, or an `input`
    // that is not a string — and one answer for both, because there is nothing
    // the player could do differently about either.
    const input =
      typeof data === 'object' && data !== null && 'input' in data ? data.input : undefined;

    if (typeof input !== 'string') {
      // Answered, where the second join is not, and the difference is the
      // player: this one has joined, so they have a log to print into and they
      // typed something they are waiting on. Dropped in silence it would look
      // exactly like a command that ran and did nothing, so they would type it
      // again and again. The line names the client rather than the input,
      // because a malformed payload is a client bug and no word they could pick
      // instead would fix it.
      socket.emit('game:output', {
        type: 'error',
        content: 'Your client sent a command this server could not read.',
      });
      this.logger.warn('Ignoring a malformed command payload', {
        socket: socket.id,
        player: player.username,
      });
      return;
    }

    // Handed over as typed, whitespace and all. The parser already reads a blank
    // line as a player pressing Enter and answers nothing; a second rule about
    // it here is the one that goes stale when that one changes.
    this.onCommand(player.id, input);
  }

  // The one teardown, and it lives on the path that cannot be designed away: a
  // connection dying. Every other way out of the world — a quit command, the
  // client's Exit button — closes the socket and arrives here, because teardown
  // in two places runs onLeave twice and broadcasts the departure twice (§8.1).
  private leave(socket: PlayerSocket): void {
    const player = this.bySocketId.get(socket.id);

    // Either this socket never joined, or its player was taken over by a
    // reconnection — which removed this entry on purpose.
    if (player === undefined) {
      return;
    }

    const room = this.roomOf(player);
    if (room !== undefined) {
      // Before any part of the departure, and the three indexes below are
      // cleared after this whole block for the same reason: the player is still
      // in the occupant list and still reachable by id, so a hook that asks the
      // engine where they are is answered with this room rather than with
      // nothing (§8.1).
      this.runLeaveHook(room, player.id);

      room.removePlayer(player.id);
      // io.to and not socket.to: by now the socket has left its rooms, so the
      // sender-excluding form has nothing left to exclude. No `destination` —
      // absent exactly when a player disconnects rather than walking out (§6.3).
      this.io.to(room.id).emit('room:playerLeft', { player: player.toPublic() });
    }

    this.bySocketId.delete(socket.id);
    this.byPlayerId.delete(player.id);
    this.byFoldedName.delete(player.username.toLowerCase());

    this.logger.info('Player left', { player: player.username });
  }

  private roomOf(player: Player): Room | undefined {
    const roomId = player.currentRoomId;
    return roomId === undefined ? undefined : this.world.getRoom(roomId);
  }

  // Public because GameEngine.getRoom answers with the same projection: a room's
  // occupants are only nameable from here, so anything handing an IRoomState out
  // has to come through this class to build one.
  stateOf(room: Room): IRoomState {
    // Room.toState() leaves players empty on purpose, and its own comment says
    // why: a room tracks ids, and a username invented from an id would put a
    // wrong name on somebody's screen. Whoever holds the usernames projects
    // them, and that is this class. Spread rather than rebuilt, so the optional
    // keys toState() deliberately left out stay out.
    return { ...room.toState(), players: this.occupantsOf(room) };
  }

  private occupantsOf(room: Room): IPlayerPublic[] {
    const occupants: IPlayerPublic[] = [];

    for (const playerId of room.getPlayers()) {
      const player = this.byPlayerId.get(playerId);
      // An id with nobody connected behind it is not projected. Today that
      // cannot happen; once players outlive a connection it is one who is offline.
      if (player !== undefined) {
        occupants.push(player.toPublic());
      }
    }

    return occupants;
  }

  private reject(socket: PlayerSocket, rejection: JoinRejection): void {
    // Answered, never dropped: the client is on the login screen with no log to
    // print into, so a join that fails in silence cannot be told from one that
    // hung (§13.3). The socket stays open, so the player can try another name
    // without reconnecting.
    socket.emit('game:rejected', rejection);
    this.logger.debug('Join rejected', { socket: socket.id, reason: rejection.reason });
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
