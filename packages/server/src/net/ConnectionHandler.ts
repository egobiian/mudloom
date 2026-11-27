import type { IGroupPublic, IPlayerPublic, IRoomState, JoinRejection } from '@mudloom/shared';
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

// Counted in UTF-16 code units for the same reason. A bound on what the parser
// and every command the world authored are ever handed, so that no line of text
// reaching them is longer than this whatever carried it. Generous enough that no
// command a player really types comes near it: what does is a paste gone wrong
// or a client that is not one.
const MAX_COMMAND_LENGTH = 2048;

// The Unicode controls that force a direction on the text around them: the
// embeddings and overrides, U+202A to U+202E, and the isolates, U+2066 to
// U+2069. They are invisible, and one typed into a line of chat makes the line
// read as something its author never wrote — a sentence reversed, or another
// player's name in front of words that are not theirs — in a browser as much
// as on a terminal. Taken out of every line before it is parsed, so no command
// the world authored is ever handed one, whatever transport carried it.
//
// Only these nine. Text that runs right to left needs none of them: the letters
// carry their own direction, and the marks that nudge it (U+200E, U+200F,
// U+061C) are left alone, since they reorder nothing they are not next to.
const DIRECTION_CONTROLS = /[\u202a-\u202e\u2066-\u2069]/g;

// What a username may be made of: the ASCII letters and digits, nothing else.
// A list of what is allowed rather than of what is not, because the dangerous
// characters are the ones nobody thinks to list — a zero-width space, a
// right-to-left override, a Cyrillic letter drawn exactly like a Latin one —
// and each of them lets one name pass for another on everybody's screen. No
// spaces either, so a name is always one word wherever a command reads one.
const USERNAME_CHARACTERS = /^[A-Za-z0-9]+$/;

// How many command lines one session may send in how many pulses. Server-owned,
// so it stays out of @mudloom/shared: a client is told it is going too fast, not
// what the numbers are. Declared here, where it is enforced, rather than beside
// GameEngineConfig, which carries it: the engine already imports this module,
// and a type declared on the other side would be the first thing in net/ to
// reach back into engine/.
export interface CommandLimit {
  readonly commands: number;
  readonly perPulses: number;
}

// Server-owned, so it stays out of @mudloom/shared.
export interface ConnectionHandlerOptions {
  world: WorldManager;
  logger: ILogger;
  // Only for the greeting. The engine holds the name; the handler prints it.
  worldName: string;
  // The record behind a name, which is the session's own business: this class
  // is what decides whether somebody may come in, and with persistence that
  // question is answered by a row rather than by an index in memory. The store
  // and not the engine that holds it — four of the eight methods are called
  // from here: findByUsername, create, touch, and setRoom for a stored room the
  // world has lost. The other four belong to the moments the engine owns — a
  // load, a value being written and a player forgotten on leaving — as a move
  // is when it calls setRoom too.
  players: IPlayerStore;
  // Where a write goes when there is no promise for the caller to await. The
  // teardown below is one of those: whether a transport's disconnected() or the
  // pulse expiring a hold brought it here, nobody reads anything back, so the
  // last_seen_at it produces is handed over rather than waited on. The join has
  // the opposite shape and awaits its writes directly.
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
  // The world's own onPlayerLeave, withheld and shaped like the one above. Named
  // apart from runLeaveHook, which is the room's.
  runPlayerLeaveHook: (playerId: string) => void;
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
  // The group this player is in as a client sees it, or null for none, which
  // is what follows every welcome. A callback for the reason the ones above
  // are: the groups are a field on the engine, and so are the names that turn
  // a group's ids into something a client can show.
  groupOf: (playerId: string) => IGroupPublic | null;
  // Takes a player whose session has ended out of their group, and tells the
  // members still in it. The engine's for the same reason; this class decides
  // only when a session is over, which is the moment it is called.
  removeFromGroup: (playerId: string) => void;
  // How many pulses a session outlives the connection it lost, already validated
  // by the engine that owns the option. Zero is no hold at all: a dropped
  // connection ends its session on the spot.
  reconnectGracePulses: number;
  // The pulse this run is on, as a closure because the count lives on the engine
  // and moves. Counted in pulses rather than milliseconds so a hold needs no
  // timer of its own, and a server that stalls does not expire a player for time
  // the world itself never lived through.
  currentPulse: () => number;
  // The most command lines a session may send in a window of pulses, already
  // validated and copied by the engine that owns the option. Required, with the
  // undefined in the type rather than in a question mark, so that the engine has
  // to say "no limit" rather than forget to pass one: undefined is no limit at
  // all, and every line goes through.
  commandLimit: CommandLimit | undefined;
  // The most players the game holds at once, already validated by the engine
  // that owns the option. Required and possibly undefined for the reason the
  // command limit is: undefined is no limit, said rather than forgotten.
  maxPlayers: number | undefined;
  // Whether loadWorld() has finished. The transports may be listening before it
  // has — start() before loadWorld() is a supported order — and a join seated
  // into a half-loaded world could have its player values cleared by the load
  // still running, or meet a room whose characters are not in it yet.
  worldReady: () => boolean;
  // The engine letting go of a player whose session has ended, when it was
  // built to forget players on leave; undefined keeps them, which is the
  // default. A callback for the reason the inventory ones are: what is let go
  // lives on the engine. The promise settles once the stored row is gone and
  // never rejects.
  forgetPlayer: ((player: Player) => Promise<void>) | undefined;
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
  private readonly runPlayerLeaveHook: (playerId: string) => void;
  private readonly attachInventory: (player: Player) => void;
  private readonly detachInventory: (player: Player) => void;
  private readonly flushPlayerValues: (playerId: string) => void;
  private readonly groupOf: (playerId: string) => IGroupPublic | null;
  private readonly removeFromGroup: (playerId: string) => void;
  private readonly reconnectGracePulses: number;
  private readonly currentPulse: () => number;
  private readonly commandLimit: CommandLimit | undefined;
  private readonly maxPlayers: number | undefined;
  private readonly worldReady: () => boolean;
  private readonly forgetPlayer: ((player: Player) => Promise<void>) | undefined;
  // Three views of the players in the world, each answering a question the
  // others cannot. The connection is the teardown key, player.id is what the
  // engine sends to, and the folded name is what answers `name-taken` and what
  // finds the session a returning player takes over. A session with a live
  // connection is in all three; a held one has lost its connection and is in the
  // last two, which is what keeps it in the world while nothing on the wire can
  // speak for it. All three are emptied together: a name index that does not
  // clear leaves the world uninhabitable by accumulated ghosts.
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
  // The names whose player has just been forgotten, with the delete still in
  // the write queue. A join under one of them waits for it, so it creates a new
  // player instead of finding the row that is about to go. Folded, like every
  // name index here.
  private readonly forgetting = new Map<string, Promise<void>>();
  // The sessions waiting for their player to come back, by player id, with the
  // pulse at which the wait is over. A number rather than a countdown, so that a
  // pulse costs one comparison per entry and writes nothing. A player is in here
  // or in byConnection and never in both: the hold starts by leaving that index
  // and a takeover ends it by coming back to it.
  private readonly held = new Map<string, number>();
  // The players whose next disconnect is a real departure rather than a network
  // failing: they quit, or their welcome could not be delivered. A mark has to
  // survive from the moment it is made until a transport reports the close,
  // which may be a later turn. Weak, so that a mark cannot outlive the Player it
  // is on and nothing has to remember to remove it when a session ends.
  private readonly ending = new WeakSet<Player>();
  // The sessions whose onPlayerJoin has run, which are the only ones owed an
  // onPlayerLeave: a world never cleans up after a player it did not set up. On
  // the Player, which a takeover keeps and a new session does not share, and weak
  // for the reason `ending` is.
  private readonly joinHookRan = new WeakSet<Player>();
  // Each session's place in the command limit: the pulse its current window
  // opened on, how many lines it has sent in that window, and whether it has
  // already been told it went over. On the Player and not the connection, so a
  // takeover — which keeps the Player and brings a new connection — cannot be
  // used to start counting again from zero: reconnecting is not a way round the
  // limit. Weak for the reason `ending` is: the state lasts exactly as long as
  // the session, and nothing has to remember to delete it when one ends. Per
  // player because the allowance is one session's, so a client flooding the
  // server spends its own and nobody else's.
  private readonly commandWindows = new WeakMap<
    Player,
    { windowStart: number; count: number; warned: boolean }
  >();
  // Set once and never unset, because a handler lasts one run: the next start()
  // builds another. From here on no disconnect is held, since there would be no
  // pulse left to expire it and no write queue left to record it.
  private shuttingDown = false;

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
    this.runPlayerLeaveHook = options.runPlayerLeaveHook;
    this.attachInventory = options.attachInventory;
    this.detachInventory = options.detachInventory;
    this.flushPlayerValues = options.flushPlayerValues;
    this.groupOf = options.groupOf;
    this.removeFromGroup = options.removeFromGroup;
    this.reconnectGracePulses = options.reconnectGracePulses;
    this.currentPulse = options.currentPulse;
    this.commandLimit = options.commandLimit;
    this.maxPlayers = options.maxPlayers;
    this.worldReady = options.worldReady;
    this.forgetPlayer = options.forgetPlayer;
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
        void this.join(connection, message.username).catch((error: unknown) => {
          this.logger.error('Join failed', {
            connection: connection.id,
            error: messageOf(error),
          });
          // Ended rather than left waiting: this connection is owed an answer
          // that is no longer coming. A session already seated behind it goes
          // through endSession, so that it is torn down rather than held. Its
          // welcome may never have arrived: held, it could later resume without
          // onPlayerJoin ever having run, or expire and run onLeave for a join
          // that never completed.
          //
          // One or the other and never both. endSession closes this connection
          // if it is still live, and a connection that has already reported its
          // death must not be closed again: whatever carried it may be carrying
          // another session by now.
          const seated = this.sessionBehind(connection);
          try {
            if (seated === undefined) {
              connection.close();
            } else {
              this.endSession(seated);
            }
          } catch (closeError) {
            // Contained because this runs inside a promise's .catch, where a
            // throw is an unhandled rejection that ends the process for everyone.
            //
            // A connection whose close threw cannot be relied on to report
            // disconnected(), so a session still seated is ended here, or it
            // would hold its name forever. The identity check is for a transport
            // that reported the death and then threw: that session is already
            // gone and must not be torn down twice. finishHeld because it is the
            // contained route into finishSession; clearing a hold that does not
            // exist costs nothing.
            this.logger.error('A connection could not be closed after a failed join', {
              connection: connection.id,
              error: messageOf(closeError),
            });
            if (seated !== undefined && this.byPlayerId.get(seated.id) === seated) {
              this.finishHeld(seated.id);
            }
          }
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

  // The other door: it lives on the path that cannot be designed away, a
  // connection dying. What that death means for the session is decided in
  // leave(), which either holds it for a reconnection or ends it. A quit command
  // and the client's Exit button close the connection and arrive here too,
  // marked so that they are never held. Whatever the route, the ending itself is
  // the one finishSession, because teardown in two places runs onLeave twice and
  // broadcasts the departure twice (§8.1). Contained for the same reason
  // received() is.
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

  // What /healthz counts, held sessions included: each is still in a room and
  // still holds its name.
  getPlayerCount(): number {
    return this.byPlayerId.size;
  }

  // What the session `who` reads and what the engine's getPlayers answers with.
  // Public projections and not the Player objects: a command reaching a
  // connection through the list it was handed would be a way around every rule
  // about who may write to whom, and the whole of what either caller needs is
  // already in IPlayerPublic.
  //
  // Held players are listed. They are still standing in a room and the world
  // still acts on them, so a list leaving them out would disagree with the
  // room's own occupants for as long as the hold lasts.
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

      // An id with no session behind it is skipped, the same case occupantsOf()
      // leaves out of a room's state. A held player does have one and is handed
      // to deliver() like anybody else, which is what declines to send: the
      // rule about dead connections lives there, once, for every caller.
      const player = this.byPlayerId.get(playerId);
      if (player !== undefined) {
        this.deliver(player, message);
      }
    }
  }

  // The one place the server hands a message to a connection, which makes it
  // the one place to hold two rules about doing so.
  //
  // It sends only to a connection the index still names as this player's. A
  // held player's connection has reported its death, and that report does not
  // mean nothing is left under it: a transport can lose a session while the
  // wire beneath stays open and goes on to carry a different one, so a message
  // written there would reach whoever is on it now. The engine decides this
  // rather than trusting each transport to. The index and not the hold is what
  // is asked, because a hold is removed before its teardown runs, and an onLeave
  // writing to the player at expiry has to be refused as well. A session being
  // torn down from a live disconnect keeps its entry until finishSession
  // deletes it, so its onLeave writes exactly as it always has.
  //
  // It also contains the send. A transport promises that send() never throws
  // (obligation 4 in transport.ts), and this is what the server does about the
  // transport that breaks the promise. Uncontained, one throwing connection
  // would cut a room's broadcast off at whoever came before it in the list, skip
  // the close() a quit issues after its last message, and — from a move the
  // pulse carries out — reach the timer with nothing above it to catch, ending
  // the process for every player on every other transport. The containment costs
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
    if (this.byConnection.get(player.connection) !== player) {
      return;
    }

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

  // Ends every hold whose time has come. The pulse calls this, so nothing above
  // it would catch a throw; finishHeld contains each player's teardown, and one
  // that fails costs nobody else theirs.
  //
  // Over a snapshot, because a leave hook runs inside each teardown and can end
  // another held session, or a reconnection can land from inside one. So each
  // entry is read again before it is acted on: gone means somebody else already
  // dealt with it, and a different expiry means it is a newer hold than the one
  // this walk set out to end.
  expireHeld(pulse: number): void {
    for (const [playerId, expiresAtPulse] of [...this.held]) {
      if (expiresAtPulse <= pulse && this.held.get(playerId) === expiresAtPulse) {
        this.finishHeld(playerId);
      }
    }
  }

  // Ends this player's session on purpose, by whichever route the state of their
  // connection leaves open. The mark comes first, so that the disconnect a close
  // produces, now or on a later turn, is a departure and never a hold.
  //
  // A held player's connection has already reported its death, so no close of
  // it would produce a disconnected() to act on, and closing it could cut a wire
  // that now carries somebody else. Their session is finished here instead.
  //
  // The check before the close covers the remaining case: a leave hook calling
  // quit while its own hold is being expired. The hold is gone by then, the
  // teardown is already running, and the connection is just as dead, so there
  // is nothing left to do. A live connection is still indexed, including one
  // whose teardown is running on a disconnect, and is closed as it always was.
  endSession(player: Player): void {
    this.ending.add(player);

    if (this.held.has(player.id) && this.byPlayerId.get(player.id) === player) {
      this.finishHeld(player.id);
      return;
    }

    if (this.byConnection.get(player.connection) === player) {
      player.connection.close();
    }
  }

  // The first thing a stopping engine does to its sessions, ahead of closing the
  // transports. Held sessions have no connection for a transport to close, so
  // nothing else would run their leave hooks or write their last_seen_at and
  // values while the queue can still take them. The flag goes first, so a leave
  // hook that drops somebody during this walk cannot start a new hold behind it.
  beginShutdown(): void {
    this.shuttingDown = true;

    for (const playerId of [...this.held.keys()]) {
      if (this.held.has(playerId)) {
        this.finishHeld(playerId);
      }
    }
  }

  // Called when the engine stops, so it can be started again against the same
  // world: the rooms outlive the transport, and a room still holding yesterday's
  // occupants would greet the next session with a crowd of ghosts.
  //
  // No leave hook, unlike the teardown below. beginShutdown() has already
  // finished every held session and closing the transport ends every connection,
  // so a player who was in the world has already left through one of those two
  // paths with their room told and their hooks run; whatever this still finds is
  // the residue of a server stopping, and a server stopping is not somebody
  // walking out of a room (§8.1).
  clear(): void {
    for (const player of this.byPlayerId.values()) {
      this.roomOf(player)?.removePlayer(player.id);
      // A player this engine forgets is forgotten here too: whoever a
      // transport failed to report is leaving with the run, and keeping them
      // would leave behind exactly what the option exists not to.
      if (this.forgetPlayer !== undefined) {
        void this.forgetPlayer(player);
        continue;
      }
      // The one piece of a session that outlives the run it belongs to: what
      // this player carries mirrors rows that still name them, so it survives
      // the stop the way the rooms' floors do — in the engine's keeping,
      // waiting for the next session that claims it.
      this.detachInventory(player);
      // Anyone still here is someone a transport failed to report, so this is
      // the last chance to record when they were seen. Queued because stop()
      // drains the queue after this call and before the stores close.
      this.writes.enqueue('players.touch', { player: player.id }, async () => {
        await this.players.touch(player.id);
      });
    }

    this.byConnection.clear();
    this.byPlayerId.clear();
    this.byFoldedName.clear();
    // Emptied with the indexes it refers to, so no entry can name a player the
    // handler no longer has.
    this.held.clear();
    // With them, so a name a join was still waiting on the store for is not
    // left claimed by an attempt that has nothing left to finish against — nor
    // a connection left marked, nor a death left recorded, by one.
    this.joining.clear();
    this.joiningConnections.clear();
    this.diedJoining.clear();
    this.forgetting.clear();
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
  private async join(connection: IPlayerConnection, raw: string): Promise<void> {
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

    // Before the name is even read: until the world has loaded there is no
    // answer about a name worth giving, and the same join a moment later is
    // the one that will be judged. Refused rather than queued, so a load that
    // never finishes leaves no join waiting on it forever.
    if (!this.worldReady()) {
      this.reject(connection, { reason: 'not-ready' });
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
      // One way back into a session: a hold, which has no connection left to
      // collide with. That grants nothing new: identity is the username alone,
      // and typing a name already claims that player whenever they are offline,
      // which is what a held player is about to be.
      if (this.held.has(holder.id)) {
        this.takeOver(holder, connection);
        return;
      }

      // name-taken for a session that is still connected, whoever is asking.
      // The engine cannot tell the same person reconnecting from anybody else
      // who typed the name, and nothing a client sends can prove it, so a live
      // session is never displaced: it ends when its own connection does. One
      // session per player besides: the second would be the same character in
      // two places, each walking out from under the other.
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

    // After every answer about the name, so a name in use is told so even in a
    // full game, and after the hold above, since coming back to a session takes
    // no new place: a held player is already counted here. The joins still
    // waiting on the store are counted with the players already seated, or as
    // many of them as arrived in one turn would all read the same count and
    // all be let in. One of those that fails gives its place back in the
    // finally below, having refused nobody but the joins that arrived while it
    // was pending.
    if (
      this.maxPlayers !== undefined &&
      this.byPlayerId.size + this.joining.size >= this.maxPlayers
    ) {
      this.reject(connection, { reason: 'full' });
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

    // A player forgotten a moment ago under this name may still have their row
    // in the store, with the delete waiting its turn in the queue. Found now, it
    // would bring back a character whose items and values are already gone, so
    // the join waits for the delete and then finds nobody.
    const forgotten = this.forgetting.get(folded);
    if (forgotten !== undefined) {
      await forgotten;
    }

    const found = await this.players.findByUsername(username);

    // Before the first write: the stores may already belong to the next run, and
    // a row created there by this attempt could refuse that run's own join for
    // the same name at the unique index.
    if (this.shuttingDown) {
      this.logger.info('Abandoned a join: the engine stopped while the store answered', {
        connection: connection.id,
        player: username,
      });
      return;
    }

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

    // Once the engine is stopping, clear() may already have emptied the records
    // the check above reads, and the rooms outlive this handler, so a player
    // seated now would stand in the next run's occupant list with nothing able
    // to remove them. The flag and not the records, because it is set once and
    // survives clear(), and this handler is never reused for another run.
    if (this.shuttingDown) {
      this.logger.info('Abandoned a join: the engine stopped while the store answered', {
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

    // Behind the stats, through deliver() for the same reason, and sent even
    // when the answer is null, which is what it normally is here: a session that
    // ended took its player out of their group, and a group never outlives a
    // stop. The message replaces what the client holds, so a client that stayed
    // open across a departure is told it is in no group rather than left
    // showing the last session's. Ahead of the hooks for the reason the stats
    // are, so a group the world forms from onPlayerJoin lands after this.
    this.deliver(player, { type: 'group:update', data: this.groupOf(player.id) });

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

    // A transport may report a death synchronously inside the welcome's send.
    // With no grace that teardown has already run, so onPlayerJoin would
    // initialize somebody who is gone, with no onPlayerLeave ever to follow it.
    if (this.byPlayerId.get(player.id) !== player) {
      return;
    }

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
    //
    // Marked first, so a hook that throws or ends its own session from inside
    // still counts as having run: it may have set up state before it stopped.
    this.joinHookRan.add(player);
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

    if (!USERNAME_CHARACTERS.test(username)) {
      this.reject(connection, {
        reason: 'invalid-name',
        detail: 'A username can only use the letters A to Z and the digits 0 to 9, with no spaces.',
      });
      return undefined;
    }

    return username;
  }

  // A player reclaiming a session that was being held after its connection
  // dropped. For the room nothing happened, so it is told nothing: no
  // room:playerLeft, no room:playerJoined and no onLeave either — a player who
  // never left is not one the room says goodbye to.
  private takeOver(player: Player, connection: IPlayerConnection): void {
    // Before anything can fail or re-enter: the hold is over because the player
    // is back.
    this.held.delete(player.id);

    // The old connection is left alone. It already reported its death, which is
    // what started the hold, and it left the connection index then, so there is
    // nothing to close and no teardown it could still trigger. The reconnection
    // may even have arrived over the very wire it used, and closing it could
    // cut the session this call is rescuing.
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

    // Here the answer may well be a group: a held player is still a member,
    // since they never left. No hook runs on a takeover to say so again and the
    // client that arrived holds nothing, so only this puts the group back on
    // its screen. Sent whatever the answer, for the rule the join's follows.
    this.deliver(player, { type: 'group:update', data: this.groupOf(player.id) });

    this.logger.info('Player resumed a session', { player: player.username, room: room.id });
  }

  // Everything a command has to survive before there is a line to parse, which
  // is three questions: whose command is it, is that session within its limit,
  // and is the line short enough to hand on? All three asked here rather than in
  // a transport, so they hold for every one.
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

    // Counted before the length is looked at, so every line a session sends
    // spends its allowance — a blank one and an over-long one included. The
    // limit protects the loop every player shares, not the parser: a flood of
    // lines the parser would refuse costs the server a turn each all the same,
    // and answering each with its own refusal is exactly the work a flood must
    // not be able to buy.
    if (!this.admitCommand(player)) {
      return;
    }

    // Refused and not truncated: a command cut short is a different command,
    // and running it would act on something the player never typed. Answered,
    // because this player is in the world with somewhere to print it, and the
    // line names the limit so they know what to change. Logged at debug like a
    // rejected join, the other refusal a player can fix — the length and never
    // the content, which is theirs and could be anything.
    if (input.length > MAX_COMMAND_LENGTH) {
      this.deliver(player, {
        type: 'game:output',
        data: {
          type: 'error',
          content: `That command is too long. A command is at most ${MAX_COMMAND_LENGTH} characters.`,
        },
      });
      this.logger.debug('Command refused: too long', {
        player: player.username,
        length: input.length,
      });
      return;
    }

    // Handed over as typed, whitespace and all, less the direction controls.
    // Those are taken out rather than refused: they are invisible, so the line
    // without them is the line the player saw themselves type, and nothing they
    // meant is cut. After the length check, which measures what arrived. The
    // parser already reads a blank line as a player pressing Enter and answers
    // nothing; a second rule about it here is the one that goes stale when that
    // one changes.
    this.onCommand(player.id, input.replace(DIRECTION_CONTROLS, ''));
  }

  // Whether this line falls inside the session's allowance, counting it if it
  // does. A fixed window counted in pulses: one opens on the first line after the
  // last has run out, lasts perPulses pulses, and lets the first `commands` lines
  // in it through. Pulses and not a clock of its own, because the pulse is the
  // unit every other rhythm here is counted in, and a second clock would be one
  // more thing a test had to wait on in real seconds. A server that stalls does
  // not refill anybody's allowance for time the world never lived through.
  //
  // The line that goes over is answered, once, and every further one in the same
  // window is dropped in silence: the player has to be told why their commands
  // stopped working, but one error per dropped line would hand a flooding client
  // a message back for every message it sends, which is the amplification the
  // limit exists to refuse. Logged once per window that went over for the same
  // reason, at warn because a client that floods is something an operator wants
  // to know about — the limit and the player, never the lines, which are theirs.
  private admitCommand(player: Player): boolean {
    const limit = this.commandLimit;
    if (limit === undefined) {
      return true;
    }

    const pulse = this.currentPulse();
    let current = this.commandWindows.get(player);
    if (current === undefined || pulse - current.windowStart >= limit.perPulses) {
      current = { windowStart: pulse, count: 0, warned: false };
      this.commandWindows.set(player, current);
    }

    // Counted only while it is under the limit, so a window that goes over holds
    // a count that stops there rather than one growing with every dropped line.
    if (current.count < limit.commands) {
      current.count += 1;
      return true;
    }

    if (!current.warned) {
      current.warned = true;
      this.deliver(player, {
        type: 'game:output',
        data: {
          type: 'error',
          content: 'You are sending commands too fast. What you send is ignored for a moment.',
        },
      });
      this.logger.warn('Commands refused: over the limit', {
        player: player.username,
        commands: limit.commands,
        perPulses: limit.perPulses,
      });
    }

    return false;
  }

  // Decides what a dead connection means for the session behind it.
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

    // Held, and for the world nothing has happened: no hook, no broadcast, the
    // inventory still on the Player and the store untouched, because a player
    // who comes back in time never left. Only the connection index lets go,
    // since that connection is dead and nothing may resolve through it again.
    if (this.reconnectGracePulses > 0 && !this.shuttingDown && !this.ending.has(player)) {
      const expiresAtPulse = this.currentPulse() + this.reconnectGracePulses;

      this.byConnection.delete(connection);
      this.held.set(player.id, expiresAtPulse);
      this.logger.info('Holding a session for reconnection', {
        player: player.username,
        expiresAtPulse,
      });
      return;
    }

    this.finishSession(player);
  }

  // The session seated behind a connection, live or held. The held walk is for a
  // connection that died before the failure being answered: it has already left
  // byConnection, and missing it there would leave a session held whose join
  // never completed.
  private sessionBehind(connection: IPlayerConnection): Player | undefined {
    const indexed = this.byConnection.get(connection);
    if (indexed !== undefined) {
      return indexed;
    }

    for (const playerId of this.held.keys()) {
      const player = this.byPlayerId.get(playerId);
      if (player?.connection === connection) {
        return player;
      }
    }

    return undefined;
  }

  // Ends one hold, with the entry removed first: the leave hook inside the
  // teardown can reach this same player again, through quit for one, and must
  // find them no longer held rather than finish them twice.
  //
  // Contained because the callers have nothing above them that would catch: the
  // pulse timer, and walks over several players where one failure must not stop
  // the rest.
  private finishHeld(playerId: string): void {
    this.held.delete(playerId);

    const player = this.byPlayerId.get(playerId);
    if (player === undefined) {
      return;
    }

    try {
      this.finishSession(player);
    } catch (error) {
      this.logger.error('Teardown of a held session failed', {
        player: player.username,
        error: messageOf(error),
      });
    }
  }

  // Apart from noticing a dead connection, because this is the one path that
  // ends a session, whatever triggered it.
  private finishSession(player: Player): void {
    // Read before the leave hooks run, so a hook cannot change which entry is
    // deleted below.
    const connection = player.connection;

    const room = this.roomOf(player);

    // Before any part of the departure, and the three indexes below are cleared
    // after it for the same reason: the player is still in the occupant list and
    // still reachable by id, so a hook that asks the engine where they are is
    // answered with this room rather than with nothing (§8.1).
    if (room !== undefined) {
      this.runLeaveHook(room, player.id);
    }

    // Outside that check, because a player standing in a room the world no longer
    // declares is leaving too. The mark is consumed before the call, so nothing
    // the hook reaches, quit included, can run it a second time.
    if (this.joinHookRan.delete(player)) {
      this.runPlayerLeaveHook(player.id);
    }

    // After onPlayerLeave, so that hook still finds the player in their group
    // and can read it or speak to it on the way out, and outside both checks
    // above, because a member leaves their group whether or not the join hook
    // ran and whether or not they stand in a room. The members still in it are
    // told and the leaver is not: their session is over. A hook that already
    // called leaveGroup leaves nothing to do here.
    this.removeFromGroup(player.id);

    if (room !== undefined) {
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

    // An engine that forgets players lets this one go here, after both leave
    // hooks and every index, in place of all three steps below: there is no
    // inventory to keep, no value worth saving and no row left to touch. The
    // pending delete is recorded under the name so a join for it waits.
    if (this.forgetPlayer !== undefined) {
      const folded = player.username.toLowerCase();
      const forgotten = this.forgetPlayer(player);
      this.forgetting.set(folded, forgotten);
      void forgotten.then(() => {
        if (this.forgetting.get(folded) === forgotten) {
          this.forgetting.delete(folded);
        }
      });
      this.logger.info('Player left and was forgotten', { player: player.username });
      return;
    }

    // After the leave hooks above, which still read a carried inventory, and
    // before the Player object goes out of reach with the indexes: the items
    // it holds mirror rows that still name this player, so they go back to the
    // engine's keeping rather than out with the session.
    this.detachInventory(player);

    // Whether or not they stand in a room the world still declares, and after
    // both leave hooks, so whatever either one set goes out with the rest. A
    // player who reconnected never reaches here: a takeover removed the old
    // connection from the index and cleared any hold first, because they have
    // not left.
    this.flushPlayerValues(player.id);

    // The last thing the record hears about this session, and the reason it is
    // a write rather than nothing: the name is no longer held in memory, so
    // when they come back the row is the whole of what says they were ever
    // here. Handed to the queue and not awaited, because neither a transport
    // calling disconnected() nor a pulse expiring a hold reads anything back —
    // the queue drains before the stores close, so an orderly shutdown still
    // records everybody it dropped.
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
      // An id with no session behind it is not projected. A held player has one
      // and is projected: they are still standing here, connection or not.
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
