import type { IPlayerPublic, IRoomState, JoinRejection } from '@mudloom/shared';
import { PROTOCOL_VERSION } from '@mudloom/shared';

import { Player } from '../entities/Player.js';
import type { Room } from '../entities/Room.js';
import type { ILogger } from '../logging/logger.js';
import type { IPlayerStore } from '../persistence/stores.js';
import type { WriteQueue } from '../persistence/WriteQueue.js';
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
  // The record behind a name, which is the session's own business: this class
  // is what decides whether somebody may come in, and with persistence that
  // question is answered by a row rather than by an index in memory. The store
  // and not the engine that holds it — four of the seven methods are called
  // from here: findByUsername, create, touch, and setRoom for a stored room the
  // world has lost. The other three belong to the moments the engine owns, a
  // load and a value being written, as a move is when it calls setRoom too.
  players: IPlayerStore;
  // Where a write goes when there is no promise for the caller to await. The
  // teardown below is one of those: a transport calls disconnected() and reads
  // nothing back, so the last_seen_at it produces is handed over rather than
  // waited on. The join has the opposite shape and awaits its writes directly.
  writes: WriteQueue;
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
  // The world's own onPlayerJoin, withheld for the reason the two above are: it
  // runs against the engine. No room in the signature, because the hook is about
  // the world and the player entering it rather than about where they stand.
  runJoinHook: (playerId: string) => void;
  // The inventory mirror changing hands, in both directions. A Player object
  // lives exactly as long as its session, while the item instances a player
  // holds outlive every session — so the engine keeps the inventories of
  // players who are offline, and these two calls are the moments one moves:
  // onto the Player when their session is seated, back into the engine's
  // keeping when it is torn down. Callbacks for the reason the hook runners
  // above are: the mirror's other home is a field on the engine, and a handler
  // able to reach it on its own would be a handler holding the engine.
  attachInventory: (player: Player) => void;
  detachInventory: (player: Player) => void;
  // Hands this player's unsaved values to the write queue. A departure is a real
  // event, so what they changed since the last autosave is written now rather
  // than left waiting on a timer. A callback for the reason the two above are:
  // the values are a field on the engine.
  flushPlayerValues: (playerId: string) => void;
}

// The session lifecycle: who is connected, who they are, and where they stand.
// Every rule about entering the world lives here, and none of them says anything
// about a wire — this class is handed a connection and a message that has
// already been read off one, so the same rules hold whatever carried them.
export class ConnectionHandler {
  private readonly world: WorldManager;
  private readonly logger: ILogger;
  private readonly worldName: string;
  private readonly players: IPlayerStore;
  private readonly writes: WriteQueue;
  private readonly onCommand: (playerId: string, input: string) => void;
  private readonly runEnterHook: (room: Room, playerId: string) => void;
  private readonly runLeaveHook: (room: Room, playerId: string) => void;
  private readonly runJoinHook: (playerId: string) => void;
  private readonly attachInventory: (player: Player) => void;
  private readonly detachInventory: (player: Player) => void;
  private readonly flushPlayerValues: (playerId: string) => void;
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
  // The folded names a join is currently waiting on the store for, which is the
  // window the three indexes above cannot cover: between reading a name off a
  // message and putting a Player under it, this class awaits, and a second join
  // for the same name arriving in that gap would find every index empty. Held
  // for exactly the length of those awaits, so a name is in here for less than
  // one turn of the loop and never for the length of a session.
  //
  // Names and not connections, because what is being claimed is the name; the
  // connection itself is marked in the pair below, which watch the same window
  // from the other side.
  private readonly joining = new Set<string>();
  // The connections those joins are being awaited for, and the deaths among
  // them. During the awaits, byConnection does not hold the connection yet, so
  // the one disconnected() the transport promises (obligation 1 in
  // transport.ts) would resolve to nobody — and never come again. The join,
  // resuming, would then seat a session behind a dead socket: a name answering
  // `name-taken` for nobody, a ghost in the occupant list, an inventory moved
  // onto a player nothing can reach. So a death that lands in the window is
  // recorded here instead of dropped, and the join reads the record before it
  // indexes anything. Both entries live exactly as long as the join's awaits:
  // the finally that releases the name clears them, completed or failed, so
  // neither can outlive the attempt it belongs to.
  private readonly joiningConnections = new Set<IPlayerConnection>();
  private readonly diedJoining = new Set<IPlayerConnection>();

  constructor(options: ConnectionHandlerOptions) {
    this.world = options.world;
    this.logger = options.logger;
    this.worldName = options.worldName;
    this.players = options.players;
    this.writes = options.writes;
    this.onCommand = options.onCommand;
    this.runEnterHook = options.runEnterHook;
    this.runLeaveHook = options.runLeaveHook;
    this.runJoinHook = options.runJoinHook;
    this.attachInventory = options.attachInventory;
    this.detachInventory = options.detachInventory;
    this.flushPlayerValues = options.flushPlayerValues;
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
        // The join reads the store, so it hands back a promise, and a promise
        // is what has to be caught here: an unhandled rejection is not an
        // exception a try/catch around this line would ever see — it reaches
        // the process itself and ends it, with every other player in it. One
        // handler and no try/catch, because there is nothing left for a
        // try/catch to do: an async method whose body throws before its first
        // await rejects the promise rather than throwing out of the call, so
        // both failures arrive here.
        void this.join(connection, message.username, message.resumeId).catch((error: unknown) => {
          this.logger.error('Join failed', {
            connection: connection.id,
            error: messageOf(error),
          });
          // Closed rather than left waiting: this connection is owed an answer
          // that is no longer coming. If the failure came late enough that a
          // session was already indexed, the close reaches disconnected() and
          // that session is torn down through the one path that does it.
          connection.close();
        });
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
  //
  // It also arrives exactly once per connection (obligation 1 in transport.ts),
  // which is why a death this cannot resolve through byConnection — a join
  // still waiting on the store — is recorded for that join to read rather than
  // dropped: there is no second call coming to catch what this one missed.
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
  // run inside the join, whose failures received() answers by closing the
  // connection, and that is the right answer for that moment: a player whose
  // welcome could not be delivered is one nobody can reach, and kept in the
  // room they would stand there as a ghost. Once a player is in, a throw costs
  // a message and not the session, which is what this method is for.
  //
  // The inventory that goes out behind a welcome is on this side of that line,
  // not with the welcome it follows. By the time it is sent the handshake has
  // been answered and the player is seated — indexed, placed, their name held
  // — so nothing about them is unreachable if it fails. What they lose is the
  // contents of one panel until their first take or drop, which is a message's
  // worth of damage and not a session's.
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
      // The one piece of a session that outlives the run it belongs to: what
      // this player carries mirrors rows that still name them, so it survives
      // the stop the way the rooms' floors do — in the engine's keeping,
      // waiting for the next session that claims it.
      this.detachInventory(player);
    }

    this.byConnection.clear();
    this.byPlayerId.clear();
    this.byFoldedName.clear();
    // With them, so a name a join was still waiting on the store for is not
    // left claimed by an attempt that has nothing left to finish against — nor
    // a connection left marked, nor a death left recorded, by one.
    this.joining.clear();
    this.joiningConnections.clear();
    this.diedJoining.clear();
  }

  // Asynchronous because the answer is in the store: whether this name has ever
  // been played, and if so where it left off. Nothing is said to the player
  // until every write behind that answer has been made — a client told it is in
  // and a database that does not know it are two states nothing later can
  // reconcile.
  //
  // Registration is the username and nothing else. A player claims a name the
  // first time they type it and resumes it by typing it again; there is no
  // password, and the players table has no column for one. That is the identity
  // model this version chose rather than half of a larger one left unfinished,
  // and what it means is worth saying plainly: a name belongs to whoever types
  // it first, and afterwards to whoever types it. Authentication is what adds a
  // credential, alongside the account row that would let one person own several
  // characters.
  private async join(
    connection: IPlayerConnection,
    raw: string,
    resumeId: string | undefined,
  ): Promise<void> {
    // A second join on one connection would leave the first player indexed and
    // unreachable. There is no rejection reason for it and none should be
    // invented: JoinRejection is for what a player can act on, and this is a
    // client bug. §13.3's "never a silent drop" is about a client stuck on the
    // login screen with nowhere to print an error; this one has its welcome.
    // The in-flight mark is checked beside the index because during a join's
    // awaits the index does not hold this connection yet, and a second join
    // slipping through the gap would seat two players behind one socket.
    if (this.byConnection.has(connection) || this.joiningConnections.has(connection)) {
      this.logger.warn('Ignoring a second join on one connection', { connection: connection.id });
      return;
    }

    const username = this.validateUsername(connection, raw);
    if (username === undefined) {
      return;
    }

    // Case-folded, so User1, user1 and USER1 are one name. The same fold the
    // store's unique index is built on, which is what makes the two agree about
    // who is who.
    const folded = username.toLowerCase();
    const holder = this.byFoldedName.get(folded);
    if (holder !== undefined) {
      // A resumeId is only ever an answer about the player already holding this
      // name, so it grants nothing a plain join would not.
      if (resumeId === holder.id) {
        this.takeOver(holder, connection);
        return;
      }

      // name-taken, and what it now means is that this player is already
      // playing — not that somebody else is using the name. One session per
      // player: the second one would be the same character in two places, each
      // walking out from under the other.
      this.reject(connection, { reason: 'name-taken' });
      return;
    }

    // The same answer for a name whose own join is still waiting on the store.
    // Without it, two joins for one name in the same turn would both read an
    // empty index, and either both index the same player — one of them a
    // session nothing can ever reach by name — or the second is refused by the
    // store's unique index and loses its connection to a failed write instead
    // of being told plainly that it is already playing.
    if (this.joining.has(folded)) {
      this.reject(connection, { reason: 'name-taken' });
      return;
    }

    this.joining.add(folded);
    this.joiningConnections.add(connection);
    try {
      await this.admit(connection, username, folded);
    } finally {
      // Released once the player is indexed under their own name, or once the
      // attempt has failed — in a finally rather than at the end, so a store
      // that throws does not leave a name claimed by a join that is over. The
      // connection's mark and any death recorded against it go the same way,
      // so a join that completes normally leaks neither.
      this.joining.delete(folded);
      this.joiningConnections.delete(connection);
      this.diedJoining.delete(connection);
    }
  }

  // The half of a join that touches the store, split out so the guards above
  // read as the rules they are. By the time this is called the name is claimed
  // in `joining`, so everything it awaits is awaited alone.
  private async admit(
    connection: IPlayerConnection,
    username: string,
    folded: string,
  ): Promise<void> {
    // Read before anything is written, and that order is the point: a world
    // with nowhere to begin throws here rather than after a row has been
    // created for somebody who was never let in.
    const startRoom = this.world.getStartRoom();

    const found = await this.players.findByUsername(username);
    // A name nobody has claimed becomes a player, in the start room. A name
    // somebody has is that player, wherever they left off.
    const stored = found ?? (await this.players.create({ username, roomId: startRoom.id }));

    if (found !== undefined) {
      // Only for a player who was already stored: create() stamped the row it
      // just made, and a player who came into existence a line ago has been
      // seen as recently as anyone can be.
      await this.players.touch(stored.id);
    }

    // getRoom answers undefined for a room this world does not declare, and
    // that answer has to be handled even though the ordinary path never
    // produces it: reconciliation at load has already pointed every stored room
    // at one that exists. So this is not a second decision about an edited
    // world — it is the rule load applies, applied at the one other moment a
    // stored room is read. The row is written back so it stops lying, and the
    // line is logged because a player who finds themselves at the start without
    // having walked there is owed an explanation somewhere.
    let room = this.world.getRoom(stored.roomId);
    if (room === undefined) {
      this.logger.warn('Returned a player to the start room: the world no longer has theirs', {
        player: stored.username,
        room: stored.roomId,
        start: startRoom.id,
      });
      room = startRoom;
      await this.players.setRoom(stored.id, startRoom.id);
    }

    // Read the moment the awaits are over and before anything is touched: the
    // connection may have died during any of them, and disconnected() — which
    // could not find it in byConnection and will never be called for it again —
    // left the death here instead. A join that went on would seat a session
    // behind a dead socket: the folded name answering `name-taken` for nobody,
    // a ghost standing in the occupant list, the offline inventory attached to
    // a player nothing can reach. So nothing is indexed, no room is touched and
    // no inventory moves; the name comes free through join()'s finally, and the
    // rows written above stay, because they say only that this player exists
    // and where they left off — true whether or not they got in.
    if (this.diedJoining.has(connection)) {
      this.logger.info('Abandoned a join: the connection died while the store answered', {
        connection: connection.id,
        player: stored.username,
      });
      return;
    }

    const player = new Player(stored, connection);
    player.currentRoomId = room.id;

    // Before the player is indexed or placed, so from the first moment
    // anything can reach them they are carrying what the record says they
    // carry: the two hooks at the bottom of this method read a whole player.
    this.attachInventory(player);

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
        // The stored id, so a player who played yesterday is the same player
        // today: what a client remembers of a previous session still names
        // them.
        playerId: player.id,
        protocol: PROTOCOL_VERSION,
        // A greeting and nothing more: the payload already carries the whole
        // IRoomState, so a message repeating the description prints the room
        // twice.
        message: `Welcome to ${this.worldName}, ${player.username}.`,
      },
    });

    // Immediately behind the welcome, because inventory:update is otherwise
    // only sent when a holder changes: a player who logged out carrying
    // something would sit there with an empty pack on their screen until their
    // first take or drop. This is one of the two sites that seat a session —
    // it covers both a new player and one resumed from the store — and the
    // takeover below is the other.
    //
    // Sent even when the list is empty. The message replaces what the client
    // holds rather than merging into it, so a client told nothing is a client
    // that knows it carries nothing, and one rule that always holds is worth
    // more than a special case that has to be kept in step with it.
    //
    // Through deliver() and not the connection, unlike the welcome it follows.
    // The line between the two is drawn at the handshake rather than at the end
    // of this method: above, a welcome that cannot be delivered leaves a player
    // nobody can reach, so the close is the right end for it; here, the player
    // is already seated and a transport that throws costs them a panel until
    // their first take or drop. Answering that with a closed session would end
    // a run over a message.
    this.deliver(player, {
      type: 'inventory:update',
      data: player.getItems().map((item) => item.toPublic()),
    });

    // Behind the inventory, through deliver() for the same reason. The list is
    // always empty at this point, since this Player was built a few lines up and
    // stats are never stored, and it is sent anyway: a client that stayed open
    // across a departure still holds the last session's numbers, and this message
    // is what replaces them. Ahead of the hooks below, so a list the world
    // publishes from onPlayerJoin lands after this one rather than being wiped.
    this.deliver(player, { type: 'player:stats', data: player.getStats() });

    // The newcomer left out, whose own view of this arrived above. No `origin`:
    // it is absent exactly when a player spawns into the world rather than
    // walking in from somewhere (§6.3) — which is what returning to the room
    // you logged out of is, however far from the start it happens to be.
    this.sendToRoom(
      room.id,
      { type: 'room:playerJoined', data: { player: player.toPublic() } },
      player.id,
    );

    this.logger.info('Player joined', { player: player.username, room: room.id });

    // The two hooks come last of everything above, and the welcome is the part
    // that matters: a hook speaks to the player through game:output, and a
    // client that has not been welcomed is still on the login screen with
    // nowhere to print it (§8.1). By this line the newcomer is placed and
    // indexed, so a hook that asks the engine about them is answered about a
    // player who is already wholly in the world. Behind the log line too, so a
    // hook that fails is reported after the join it belongs to.
    //
    // The world's before the room's, so that an onEnter reads whatever state
    // onPlayerJoin initialized. Here and not in takeOver(), because a player
    // reclaiming their own session never left.
    this.runJoinHook(player.id);

    // The join hook can end this session: it can reach the quit command through
    // getCommands(), and a transport may deliver disconnected() synchronously
    // inside close(). That teardown has already run onLeave and taken them out
    // of the room, so an onEnter now would greet somebody who is not there.
    if (this.byPlayerId.get(player.id) !== player) {
      return;
    }

    // The room they actually entered, which for a returning player is the one
    // they left: a room's onEnter is what that room does about somebody
    // standing in it, and firing the start room's for a player who arrived
    // somewhere else would run the wrong room's code and skip the right one's.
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

    // Behind this welcome as it is behind the join's, and for the reason given
    // there. Nothing moved on this side — the Player survived the reconnection
    // with its items still on it — but the client that arrived holds nothing
    // at all, and a session is only seated three ways, so each of them says
    // what the player is carrying rather than two of them and a gap.
    this.deliver(player, {
      type: 'inventory:update',
      data: player.getItems().map((item) => item.toPublic()),
    });

    // The one place the list is not empty on arrival. No hook runs on a takeover,
    // so the world has no moment to publish it again: the Player kept it through
    // the reconnection, and only this puts it back on the new client's screen.
    this.deliver(player, { type: 'player:stats', data: player.getStats() });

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

    if (player === undefined) {
      // A join still waiting on the store: the index does not hold this
      // connection yet, and this call is the only notice of the death the
      // transport will ever give (obligation 1 in transport.ts). Recorded so
      // the join finds it when its awaits resume and abandons the seat — a
      // silent return here is how a permanent ghost gets seated.
      if (this.joiningConnections.has(connection)) {
        this.diedJoining.add(connection);
        return;
      }

      // Otherwise this connection never joined, or its player was taken over
      // by a reconnection — which removed this entry on purpose.
      return;
    }

    this.finishSession(player);
  }

  // Apart from noticing a dead connection, because this is the one path that
  // ends a session, whatever triggered it.
  private finishSession(player: Player): void {
    // Read before the leave hook runs, so a hook cannot change which entry is
    // deleted below.
    const connection = player.connection;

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

    // After the leave hook above, which still read a carried inventory, and
    // before the Player object goes out of reach with the indexes: the items
    // it holds mirror rows that still name this player, so they go back to the
    // engine's keeping rather than out with the session.
    this.detachInventory(player);

    // Outside the room block above, so a player standing in a room the world no
    // longer declares still has their values saved, and after the leave hook
    // inside it, so whatever an onLeave set goes out with the rest. Only this
    // path reaches here: a takeover removed the old connection from the index
    // first, because a player who reconnected has not left.
    this.flushPlayerValues(player.id);

    // The last thing the record hears about this session, and the reason it is
    // a write rather than nothing: the name is no longer held in memory, so
    // when they come back the row is the whole of what says they were ever
    // here. Handed to the queue and not awaited, because a transport calls
    // disconnected() and reads nothing back — the queue drains before the
    // stores close, so an orderly shutdown still records everybody it dropped.
    this.writes.enqueue('players.touch', { player: player.id }, async () => {
      await this.players.touch(player.id);
    });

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
