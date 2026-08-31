import type { IPlayerPublic, IRoomState, JoinRejection } from '@mudloom/shared';
import { PROTOCOL_VERSION } from '@mudloom/shared';

import { Player } from '../entities/Player.js';
import type { Room } from '../entities/Room.js';
import type { ILogger } from '../logging/logger.js';
import type { WorldManager } from '../world/WorldManager.js';
import type { ClientMessage, IPlayerConnection, ServerMessage } from './transport.js';

// Counted in UTF-16 code units, which is what a client's own maxlength on the
// input counts. A limit the two ends measure differently is one the player hits
// without being told why.
const MAX_USERNAME_LENGTH = 20;

// Unicode's own definition of a control character — C0, C1 and DEL. Spelling the
// ranges out by hand is how one of them gets missed.
const CONTROL_CHARACTERS = /\p{Cc}/u;

// Server-owned, so it stays out of @mudloom/shared.
export interface ConnectionHandlerOptions {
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
// Every rule about entering the world lives here, and none of them says anything
// about a wire — this class is handed a connection and a message that has
// already been read off one, so the same rules hold whatever carried them.
export class ConnectionHandler {
  private readonly world: WorldManager;
  private readonly logger: ILogger;
  private readonly worldName: string;
  private readonly onCommand: (playerId: string, input: string) => void;
  private readonly runEnterHook: (room: Room, playerId: string) => void;
  private readonly runLeaveHook: (room: Room, playerId: string) => void;
  // Three views of the same players, each answering a question the others
  // cannot. The connection is the teardown key, player.id is what the engine
  // sends to, and the folded name is what answers `name-taken` and what a
  // resumeId is matched against. All three are emptied together: a name index
  // that does not clear leaves the world uninhabitable by accumulated ghosts.
  //
  // Keyed by the connection object and never by its id, which is the whole of
  // why a transport is free to number its connections however reads best in its
  // own logs: two of them minting ids independently can never collide here.
  private readonly byConnection = new Map<IPlayerConnection, Player>();
  private readonly byPlayerId = new Map<string, Player>();
  private readonly byFoldedName = new Map<string, Player>();

  constructor(options: ConnectionHandlerOptions) {
    this.world = options.world;
    this.logger = options.logger;
    this.worldName = options.worldName;
    this.onCommand = options.onCommand;
    this.runEnterHook = options.runEnterHook;
    this.runLeaveHook = options.runLeaveHook;
  }

  // One of the two doors a transport knocks on, and everything a client can say
  // arrives through it.
  //
  // An exception thrown in here would escape into the transport, which has
  // nowhere to put it: it surfaces as an uncaught exception and
  // takes the process down with every player in it. Both arms are contained, so
  // one malformed message costs one player rather than the world.
  received(connection: IPlayerConnection, message: ClientMessage): void {
    switch (message.type) {
      case 'player:join':
        try {
          this.join(connection, message.username, message.resumeId);
        } catch (error) {
          this.logger.error('Join failed', {
            connection: connection.id,
            error: messageOf(error),
          });
          // Closed rather than left waiting: this connection is owed an answer
          // that is no longer coming, and it holds no session to protect.
          connection.close();
        }
        return;

      case 'player:command':
        try {
          this.command(connection, message.input);
        } catch (error) {
          // runCommand already contains the world-authored execute, so what
          // this catches is everything around it — the lookup below, the parse,
          // the registry — none of which should ever throw, which is exactly
          // why nothing downstream is watching for it. The connection is left
          // open, unlike a failed join: it holds a live session, and one
          // command lost to an engine bug is no reason to end it.
          this.logger.error('Command dispatch failed', {
            connection: connection.id,
            error: messageOf(error),
          });
        }
        return;

      default: {
        // Unreachable while ClientMessage has two members, and that is the
        // point: `message` is never here, so the day a third arrives this
        // assignment stops compiling and the session has to be taught what it
        // means rather than dropping it in silence.
        const unread: never = message;
        this.logger.error('Ignoring a message this session does not understand', {
          connection: connection.id,
          message: unread,
        });
        return;
      }
    }
  }

  // The other door, and the one teardown: it lives on the path that cannot be
  // designed away, a connection dying. Every other way out of the world — a
  // quit command, the client's Exit button — closes the connection and arrives
  // here, because teardown in two places runs onLeave twice and broadcasts the
  // departure twice (§8.1). Contained for the same reason received() is.
  disconnected(connection: IPlayerConnection): void {
    try {
      this.leave(connection);
    } catch (error) {
      this.logger.error('Teardown failed', { connection: connection.id, error: messageOf(error) });
    }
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
  // objects: a command reaching a connection through the list it was handed
  // would be a way around every rule about who may write to whom, and the whole
  // of what `who` has to say is already in IPlayerPublic.
  listPlayers(): IPlayerPublic[] {
    const players: IPlayerPublic[] = [];

    for (const player of this.byPlayerId.values()) {
      players.push(player.toPublic());
    }

    return players;
  }

  // Everything addressed to a room goes through here, and only this class can
  // send it: a room holds occupant ids, and the connection behind an id is in
  // the index above. `except` is the player left out — the newcomer whose own
  // view of a join already arrived, or the mover who is being sent the whole
  // destination instead — so an exclusion is read at the call site rather than
  // inferred from the name of the method.
  //
  // A room nobody declares reaches nobody, which is the same answer as a room
  // standing empty: this is a fan-out, not a lookup, and it has nothing to
  // report about a name it was given.
  sendToRoom(roomId: string, message: ServerMessage, except?: string): void {
    const room = this.world.getRoom(roomId);
    if (room === undefined) {
      return;
    }

    for (const playerId of room.getPlayers()) {
      if (playerId === except) {
        continue;
      }

      // An id with nobody connected behind it is skipped, the same case
      // occupantsOf() leaves out of a room's state.
      const player = this.byPlayerId.get(playerId);
      if (player !== undefined) {
        this.deliver(player, message);
      }
    }
  }

  // The one place the server hands a message to a connection, and the reason
  // it is one place: a transport promises that send() never throws (obligation
  // 4 in transport.ts), and this is what the server does about the transport
  // that breaks the promise. Uncontained, one throwing connection would cut a
  // room's broadcast off at whoever came before it in the list, skip the
  // close() a quit issues after its last message, and — from a move the pulse
  // carries out — reach the timer with nothing above it to catch, ending the
  // process for every player on every other transport. The containment costs
  // the failure exactly one connection, which is what it should have cost, and
  // it is the lesson of entity-hooks.ts applied to the wire: code this class
  // does not own never runs bare, whichever side of the seam it is on.
  //
  // Logged at error rather than debug, because a transport that throws here is
  // a defect in that transport, not a player who left.
  //
  // The answers this class sends to a join — the welcome, a rejection, a
  // resumed session's greeting — deliberately do not come through here. They
  // run inside received(), whose join arm closes a connection that throws,
  // and that is the right answer for that moment: a player whose welcome
  // could not be delivered is one nobody can reach, and kept in the room
  // they would stand there as a ghost. Once a player is in, a throw costs a
  // message and not the session, which is what this method is for.
  deliver(player: Player, message: ServerMessage): void {
    try {
      player.connection.send(message);
    } catch (error) {
      this.logger.error('A transport threw while delivering a message', {
        player: player.username,
        connection: player.connection.id,
        message: message.type,
        error: messageOf(error),
      });
    }
  }

  // Called when the engine stops, so it can be started again against the same
  // world: the rooms outlive the transport, and a room still holding yesterday's
  // occupants would greet the next session with a crowd of ghosts.
  //
  // No onLeave, unlike the teardown below. Closing the transport ends every
  // connection, so a player who was connected has already left through that
  // path with their room told and their hook run; whatever this still finds is
  // the residue of a server stopping, and a server stopping is not somebody
  // walking out of a room (§8.1).
  clear(): void {
    for (const player of this.byPlayerId.values()) {
      this.roomOf(player)?.removePlayer(player.id);
    }

    this.byConnection.clear();
    this.byPlayerId.clear();
    this.byFoldedName.clear();
  }

  private join(connection: IPlayerConnection, raw: string, resumeId: string | undefined): void {
    // A second join on one connection would leave the first player indexed and
    // unreachable. There is no rejection reason for it and none should be
    // invented: JoinRejection is for what a player can act on, and this is a
    // client bug. §13.3's "never a silent drop" is about a client stuck on the
    // login screen with nowhere to print an error; this one has its welcome.
    if (this.byConnection.has(connection)) {
      this.logger.warn('Ignoring a second join on one connection', { connection: connection.id });
      return;
    }

    const username = this.validateUsername(connection, raw);
    if (username === undefined) {
      return;
    }

    // Case-folded, so User1, user1 and USER1 are one name.
    const folded = username.toLowerCase();
    const holder = this.byFoldedName.get(folded);
    if (holder !== undefined) {
      // A resumeId is only ever an answer about the player already holding this
      // name, so it grants nothing a plain join would not.
      if (resumeId === holder.id) {
        this.takeOver(holder, connection);
        return;
      }

      this.reject(connection, { reason: 'name-taken' });
      return;
    }

    const room = this.world.getStartRoom();
    const player = new Player(username, connection);
    player.currentRoomId = room.id;

    // Indexed and placed before the welcome is sent, so the state the newcomer
    // receives includes the newcomer: room:update replaces the client's list
    // rather than merging into it, so a list missing its owner is a wrong list.
    room.addPlayer(player.id);
    this.byConnection.set(connection, player);
    this.byPlayerId.set(player.id, player);
    this.byFoldedName.set(folded, player);

    connection.send({
      type: 'game:welcome',
      data: {
        room: this.stateOf(room),
        playerId: player.id,
        protocol: PROTOCOL_VERSION,
        // A greeting and nothing more: the payload already carries the whole
        // IRoomState, so a message repeating the description prints the room
        // twice.
        message: `Welcome to ${this.worldName}, ${player.username}.`,
      },
    });

    // The newcomer left out, whose own view of this arrived above. No `origin`:
    // it is absent exactly when a player spawns into the world rather than
    // walking in from somewhere (§6.3).
    this.sendToRoom(
      room.id,
      { type: 'room:playerJoined', data: { player: player.toPublic() } },
      player.id,
    );

    this.logger.info('Player joined', { player: player.username, room: room.id });

    // Last of everything above, and the welcome is the part that matters: a
    // hook speaks to the player through game:output, and a client that has not
    // been welcomed is still on the login screen with nowhere to print it
    // (§8.1). By this line the newcomer is placed and indexed, so a hook that
    // asks the engine about them is answered about a player who is already
    // wholly in the world. Behind the log line too, so a hook that fails is
    // reported after the join it belongs to.
    this.runEnterHook(room, player.id);
  }

  // The trimmed name, or undefined once the player has been told why not. Each
  // detail names the rule rather than reporting a refusal, because this is the
  // one class of failure the player can fix from where they are standing.
  //
  // Nothing here asks whether the name is text: a ClientMessage exists, so it
  // is. What a transport cannot judge is what makes a name acceptable, and that
  // is the whole of what is left below.
  private validateUsername(connection: IPlayerConnection, raw: string): string | undefined {
    const username = raw.trim();

    if (username === '') {
      this.reject(connection, { reason: 'invalid-name', detail: 'A username cannot be blank.' });
      return undefined;
    }

    if (username.length > MAX_USERNAME_LENGTH) {
      this.reject(connection, {
        reason: 'invalid-name',
        detail: `A username is at most ${MAX_USERNAME_LENGTH} characters.`,
      });
      return undefined;
    }

    if (CONTROL_CHARACTERS.test(username)) {
      this.reject(connection, {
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
  private takeOver(player: Player, connection: IPlayerConnection): void {
    const previous = player.connection;

    // Dropped from the connection index before the old one is closed, and that
    // order is the whole trick: disconnected() keys off this index, so once the
    // entry is gone the teardown it would otherwise run finds nothing.
    // Reversed, the reconnection tears down the session it came to rescue.
    this.byConnection.delete(previous);
    previous.close();

    player.attach(connection);
    this.byConnection.set(connection, player);

    // The room the player never left. Unreachable as things stand — a tracked
    // player is a placed one — so it throws rather than relocating anybody: the
    // containment in received() turns that into one logged line and one closed
    // connection.
    const room = this.roomOf(player);
    if (room === undefined) {
      throw new Error(
        `Player '${player.username}' is tracked as connected but stands in no room.`,
      );
    }

    connection.send({
      type: 'game:welcome',
      data: {
        room: this.stateOf(room),
        playerId: player.id,
        protocol: PROTOCOL_VERSION,
        message: `Welcome back to ${this.worldName}, ${player.username}.`,
      },
    });

    this.logger.info('Player resumed a session', { player: player.username, room: room.id });
  }

  // Everything a command has to survive before there is a line to parse, which
  // is now one question: whose command is it?
  private command(connection: IPlayerConnection, input: string): void {
    const player = this.byConnection.get(connection);

    // A command from a connection that never joined has no player to attribute
    // it to and no session to run it against. Logged and dropped, exactly like
    // the second join above: this client is still on the login screen, where a
    // game:output has nowhere to be printed.
    if (player === undefined) {
      this.logger.warn('Ignoring a command from a connection that never joined', {
        connection: connection.id,
      });
      return;
    }

    // Handed over as typed, whitespace and all. The parser already reads a blank
    // line as a player pressing Enter and answers nothing; a second rule about
    // it here is the one that goes stale when that one changes.
    this.onCommand(player.id, input);
  }

  private leave(connection: IPlayerConnection): void {
    const player = this.byConnection.get(connection);

    // Either this connection never joined, or its player was taken over by a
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
      // Nobody left out: the line above took the leaver out of the occupant
      // list, so the fan-out already reaches exactly the people staying. No
      // `destination` — absent exactly when a player disconnects rather than
      // walking out (§6.3).
      this.sendToRoom(room.id, {
        type: 'room:playerLeft',
        data: { player: player.toPublic() },
      });
    }

    this.byConnection.delete(connection);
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

  private reject(connection: IPlayerConnection, rejection: JoinRejection): void {
    // Answered, never dropped: the client is on the login screen with no log to
    // print into, so a join that fails in silence cannot be told from one that
    // hung (§13.3). The connection stays open, so the player can try another
    // name without reconnecting.
    connection.send({ type: 'game:rejected', data: rejection });
    this.logger.debug('Join rejected', { connection: connection.id, reason: rejection.reason });
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
