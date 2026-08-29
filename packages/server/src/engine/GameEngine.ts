import { join } from 'node:path';
import { clearInterval, setInterval } from 'node:timers';

import type {
  ChatMessage,
  GameOutput,
  ICommandDef,
  IEngineAPI,
  IPlayerPublic,
  IRoomState,
  MoveOptions,
  MoveResult,
} from '@mudloom/shared';

import { CommandLoader } from '../commands/CommandLoader.js';
import { CommandParser } from '../commands/CommandParser.js';
import { CommandRegistry } from '../commands/CommandRegistry.js';
import { createHelp } from '../commands/session/help.js';
import { createQuit } from '../commands/session/quit.js';
import { createWho } from '../commands/session/who.js';
import type { ILogger } from '../logging/logger.js';
import { consoleLogger } from '../logging/logger.js';
import { ConnectionHandler } from '../net/ConnectionHandler.js';
import { Server } from '../net/Server.js';
import { resolveDirection } from '../world/directions.js';
import { WorldManager } from '../world/WorldManager.js';

const DEFAULT_PORT = 3000;

// This monorepo's client build. Both the authored layout (src/engine/) and the
// emitted one (dist/engine/) sit two levels below the package root, so one
// expression is correct either way. Anchored to the module rather than to the
// working directory, which differs between launch modes.
const DEFAULT_CLIENT_PATH = join(import.meta.dirname, '..', '..', '..', 'client', 'dist');

// How many of one player's moves may be in flight at once. The move a player
// asked for is the first; every hook that moves them again while it runs is
// another on the same stack, so this is the length of the longest chain of
// rooms a world may pass a player straight through. Ten is far past anything a
// world does on purpose — a trapdoor dropping into a trapdoor is two, and a
// world wanting a longer slide is describing a journey it should move the
// player to the end of — and far short of the thousand-odd steps two rooms
// throwing a player back and forth reach before the stack gives out.
const MAX_MOVE_DEPTH = 10;

// The heartbeat, in milliseconds. Every rhythm a world has is counted in these:
// a long period — regeneration, weather, a wandering NPC — is a rule about one
// particular game, so a world builds its own by counting pulses rather than
// asking the engine for a second clock. 250ms is four a second, which is fast
// enough that a delayed effect lands while the player is still looking at what
// caused it, and slow enough that a world doing real work on every one is not
// pressed for time.
const DEFAULT_PULSE_MS = 250;

// The ceiling a Node timer holds: the delay goes into a signed 32-bit integer of
// milliseconds, roughly 24 days. It is not a rate anyone would choose, and it is
// here for what Node does with a larger one — warn on stderr and fall back to
// 1ms, turning the slowest world ever configured into the fastest.
const MAX_PULSE_MS = 2_147_483_647;

// The engine's own options, which is why they live here and not in
// @mudloom/shared: a port, a path on the server's disk and a directory of
// static files are none of the client's business. It grows one field at a time,
// as the code that reads a field arrives.
export interface GameEngineConfig {
  name: string;
  port?: number;
  gamePath: string;
  clientPath?: string;
  // Defaulted rather than required, so the template runs unconfigured; replaced
  // by anyone who wants levels, structured fields or silence under test.
  logger?: ILogger;
  // The creator's, and it belongs with the port rather than in the world files:
  // a contemplative game and a nervous one do not beat at the same rate, and
  // nothing the world declares can be read before an engine exists to read it.
  pulseMs?: number;
}

export class GameEngine implements IEngineAPI {
  private readonly name: string;
  private readonly port: number;
  private readonly gamePath: string;
  private readonly clientPath: string;
  private readonly logger: ILogger;
  private readonly pulseMs: number;
  // Built empty and filled by loadWorld(), so an engine that has not loaded
  // holds a world with no rooms rather than no world at all.
  private readonly world = new WorldManager();
  // The whole vocabulary of this engine, the three defaults registered into it
  // below and the world's added by the loader during loadWorld(). It outlives
  // stop(): what a world can be told to do is a fact about the world, not about
  // whether a port is open, exactly as the rooms are.
  private readonly commands = new CommandRegistry();
  // Built in the constructor because it needs the logger. It reads the registry
  // above rather than a copy, so being built before a single command registers
  // costs nothing: it resolves every one the loader adds later just the same.
  private readonly parser: CommandParser;
  // What a running engine has and a stopped one does not. Absent until start()
  // and absent again after stop(), because a stopped engine has to be startable:
  // a transport left behind is the one the next start() would orphan.
  private transport: Server | undefined = undefined;
  private connections: ConnectionHandler | undefined = undefined;
  // The loop that beats the world, held for exactly as long as the transport
  // above and for the same reason: it is what a running engine has, and the one
  // left behind is the one the next start() would have no way to reach and
  // stop(). ReturnType rather than a named handle type, so the field can only
  // ever hold what this module's own setInterval returned.
  private pulseTimer: ReturnType<typeof setInterval> | undefined = undefined;
  // Which pulse the current run is on, monotonic from zero and never reset by
  // anything but a start(). It counts the run and not the object's life: stop()
  // disconnects every player and empties every room, and between it and the next
  // start() an unknown stretch of real time passes with nothing beating, so a
  // count carried across would claim a continuity the world did not have — one
  // step of a world's own rhythm spanning a night the server spent down. A
  // number and not a flag, because what a world will count against this is
  // several rhythms at once, and only a count can tell them apart.
  private pulseCount = 0;
  // A fact about the world rather than about the transport, which is why stop()
  // leaves it alone: closing a port does not unload the rooms.
  private worldLoaded = false;
  // How deep the move chain of each player who has one right now runs, and only
  // for as long as they have one: an entry appears when a move starts and is
  // gone by the time the outermost one returns, so a resting engine holds an
  // empty map. Keyed by player because a chain belongs to one — two players
  // moving must not spend each other's allowance — and held on the engine
  // rather than on Player because depth is a fact about an operation in
  // progress, not about the character, and nothing outside movePlayer reads it.
  private readonly moveDepth = new Map<string, number>();

  constructor(config: GameEngineConfig) {
    this.name = config.name;
    this.port = config.port ?? DEFAULT_PORT;
    this.gamePath = config.gamePath;
    this.clientPath = config.clientPath ?? DEFAULT_CLIENT_PATH;
    this.logger = config.logger ?? consoleLogger;
    this.pulseMs = resolvePulseMs(config.pulseMs, this.name);
    this.parser = new CommandParser(this.commands, this.logger);

    // Here and not in loadWorld(), so the engine's three are in before anything
    // reads game/. That order is the whole of the replacement rule: the loader
    // registers the world's afterwards, and a world command taking one of these
    // names replaces it rather than colliding with it (§6.4).
    this.commands.registerDefaults(
      // The registry itself: help's correctness depends on knowing the complete
      // set, and getCommands() below cannot say which half is the engine's.
      createHelp(this.commands),
      // Both closures read this.connections when they are called, never a value
      // captured now. The handler does not exist until start(), so a field read
      // in the constructor would be undefined for the life of the engine.
      createWho(() => this.connections?.listPlayers() ?? []),
      // Closing the socket and nothing else. The teardown belongs to the
      // disconnect handler this close arrives at, which is the one path a
      // player leaving cannot avoid (§8.1).
      createQuit((playerId) => {
        this.connections?.getPlayer(playerId)?.socket.disconnect(true);
      }),
    );
  }

  // The subdirectories are the engine's to name, not the creator's to
  // configure: the loaders walk game/ by fixed names, so the only path a world
  // declares is its own root. A missing rooms/ or commands/ throws from the
  // loader that went looking, naming the path it looked in.
  async loadWorld(): Promise<void> {
    const roomsPath = join(this.gamePath, 'rooms');
    await this.world.loadRooms(roomsPath);

    // Both directories read before anything is asked of what they hold, and
    // that is the order on purpose. A load failure names a path or a file the
    // creator can open; getStartRoom() is a question about the assembled world
    // and can only be asked once it is assembled. Asking it between the two
    // reads would tell a creator who has no commands/ directory at all that
    // their rooms lack a start flag — the smaller mistake reported first, and
    // the larger one still waiting after they fix it.
    //
    // A fresh loader per load rather than a field: it remembers which file
    // claimed which word only for the length of this read, so a second
    // loadWorld() starts from an empty record instead of colliding with itself.
    const commandsPath = join(this.gamePath, 'commands');
    const loader = new CommandLoader(this.commands);
    await loader.loadCommands(commandsPath);

    // Asked once and the answer thrown away, for the throw: from here every
    // player:join needs a start room, and a throw inside a socket handler has
    // nobody to answer. A world with nowhere to begin fails here instead.
    this.world.getStartRoom();

    // Set only once nothing above threw: a world that failed to load is not one
    // a player can be let into, and this is what /healthz answers with.
    this.worldLoaded = true;

    // The counts and the path are fields rather than prose, so a caller with an
    // aggregator can read them. `world` is one of them for the same reason: as a
    // prefix on the message it is unfilterable, and formatted by the default
    // logger it would be information a replacement logger could never reach.
    //
    // Both counts, because the argument for reporting one is the argument for
    // the other: a world loading the rooms it expects and half the commands is
    // a world that will misbehave once somebody types the missing verb. `from`
    // is the root now that two directories were read — the subdirectory names
    // are the engine's own, so the root is the only path carrying information.
    this.logger.info('World loaded', {
      world: this.name,
      rooms: this.world.getRoomCount(),
      commands: loader.getCommandCount(),
      from: this.gamePath,
    });
  }

  // Resolves once the port is accepting connections, which Server.listen
  // guarantees: whoever holds the resolved promise may connect immediately.
  async start(): Promise<void> {
    if (this.transport !== undefined) {
      // A programming error, not a state to absorb: a second transport would bind
      // its own port and leave the first serving nobody.
      throw new Error(
        `Engine '${this.name}' is already started on port ${this.getPort()}. ` +
          'Call stop() before starting it again.',
      );
    }

    const transport = new Server({
      clientPath: this.clientPath,
      // The engine's own logger, so a caller who silenced the engine does not
      // find the transport writing to the stream they silenced.
      logger: this.logger,
      // A closure and not a snapshot, so the probe reads its answer at the moment
      // it is asked. It is what makes start() before loadWorld() a supported
      // order that reports itself honestly: the port accepts and /healthz says
      // 503, which is the entire distinction a readiness probe exists to make.
      health: () => ({
        ready: this.worldLoaded,
        players: this.connections?.getPlayerCount() ?? 0,
        rooms: this.world.getRoomCount(),
      }),
    });

    // Wired on while nothing is listening yet: a connection arriving before the
    // handler existed would hang on the login screen.
    this.connections = new ConnectionHandler({
      io: transport.getIO(),
      world: this.world,
      logger: this.logger,
      // Only for the greeting; the world's name stays the engine's.
      worldName: this.name,
      // Closed over the two things the handler is never given: the parser that
      // turns a line into a command, and the IEngineAPI it runs against — which
      // is this engine, and none of the transport layer's business to hold.
      onCommand: (playerId, input) => {
        this.parser.execute(playerId, input, this);
      },
      // The handler fires a hook at login and at disconnect, and holds two of
      // the three arguments one takes: the player, and a logger that is this
      // one. The third is an IEngineAPI, which is this engine — so it is
      // supplied here rather than handed over, for the same reason as the
      // parser above. Both still call Room's own method, so there is one route
      // to the containment and movePlayer below takes it too (§8.1).
      runEnterHook: (room, playerId) => {
        room.runEnterHook(playerId, this, this.logger);
      },
      runLeaveHook: (room, playerId) => {
        room.runLeaveHook(playerId, this, this.logger);
      },
    });

    // Held before listen() rather than after, so a bind that fails leaves both
    // pieces reachable and stop() unwinds them through the one shutdown path.
    this.transport = transport;

    // Zeroed here rather than in stop(), so the origin of the count is the
    // moment the run began: a stopped engine still answers with the number of
    // pulses its last run reached, which is a fact worth reading, and the next
    // start() is what discards it.
    this.pulseCount = 0;

    // Started on the same synchronous stretch as the field above and cleared by
    // the same stop(), which is the whole of why there can never be two. The
    // only way past the throw at the top of this method is with no transport
    // held, and the transport is held before anything is awaited — so a second
    // start(), even one racing the first, turns back before reaching this line,
    // and a stop() arriving while listen() is still pending clears a loop that
    // is already running rather than one that is about to be.
    //
    // Synchronous body, and it stays that way when something is attached to it.
    // setInterval never awaits what it called, so an asynchronous pulse would
    // let a slow one still be running when the next fires: two of them inside
    // the world at once, reading each other's half-finished state, with the
    // count advancing past work that has not happened. Kept synchronous, a
    // pulse that overruns simply delays the next one — Node does not stack
    // interval callbacks — and the world falls behind in seconds without ever
    // falling apart. Whatever runs here will hand world-authored code to the
    // hook containment, which returns void and swallows the promise an async
    // hook hands back, so that stays true even then.
    //
    // The period drifts, and that is accepted rather than corrected. Nothing
    // reads a pulse number as a timestamp: it is the unit a world counts its own
    // rhythms in, so what has to hold is that pulses are equal to each other and
    // near the configured rate, not that the thousandth one lands on an exact
    // second. Correcting would mean firing the body twice to catch up after a
    // pause the host imposed, and two pulses in one moment is precisely the
    // thing the count exists to make visible.
    this.pulseTimer = setInterval(() => {
      this.pulseCount += 1;

      // Only the rooms that declared a hook, in the order they loaded, and both
      // halves are the world manager's doing: it collected them once at load,
      // so a world of ten thousand rooms costs this loop exactly as much as a
      // world of four with the same two hooks in it.
      //
      // Every room is visited even when one of them fails, because each call is
      // contained on the other side of runPulseHook: a room whose hook throws
      // loses its own beat and none of anybody else's. Nothing is awaited here
      // either — the containment swallows the promise an async hook hands back,
      // which is what keeps this body synchronous and one pulse from ever
      // overlapping the next.
      for (const room of this.world.getPulsingRooms()) {
        room.runPulseHook(this.pulseCount, this, this.logger);
      }
    }, this.pulseMs);

    await transport.listen(this.port);
  }

  // Safe and quiet on an engine that never started, so a startup that failed
  // halfway and a signal that arrived before start() both unwind through here.
  async stop(): Promise<void> {
    // Cleared first, and not as housekeeping. An interval is a handle the event
    // loop counts, so one left behind holds the process open with nothing to
    // serve: a server that ignores the signal asking it to leave, and a test run
    // that never returns — which is not a red test but no answer at all.
    // unref() would buy the exit at the price of the opposite fault, a process
    // free to disappear while its world is still beating, which is worse; so the
    // loop is stopped outright and the field emptied to say that it was.
    //
    // Before the await below rather than after it, because that await yields: a
    // pulse firing in the gap would be new work starting inside a shutdown,
    // against rooms the lines under it are in the middle of emptying. The two
    // ways work enters a running engine are a socket and this loop, and both are
    // shut here before anything is taken apart.
    clearInterval(this.pulseTimer);
    this.pulseTimer = undefined;

    // The transport next: it disconnects the clients, so nothing new reaches
    // the handler after the indexes below have been emptied.
    await this.transport?.close();

    // The rooms outlive the transport — they are the loaded world, not the
    // session — so the occupants come out by hand, or the next start() greets
    // its first player with a crowd of ghosts.
    this.connections?.clear();

    this.transport = undefined;
    this.connections = undefined;
    // worldLoaded is deliberately not cleared: the rooms are still loaded, and a
    // probe answering 503 while joins succeed is a probe that lies. From Phase 9
    // stop() closes the stores too, and then it becomes a fact stop() undoes.
  }

  // The port actually bound when something is listening, the configured one
  // otherwise. That first half is what makes `port: 0` usable: the OS picks, and
  // the caller has to be able to find out what it picked.
  getPort(): number {
    return this.transport?.getPort() ?? this.port;
  }

  // Which pulse this run is on, in the shape of getPort() above: a fact about a
  // running engine that a caller may ask for. Deliberately not on IEngineAPI —
  // that interface is what world-authored code holds, and this change does not
  // touch the contract; the world reads the pulse when there is something for it
  // to read it from. Zero on an engine that has not started yet, and the last
  // count reached on one that has stopped.
  getPulseCount(): number {
    return this.pulseCount;
  }

  sendTo(playerId: string, output: GameOutput): void {
    const player = this.connections?.getPlayer(playerId);

    // Not worth a throw: a player can disconnect between whatever decided to
    // write to them and this line, which is ordinary rather than wrong.
    if (player === undefined) {
      this.logger.debug('Dropped output for a player who is not connected', {
        player: playerId,
      });
      return;
    }

    player.socket.emit('game:output', output);
  }

  // A socket.io room is named by the room id, which is what ConnectionHandler
  // joins players by, so there is no room to look up here. A no-op before
  // start(), when there is nobody to reach.
  broadcastToRoom(roomId: string, output: GameOutput): void {
    this.transport?.getIO().to(roomId).emit('game:output', output);
  }

  // The three readers below answer undefined rather than throwing, and the
  // reason is the caller: a world-authored command runs an unknown time after
  // the input that asked for it, and the player who typed it may already be
  // gone. That is ordinary, so it is answered rather than raised.
  getPlayer(playerId: string): IPlayerPublic | undefined {
    return this.connections?.getPlayer(playerId)?.toPublic();
  }

  getPlayerRoomId(playerId: string): string | undefined {
    return this.connections?.getPlayer(playerId)?.currentRoomId;
  }

  getRoom(roomId: string): IRoomState | undefined {
    const room = this.world.getRoom(roomId);
    if (room === undefined) {
      return undefined;
    }

    // Projected through the connection handler, the only thing that can put
    // usernames on the occupant ids a room holds. Without one there is nobody
    // connected to name, and Room's own empty list is already that answer.
    return this.connections?.stateOf(room) ?? room.toState();
  }

  broadcastChat(roomId: string, chat: ChatMessage): void {
    this.transport?.getIO().to(roomId).emit('room:chat', chat);
  }

  // The whole move, so that a command only asks for one and reacts to what came
  // back. Everything below either touches a socket or edits a room's occupant
  // list, and both are exactly what world-authored code is kept away from —
  // nine direction commands re-deriving these steps is nine chances to get one
  // of them wrong.
  //
  // Synchronous by contract, and it can be: every piece of state it changes is
  // in memory, and the one call that is allowed to answer with a promise is
  // contained below rather than awaited.
  movePlayer(playerId: string, direction: string, options?: MoveOptions): MoveResult {
    // The one counter in this method, and it guards against a mistake rather
    // than offering a feature. A destination's onEnter runs before the move
    // returns, and moving the player again is exactly what a trapdoor or a
    // current is — so a room whose hook moves a player into a room whose hook
    // moves them back re-enters this call on the same stack, and stops only
    // when the stack runs out, having sent the client a thousand room:updates
    // on the way. Depth is what is wrong there and not re-entrance, so depth is
    // what is bounded: chained trapdoors go on working, and a bounce is refused
    // after a handful of steps instead of reporting itself as a stack overflow.
    const depth = this.moveDepth.get(playerId) ?? 0;
    if (depth >= MAX_MOVE_DEPTH) {
      // broken-world, because that is what this is: the player asked for one
      // step and the world would not let them stop, which they can neither
      // cause nor fix. The room and the direction name the last hook in the
      // chain, which is where a creator starts reading; the limit is here so
      // the number they hit is not one they have to go and find.
      const stuck = this.connections?.getPlayer(playerId);
      this.logger.error('Stopped a chain of hooks that kept moving the same player', {
        player: stuck?.username ?? playerId,
        room: stuck?.currentRoomId,
        direction,
        limit: MAX_MOVE_DEPTH,
      });
      return { status: 'broken-world' };
    }

    this.moveDepth.set(playerId, depth + 1);

    try {
      return this.performMove(playerId, direction, options);
    } finally {
      // Restored to what it was rather than decremented, in a finally around
      // the one call: every way out of the move below — five returns, and a
      // throw from anything the containment does not sit in front of — leaves
      // through here, or the second time this player walked anywhere they
      // would be refused for a chain that ended long ago.
      if (depth === 0) {
        this.moveDepth.delete(playerId);
      } else {
        this.moveDepth.set(playerId, depth);
      }
    }
  }

  // Split out from the guard above rather than wrapped inside it, so that the
  // finally covers each of the returns below by construction instead of by
  // whoever writes the sixth one remembering that it has to.
  private performMove(playerId: string, direction: string, options?: MoveOptions): MoveResult {
    const connections = this.connections;

    // A player who disconnected between typing a direction and this running,
    // and a move attempted on an engine that is not started, are one answer:
    // there is no socket to move and none to answer on. Returned rather than
    // thrown, because the first of those is ordinary operation.
    const player = connections?.getPlayer(playerId);
    if (connections === undefined || player === undefined) {
      return { status: 'no-player' };
    }

    const originId = player.currentRoomId;
    const origin = originId === undefined ? undefined : this.world.getRoom(originId);
    if (origin === undefined) {
      // Tracked as connected and standing nowhere the world declares — either
      // never placed, or placed in a room whose file has since been renamed.
      // Logged here because the contract says the engine has already logged it
      // and the caller only reports that something is broken: the creator needs
      // the room id, and the player's screen is not where it belongs.
      this.logger.error('Cannot move a player who is not in a room this world declares', {
        player: player.username,
        room: originId,
      });
      return { status: 'broken-world' };
    }

    const exit = resolveDirection(direction, origin.exits);
    if (exit === undefined) {
      // The room's actual exit names, which is the whole reason this is a union
      // and not a nullable room: it is what lets a command tell the player
      // where they can go rather than only that they cannot go there.
      return { status: 'no-exit', exits: Object.keys(origin.exits) };
    }

    const targetId = origin.exits[exit];
    const destination = targetId === undefined ? undefined : this.world.getRoom(targetId);
    if (destination === undefined) {
      // WorldManager checks at load that every exit names something, and
      // deliberately not that the something exists — its own comment says that
      // check "belongs with the code that walks an exit", and this is that
      // code. All three of the room, the direction and the target are named,
      // because the creator has to find one file out of a world.
      //
      // Not a throw: a dangling exit costs the player one failed step, never
      // the process and everyone else connected to it. (targetId is undefined
      // only to noUncheckedIndexedAccess — resolveDirection returned a key of
      // this very map — and a missing target reads the same way to a creator.)
      this.logger.error('An exit leads to a room this world does not declare', {
        room: origin.id,
        direction: exit,
        target: targetId,
      });
      return { status: 'broken-world' };
    }

    // Below every failure above and above every change below, which is both
    // halves of when a farewell is owed: the move is certain from here, so a
    // no-exit or a dangling exit never says goodbye for a player who did not
    // go, and nothing has moved yet, so the hook still finds them in the
    // origin's occupant list and in its broadcast group (§8.1).
    origin.runLeaveHook(player.id, this, this.logger);

    origin.removePlayer(player.id);
    destination.addPlayer(player.id);
    player.currentRoomId = destination.id;

    // The broadcast groups follow the occupant lists, so from this line
    // everything addressed to a room reaches the right set of people.
    const socket = player.socket;
    this.changeGroup(socket.leave(origin.id), player.username, origin.id);
    this.changeGroup(socket.join(destination.id), player.username, destination.id);

    // The two rooms are told, each about the room on the other side, so that
    // every client but the mover's can patch the occupant list it already holds
    // (§6.3). Names and not ids on both: these fields exist to be printed.
    //
    // socket.to() rather than io.to(), and on the arrival that is load-bearing:
    // the socket joined the destination's group two lines above, so the
    // non-excluding form would announce this player's arrival to this player.
    // ConnectionHandler.leave uses io.to() for the opposite reason — there the
    // socket is already out of every group, so there is nothing left to exclude.
    // The mover's own view of all this is the room:update below, which carries
    // the destination's whole state rather than a patch to it.
    //
    // Departure before arrival. They reach disjoint sets of sockets, so nothing
    // depends on the order, but it is the order the two events happened in, and
    // reversed they read in a log as a player arriving before they left.
    const mover = player.toPublic();
    socket.to(origin.id).emit('room:playerLeft', { player: mover, destination: destination.name });
    socket.to(destination.id).emit('room:playerJoined', { player: mover, origin: origin.name });

    // Through the connection handler, the only thing that can put usernames on
    // the occupant ids a room holds: Room.toState() leaves the list empty on
    // purpose. Built once and both emitted and returned, so what the command
    // sees is the state the client was sent rather than a second reading of it.
    const room = connections.stateOf(destination);
    socket.emit('room:update', room);

    if (options?.announce === true) {
      // The name and not the description: room:update above has already handed
      // the client the full state, so sending the prose too prints the room
      // twice on any client that draws it. Left out, the move is silent, which
      // is what a teleport or a trapdoor needs.
      //
      // On the same socket the state just went out on, so the client can never
      // read the name before the room it names.
      socket.emit('game:output', { type: 'narrative', content: destination.name });
    }

    // Last of everything above, the announce included, so the hook looks at a
    // player who belongs to exactly one room and speaks behind the name of the
    // room they are in (§8.1). That order is what MoveOptions.announce is on
    // the engine for: a command narrating after movePlayer returned would be
    // narrating after this line, and no command could put itself in front of it.
    destination.runEnterHook(player.id, this, this.logger);

    return { status: 'moved', room };
  }

  // socket.io types join and leave as `void | Promise<void>`: the default
  // in-memory adapter changes membership before it returns, and a clustered one
  // answers with a promise. movePlayer is synchronous by contract, so the
  // promise is contained rather than awaited — and that is safe because nothing
  // this engine does in the same call depends on group membership. The mover's
  // own room:update and narrative go straight to their socket, which needs no
  // group at all; every message that does address a group is sent later, by
  // somebody else. What must not be left to chance is a rejection with nobody
  // watching, which takes the process down with every player in it, so anything
  // thenable gets a catch that logs and stops there.
  private changeGroup(pending: void | Promise<void>, player: string, room: string): void {
    void Promise.resolve(pending).catch((error: unknown) => {
      this.logger.error('Could not move a player between room broadcast groups', {
        player,
        room,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  // The registry's own frozen list, rebuilt on registration rather than per
  // call: the contract promises a command cannot register anything through the
  // API it was handed, and a fresh mutable copy would let one push onto it,
  // succeed, and be misled. The engine's help does not come through here — it
  // holds the registry, and this exists for the help a world writes.
  getCommands(): readonly ICommandDef[] {
    return this.commands.getAll();
  }
}

// Thrown rather than repaired, and in the constructor rather than at the first
// setInterval: this number comes from the creator's own source, so a bad one is
// a mistake in a file they can open, while a quiet fallback to the default
// leaves a game beating at a rate nobody chose and the mistake alive in
// production. Failing here also fails before start() has bound anything, so
// there is nothing half-running to unwind.
//
// Zero and negative are refused because setInterval reads them as "as soon as
// possible", which is a busy loop wearing the costume of a period; NaN is
// refused for the same reason, since it is what a delay that could not be parsed
// arrives as; and anything past the ceiling is refused because Node's own answer
// to it is a warning on stderr and a 1ms delay. All three are the same failure
// to a creator — a rate that is not a rate — so they get one message, and it
// carries the value they wrote and the range that would have been accepted.
function resolvePulseMs(configured: number | undefined, name: string): number {
  const pulseMs = configured ?? DEFAULT_PULSE_MS;

  if (!Number.isFinite(pulseMs) || pulseMs <= 0 || pulseMs > MAX_PULSE_MS) {
    throw new Error(
      `Engine '${name}' was given a pulseMs of ${pulseMs}, which is not a rate it can ` +
        `beat at. Give it a number of milliseconds between 1 and ${MAX_PULSE_MS}, or leave it ` +
        `out for ${DEFAULT_PULSE_MS}.`,
    );
  }

  return pulseMs;
}
