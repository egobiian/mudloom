import { join } from 'node:path';

import type {
  ChatMessage,
  GameOutput,
  ICommandDef,
  IEngineAPI,
  IPlayerPublic,
  IRoomState,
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
import { WorldManager } from '../world/WorldManager.js';

const DEFAULT_PORT = 3000;

// This monorepo's client build. Both the authored layout (src/engine/) and the
// emitted one (dist/engine/) sit two levels below the package root, so one
// expression is correct either way. Anchored to the module rather than to the
// working directory, which differs between launch modes.
const DEFAULT_CLIENT_PATH = join(import.meta.dirname, '..', '..', '..', 'client', 'dist');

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
}

export class GameEngine implements IEngineAPI {
  private readonly name: string;
  private readonly port: number;
  private readonly gamePath: string;
  private readonly clientPath: string;
  private readonly logger: ILogger;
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
  // A fact about the world rather than about the transport, which is why stop()
  // leaves it alone: closing a port does not unload the rooms.
  private worldLoaded = false;

  constructor(config: GameEngineConfig) {
    this.name = config.name;
    this.port = config.port ?? DEFAULT_PORT;
    this.gamePath = config.gamePath;
    this.clientPath = config.clientPath ?? DEFAULT_CLIENT_PATH;
    this.logger = config.logger ?? consoleLogger;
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
    });

    // Held before listen() rather than after, so a bind that fails leaves both
    // pieces reachable and stop() unwinds them through the one shutdown path.
    this.transport = transport;

    await transport.listen(this.port);
  }

  // Safe and quiet on an engine that never started, so a startup that failed
  // halfway and a signal that arrived before start() both unwind through here.
  async stop(): Promise<void> {
    // The transport first: it disconnects the clients, so nothing new reaches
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

  // The registry's own frozen list, rebuilt on registration rather than per
  // call: the contract promises a command cannot register anything through the
  // API it was handed, and a fresh mutable copy would let one push onto it,
  // succeed, and be misled. The engine's help does not come through here — it
  // holds the registry, and this exists for the help a world writes.
  getCommands(): readonly ICommandDef[] {
    return this.commands.getAll();
  }
}
