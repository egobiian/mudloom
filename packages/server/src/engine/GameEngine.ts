import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { clearInterval, setInterval } from 'node:timers';

import type {
  ChatMessage,
  CreateGroupResult,
  CreateItemResult,
  DestroyItemResult,
  DropResult,
  GameOutput,
  ICommandDef,
  IEngineAPI,
  IGroupPublic,
  IItemDef,
  IItemPublic,
  InteractResult,
  IPlayerPublic,
  IRoomState,
  IStat,
  ItemPlace,
  JoinGroupResult,
  JsonValue,
  LeaveGroupResult,
  MoveOptions,
  MoveResult,
  PlaceCharacterResult,
  RemoveCharacterResult,
  SetLeaderResult,
  SetStatsResult,
  SetValueResult,
  TakeResult,
  TeleportResult,
} from '@mudloom/shared';
import { matchByName } from '@mudloom/shared';

import { CommandLoader } from '../commands/CommandLoader.js';
import { CommandParser } from '../commands/CommandParser.js';
import { CommandRegistry } from '../commands/CommandRegistry.js';
import { createHelp } from '../commands/session/help.js';
import { createQuit } from '../commands/session/quit.js';
import { createWho } from '../commands/session/who.js';
import { isHookRunning, isOwnAction } from '../entities/entity-hooks.js';
import { Item } from '../entities/Item.js';
import type { Player } from '../entities/Player.js';
import type { Room } from '../entities/Room.js';
import type { ILogger } from '../logging/logger.js';
import { consoleLogger } from '../logging/logger.js';
import type { CommandLimit } from '../net/ConnectionHandler.js';
import { ConnectionHandler } from '../net/ConnectionHandler.js';
import type { ITransport, ITransportHost } from '../net/transport.js';
import { toFrozenJson } from '../persistence/json-value.js';
import type { IStoredItem, IStores } from '../persistence/stores.js';
import { WriteQueue } from '../persistence/WriteQueue.js';
import { findCharacterIn } from '../world/characters.js';
import { resolveDirection } from '../world/directions.js';
import type { IGroupSnapshot } from '../world/GroupManager.js';
import { GroupManager } from '../world/GroupManager.js';
import { WorldManager } from '../world/WorldManager.js';

// How many moves in a row the world may make for a player who has not moved
// themselves. A chain costs a whole pulse a step now that a hook's move waits
// for the next one, so this is a length in time as much as in rooms: forty is
// ten seconds of being carried at the default rate, which is longer than any
// ride a world writes on purpose — one meaning to take a player forty rooms is
// describing a journey it should move them to the end of — and short enough
// that two rooms throwing a player between them stop while the creator who
// started the server is still watching the screen that showed it.
const MAX_CONSECUTIVE_WORLD_MOVES = 40;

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

// How often changed player values are saved, in milliseconds. A value can change
// on every pulse, so saving on change would put the disk on the pulse; saving on
// this interval costs one write per changed key however often it changed. Five
// seconds is what a crash can lose at worst, since a departure and an orderly
// stop both save at once and never wait for it.
const DEFAULT_VALUE_FLUSH_MS = 5_000;

// The engine's own options, which is why they live here and not in
// @mudloom/shared: the world's name, a path on the server's disk, the rate the
// world beats at and the transports it is reachable through are none of the
// client's business. It grows one field at a time, as the code that reads a
// field arrives.
export interface GameEngineConfig {
  name: string;
  gamePath: string;
  // Required, and with no default. A default would mean this file importing an
  // implementation and choosing a protocol on the caller's behalf, which is the
  // whole of what the seam in net/transport.ts exists to prevent: the engine
  // declares what it needs from a transport and is handed one, exactly as it is
  // handed its stores below.
  //
  // An empty list is legal and works. An engine nobody can reach still loads a
  // world, beats it and answers every question asked of it in process — that is
  // ordinary state, not a failure, and it is what a test that drives the engine
  // directly passes.
  transports: readonly ITransport[];
  // Required, and with no default, for the reason `transports` has none: a
  // default would be this file importing an implementation and choosing where
  // the caller's data lives. The engine declares what it needs from a store in
  // persistence/stores.ts and is handed one — already opened and already
  // migrated, so loadWorld() receives something that works — and it never learns
  // what is underneath.
  stores: IStores;
  // Defaulted rather than required, so the template runs unconfigured; replaced
  // by anyone who wants levels, structured fields or silence under test.
  logger?: ILogger;
  // The creator's, and it belongs with the engine's own options rather than in
  // the world files: a contemplative game and a nervous one do not beat at the
  // same rate, and nothing the world declares can be read before an engine
  // exists to read it.
  pulseMs?: number;
  // The creator's for the same reason: how much progress a crash may cost is a
  // trade against disk traffic, and only the person running the game can weigh
  // it.
  valueFlushMs?: number;
  // How many pulses a session is held after its connection drops, so the player
  // can come back to it with nothing having happened. The creator's for the same
  // reason again: how long a character may stand in the world with nobody behind
  // it is a judgement about one particular game. Counted in pulses because that
  // is the unit every other rhythm here is counted in. Left out, it is 0: no
  // hold, and a dropped connection ends its session at once.
  reconnectGracePulses?: number;
  // The most command lines one session may send in a window of pulses: at most
  // `commands` lines in every `perPulses`. The creator's for the same reason as
  // the rest: how fast a player may reasonably type depends on what the game
  // asks them to type. Counted in pulses like every other rhythm here. Left out,
  // there is no limit at all, and every line a session sends is handed on.
  commandLimit?: CommandLimit;
  // Whether a player exists only for as long as their session does. When true,
  // a session's end — a quit, a drop with no hold, or a hold running out —
  // deletes the player: their stored row and values go, and every item they
  // carry is destroyed. The next join under that name is a new player in the
  // start room. Meant for a game nobody's progress should outlive, such as a
  // public demo, where it also keeps the store from growing with every name
  // anybody ever typed and leaves no offline character for somebody else to
  // claim by typing its name. Left out, it is false: players are kept, and a
  // returning name resumes where it left off.
  forgetPlayersOnLeave?: boolean;
  // The most players the game holds at once. A join that would go past it is
  // refused as `full`, and succeeds once somebody has left. A player held for
  // reconnection still counts, since they are still in the world, and coming
  // back to that hold is never refused: it takes no new place. The creator's
  // because how many players a world has room for, and how many a server
  // reachable by strangers should let in, are both theirs to judge. Left out,
  // there is no limit.
  maxPlayers?: number;
}

// A move a hook asked for, waiting for the pulse that will carry it out. The
// arguments as they were given and not a destination worked out in advance: a
// pulse is a whole beat away, in which the player may disconnect or be moved
// somewhere else entirely, so what is replayed is the request, and whether it
// leads anywhere is decided when it runs.
interface ScheduledRequest {
  playerId: string;
  // Required, with the undefined in the type rather than in the question mark.
  // Under exactOptionalPropertyTypes an absent property and one holding
  // undefined are different things, and this has to carry the argument exactly
  // as the hook gave it — "no options at all" included, which is what
  // undefined forwards as. Declared optional it would say the same and cost a
  // conditional spread to build.
  options: MoveOptions | undefined;
}

interface ScheduledExitMove extends ScheduledRequest {
  kind: 'exit';
  direction: string;
}

interface ScheduledRoomMove extends ScheduledRequest {
  kind: 'room';
  roomId: string;
}

type ScheduledMove = ScheduledExitMove | ScheduledRoomMove;

export class GameEngine implements IEngineAPI {
  private readonly name: string;
  private readonly gamePath: string;
  private readonly logger: ILogger;
  private readonly pulseMs: number;
  private readonly valueFlushMs: number;
  private readonly reconnectGracePulses: number;
  // A frozen copy and never the caller's object, which stays theirs to change
  // after the constructor has checked it.
  private readonly commandLimit: CommandLimit | undefined;
  private readonly forgetPlayersOnLeave: boolean;
  private readonly maxPlayers: number | undefined;
  // The caller's objects, held for the life of the engine rather than for the
  // length of a run: they were chosen and built before this engine existed, and
  // a run is only what start() and stop() do to them. Possibly none, which is an
  // engine nothing can reach.
  private readonly transports: readonly ITransport[];
  // The caller's too, and held the same way: built and opened before this engine
  // existed, so a run is only what start() and stop() do to it.
  private readonly stores: IStores;
  // The queue for the writes that happen inside a synchronous IEngineAPI method.
  // Per run, like the session index below and for the same reason: it drains
  // into the stores this run opened, and one carried across a stop() would hold
  // writes whose turn came after they had closed.
  private writes: WriteQueue | undefined = undefined;
  // Built empty and filled by loadWorld(), so an engine that has not loaded
  // holds a world with no rooms rather than no world at all.
  private readonly world = new WorldManager();
  // The whole vocabulary of this engine, the three defaults registered into it
  // below and the world's added by the loader during loadWorld(). It outlives
  // stop(): what a world can be told to do is a fact about the world, not about
  // whether anything is listening, exactly as the rooms are.
  private readonly commands = new CommandRegistry();
  // Built in the constructor because it needs the logger. It reads the registry
  // above rather than a copy, so being built before a single command registers
  // costs nothing: it resolves every one the loader adds later just the same.
  private readonly parser: CommandParser;
  // Whether this engine is running, which is what start() refuses a second of
  // and stop() undoes: a stopped engine has to be startable, and a run left
  // marked as one is a run nothing can ever begin again. A flag and not the
  // transports themselves, which are the caller's and outlive every run — an
  // engine handed an empty list starts exactly like any other, and there would
  // be nothing held for the guard below to read.
  private started = false;
  private connections: ConnectionHandler | undefined = undefined;
  // The loop that beats the world, held for exactly as long as the flag above
  // and for the same reason: it is what a running engine has, and the one left
  // behind is the one the next start() would have no way to reach and stop().
  // ReturnType rather than a named handle type, so the field can only ever hold
  // what this module's own setInterval returned.
  private pulseTimer: ReturnType<typeof setInterval> | undefined = undefined;
  // The autosave, held and cleared exactly as the pulse above is.
  private valueFlushTimer: ReturnType<typeof setInterval> | undefined = undefined;
  // Which pulse the current run is on, monotonic from zero and never reset by
  // anything but a start(). It counts the run and not the object's life: stop()
  // disconnects every player and empties every room, and between it and the next
  // start() an unknown stretch of real time passes with nothing beating, so a
  // count carried across would claim a continuity the world did not have — one
  // step of a world's own rhythm spanning a night the server spent down. A
  // number and not a flag, because what a world will count against this is
  // several rhythms at once, and only a count can tell them apart.
  private pulseCount = 0;
  // A fact about the world rather than about the transports, which is why stop()
  // leaves it alone: closing them does not unload the rooms.
  private worldLoaded = false;
  // How many moves in a row the world has made for each player, counted from
  // the last one they made themselves. Not how deep a move nests inside
  // another, which is what the obvious counter would measure and what nothing
  // can make grow now that a hook's move waits for the next pulse: the loop
  // that survived the deferral is two rooms handing a player back and forth
  // one step per pulse, and what is wrong with it is not a stack but a player
  // who never gets a turn, which is the quantity counted here.
  //
  // The pulse of the last request is kept beside the count because a pulse that
  // asks nothing for this player means the chain is over. Without that, somebody
  // stopped at the limit in a room with no exits could take no step of their own
  // and the world could never move them again.
  //
  // Keyed by the session itself and held weakly, so a count lives exactly as
  // long as the player it belongs to: the end of a session drops the last
  // reference to their Player and takes the count with it, rather than leaving
  // an entry for something to remember to delete. Per player because a chain
  // belongs to one — two players being carried at once must not spend each
  // other's allowance.
  private readonly consecutiveWorldMoves = new WeakMap<
    Player,
    { moves: number; lastPulse: number }
  >();
  // The moves hooks have asked for and the pulse has not carried out yet, in
  // the order they were asked for, so a world that schedules two steps gets
  // them in the order it wrote them. Empty on a resting engine: an entry lives
  // here for less than one pulse, between the hook that asked and the drain
  // that runs it. Held on the engine rather than per player because it is one
  // queue with one drain — two hooks moving two players are one beat of the
  // world, not two.
  private readonly scheduledMoves: ScheduledMove[] = [];
  // The inventories of players who are not connected, keyed by the stored
  // player id. The instances live in memory from load — the store is read once,
  // in loadWorld() — but a Player object lives only as long as its session, so
  // what an offline player holds needs a home that outlives one, and this map
  // is it. Entries move rather than copy: onto the Player when their session is
  // seated, back here when it is torn down, so at any moment each instance has
  // exactly one in-memory holder. Not a WeakMap like the move counts above,
  // because the whole point is surviving the object that would key one.
  private readonly offlineInventories = new Map<string, Item[]>();
  // Every player's values, keyed by the stored player id and then by the world's
  // own key. Unlike an inventory nothing has to change hands at the edges of a
  // session: no Player object ever holds these, so one map serves somebody
  // online and somebody offline alike, and a join or a leave moves nothing. Each
  // value is frozen, which is what lets a reader be handed it without a copy.
  private readonly playerValues = new Map<string, Map<string, JsonValue>>();
  // The (player, key) pairs changed in memory since they were last handed to the
  // queue, or whose write failed. A set only marks one of these, which is what
  // keeps a world changing a value on every pulse off the disk until the next
  // flush. Nested rather than one set of joined strings, because a key is the
  // world's to choose and no separator is safe from it.
  private readonly dirtyValues = new Map<string, Set<string>>();
  // The pairs with a write already in the queue, nested for the same reason.
  // That write reads the latest value when its turn comes, so a flush finding
  // the pair here has nothing to add, and a store slower than the flush interval
  // holds at most one waiting write per key instead of a growing backlog.
  private readonly pendingValueWrites = new Map<string, Set<string>>();
  // The item instances whose values changed in memory since they were last
  // handed to the queue, or whose write failed, keyed by instance id. The marks
  // dirtyValues keeps for a player, kept per instance rather than per key because
  // the store writes an instance's values as one bag. The Item itself is held
  // and not only its id, because the write reads the bag off the instance and
  // nothing here can find an instance by id without knowing where it stands.
  private readonly dirtyItems = new Map<string, Item>();
  // The instances with a write already in the queue, by id, for the reason
  // pendingValueWrites exists: that write reads the latest bag when its turn
  // comes, so a store slower than the flush interval holds at most one waiting
  // write per instance. Mapped to the Item the write was queued for, so the
  // write can tell that a load has since replaced the instance and its mark.
  private readonly pendingItemWrites = new Map<string, Item>();
  // The instances destroyItem has removed. A write already queued for one, or
  // one that failed while the destroy happened, must not land after the delete
  // or mark the instance dirty again. Keyed by the object and held weakly, so
  // an entry lasts exactly as long as the queued writes that still hold the
  // instance and the set never grows with every item a world has ever
  // destroyed.
  private readonly destroyedItems = new WeakSet<Item>();
  // Who is grouped with whom, in memory and never stored: a group is a fact
  // about the people playing now, so nothing in the stores holds one and a
  // restart begins with none. The manager holds ids only; putting names on them
  // is groupPublicOf's, below, because the names are in the session index.
  private readonly groups = new GroupManager();

  constructor(config: GameEngineConfig) {
    this.name = config.name;
    this.gamePath = config.gamePath;
    this.transports = config.transports;
    this.stores = config.stores;
    this.logger = config.logger ?? consoleLogger;
    this.pulseMs = resolvePulseMs(config.pulseMs, this.name);
    this.valueFlushMs = resolveValueFlushMs(config.valueFlushMs, this.name);
    this.reconnectGracePulses = resolveReconnectGracePulses(
      config.reconnectGracePulses,
      this.name,
    );
    this.commandLimit = resolveCommandLimit(config.commandLimit, this.name);
    this.forgetPlayersOnLeave = resolveForgetPlayersOnLeave(config.forgetPlayersOnLeave, this.name);
    this.maxPlayers = resolveMaxPlayers(config.maxPlayers, this.name);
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
      // Said and then closed, in that order: a transport delivers what it was
      // handed before it cuts and delivers in order, so the ending reaches the
      // client ahead of the close rather than being inferred from the shape of
      // one. Here and not in the command because the two lines belong to
      // different owners — a world is free to replace 'Goodbye.' with its own
      // send-off, while the statement that a session is over is the protocol's
      // and belongs to whoever holds the connection.
      //
      // The teardown belongs to the handler's one finishSession. For a live
      // connection, endSession closes it and the close reaches that teardown
      // through disconnected(), the one route a player leaving cannot avoid
      // (§8.1), marked so that it is not mistaken for a network failure and
      // held. A player already held has no live connection to close or to report
      // one, so endSession finishes them directly.
      createQuit((playerId) => {
        const connections = this.connections;
        const player = connections?.getPlayer(playerId);
        if (connections === undefined || player === undefined) {
          return;
        }

        // Through deliver(), so that a transport throwing on the announcement
        // cannot skip the ending beneath it: a session that was told it ended
        // and then stays open is one nobody can end.
        connections.deliver(player, { type: 'game:ended' });
        connections.endSession(player);
      }),
    );
  }

  // The subdirectories are the engine's to name, not the creator's to
  // configure: the loaders walk game/ by fixed names, so the only path a world
  // declares is its own root. A missing rooms/ or commands/ throws from the
  // loader that went looking, naming the path it looked in; a missing npcs/ or
  // enemies/ is a world without characters, which is a world.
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

    // After the rooms because a character is attached to the room its own
    // definition names, and that name is only answerable once every room is in:
    // asked halfway through, a room still waiting in a file further down the
    // directory looks exactly like one the world does not have, and a placement
    // that is perfectly correct would be rejected on the strength of read
    // order.
    //
    // After the commands for the same reason the commands come before
    // getStartRoom(): the larger mistake goes first. A world with no commands/
    // directory at all cannot be played, and a creator who also mistyped one
    // room id would otherwise fix the typo only to be told the real problem
    // afterwards.
    const npcsPath = join(this.gamePath, 'npcs');
    await this.world.loadNPCs(npcsPath);

    const enemiesPath = join(this.gamePath, 'enemies');
    await this.world.loadEnemies(enemiesPath);

    // After the rooms for the reason the characters come after them: a
    // prototype that declares spawn names rooms, and the loader checks each
    // name against a world that has to be whole before the answer means
    // anything. Prototypes only — which instances exist is the stores'
    // knowledge, read further down once everything an instance stands in or
    // was made from has been loaded.
    const itemsPath = join(this.gamePath, 'items');
    await this.world.loadItems(itemsPath);

    // The root of game/ rather than a subdirectory, and optional: a world with
    // no world file has simply said nothing about itself.
    await this.world.loadWorldDef(this.gamePath);

    // Asked once and the answer kept, for the throw: from here every
    // player:join needs a start room, and a throw inside a session handler has
    // nobody to answer. A world with nowhere to begin fails here instead.
    const startRoom = this.world.getStartRoom();

    // From here down nothing builds the world; it is read, against the stores.
    // The players first and the items behind them, which is the order their
    // subjects reference each other in: an instance can be held by a player,
    // and a player cannot hold an instance — so once the player rows are
    // settled, everything the item rows say has something to stand against.
    await this.reconcilePlayers(startRoom.id);

    await this.loadItemInstances();

    await this.loadPlayerValues();

    // Set only once nothing above threw: a world that failed to load is not one
    // a player can be let into, and this is what /healthz answers with.
    this.worldLoaded = true;

    // The counts and the path are fields rather than prose, so a caller with an
    // aggregator can read them. `world` is one of them for the same reason: as a
    // prefix on the message it is unfilterable, and formatted by the default
    // logger it would be information a replacement logger could never reach.
    //
    // Every count, because the argument for reporting one is the argument for
    // the rest: a world loading the rooms it expects and half the commands is a
    // world that will misbehave once somebody types the missing verb. A zero is
    // printed rather than left out, and for characters that is the whole value
    // of the field — a renamed npcs/ directory is read as a world with no
    // characters, exactly as an empty one is, and `npcs=0` beside the rooms is
    // where a creator sees it. `from` is the root now that five directories
    // were read — the subdirectory names are the engine's own, so the root is
    // the only path carrying information. items counts prototypes, because
    // prototypes are what was loaded from disk here: what became of the
    // instances is reported by loadItemInstances itself, on the boots where
    // something did.
    this.logger.info('World loaded', {
      world: this.name,
      rooms: this.world.getRoomCount(),
      npcs: this.world.getNPCCount(),
      enemies: this.world.getEnemyCount(),
      items: this.world.getItemPrototypeCount(),
      commands: loader.getCommandCount(),
      from: this.gamePath,
    });
  }

  // Every stored player's room, against the world that was just read. Half of
  // every reference in this schema lives outside the database — a room is a file
  // in game/, and files are edited between runs — so a stored room id is checked
  // rather than trusted, and a player whose room the world no longer declares is
  // put back at the start.
  //
  // Awaited, unlike the write a move makes: load is asynchronous already, and
  // there is no synchronous method here to protect. It runs before anything is
  // started, so nobody is connected for this to be about — what it repairs is
  // the row a join will read later.
  //
  // This is not broken-world. A creator who renamed a room file has edited their
  // world, which is what a world is for; broken-world is a world that
  // contradicts itself, an exit naming a room nobody wrote. The difference is
  // the difference between a log line and a mistake, and this is the log line.
  private async reconcilePlayers(startRoomId: string): Promise<void> {
    const stored = await this.stores.players.listAll();

    let returned = 0;
    for (const player of stored) {
      if (this.world.getRoom(player.roomId) !== undefined) {
        continue;
      }

      // One at a time and awaited, so a store that fails halfway stops the load
      // rather than leaving some rows repaired and the rest silently not.
      await this.stores.players.setRoom(player.id, startRoomId);
      returned += 1;
    }

    // Only when something was actually moved. A load that finds every room
    // still standing has nothing to report, and a zero printed at every boot is
    // a line people learn to skip past — which is the line they will skip on
    // the boot where it is not zero.
    if (returned > 0) {
      this.logger.info('Returned players to the start room: their own is no longer in the world', {
        world: this.name,
        players: returned,
        start: startRoomId,
      });
    }
  }

  // Every stored item instance, against the world that was just read — the one
  // read of the item store a run makes, and the three decisions it feeds:
  // which instances the world can still hold, which prototypes therefore need
  // seeding, and where each surviving instance stands in memory. From here on
  // the rooms and the inventories are the record, written through on change
  // and never read back.
  //
  // Reconciliation deletes on the two references that live outside the
  // database: a prototype is a file in game/items/ and a floor is a file in
  // game/rooms/, and either may be gone by the next boot. A player holder is
  // deliberately not checked — the players row is inside the same database and
  // nothing deletes one, so it cannot drift the way a file does. That is also
  // what makes somebody offline a legitimate holder: their instances go into
  // offlineInventories, keyed by the stored player id, and wait there for the
  // session that claims them.
  //
  // This is reconcilePlayers' kind of ordinary operation, not broken-world: a
  // creator who removed an item file has edited their world, and the log line
  // with the count is what that edit cost.
  private async loadItemInstances(): Promise<void> {
    const stored = await this.stores.items.listAll();

    // Both together, for loadPlayerValues' reason: a mark left from before
    // describes an instance this load is about to replace. Clearing the pending
    // ones is also what tells a write still queued for one of those instances
    // that it has been overtaken, since what this load read is what storage
    // holds.
    this.dirtyItems.clear();
    this.pendingItemWrites.clear();

    // Which prototypes have any instance at all, floor or inventory. Seeding
    // reads this and not a per-room count, because that is the rule: a
    // prototype with one surviving instance anywhere seeds nothing, which is
    // what keeps a sword somebody picked up from duplicating at every boot.
    const instanced = new Set<string>();

    const lostPrototypes = new Set<string>();
    const lostRooms = new Set<string>();
    let deletedForPrototype = 0;
    let deletedForRoom = 0;

    for (const row of stored) {
      const proto = this.world.getItemPrototype(row.prototypeId);
      if (proto === undefined) {
        // One at a time and awaited, like reconcilePlayers' own repairs: a
        // store that fails halfway stops the load rather than leaving some
        // rows repaired and the rest silently not.
        await this.stores.items.delete(row.id);
        lostPrototypes.add(row.prototypeId);
        deletedForPrototype += 1;
        continue;
      }

      if (row.holder.kind === 'room') {
        const room = this.world.getRoom(row.holder.id);
        if (room === undefined) {
          await this.stores.items.delete(row.id);
          lostRooms.add(row.holder.id);
          deletedForRoom += 1;
          continue;
        }
        room.addItem(this.toLoadedItem(row, proto));
      } else {
        const item = this.toLoadedItem(row, proto);
        const inventory = this.offlineInventories.get(row.holder.id);
        if (inventory === undefined) {
          this.offlineInventories.set(row.holder.id, [item]);
        } else {
          inventory.push(item);
        }
      }

      instanced.add(row.prototypeId);
    }

    // Seeding, after the walk above so `instanced` is complete: a prototype
    // that declares spawn and has no instance anywhere receives one in each
    // room listed, which is what makes an item file added to a live world
    // appear on the next boot. Created before it is stood in the room, because
    // the store is what mints the id.
    let seeded = 0;
    for (const proto of this.world.getItemPrototypes().values()) {
      if (proto.spawn === undefined || instanced.has(proto.id)) {
        continue;
      }

      for (const roomId of proto.spawn) {
        const room = this.world.getRoom(roomId);
        // loadItems already refused any world whose spawn names a missing
        // room, so this guards that invariant rather than deciding policy: a
        // quiet skip here would be a creator's declared item silently never
        // appearing.
        if (room === undefined) {
          throw new Error(
            `Item '${proto.id}' spawns in room '${roomId}', which the loaded world ` +
              'does not hold.',
          );
        }

        const created = await this.stores.items.create({
          prototypeId: proto.id,
          holder: { kind: 'room', id: roomId },
          data: {},
        });
        room.addItem(new Item(created, proto));
        seeded += 1;
      }
    }

    // Each line only when something happened, on reconcilePlayers' reasoning:
    // a zero printed at every boot is the line people learn to skip. The lost
    // ids ride along beside the counts because they name the files the creator
    // touched — a count alone says what it cost, the ids say where.
    if (deletedForPrototype > 0) {
      this.logger.info('Deleted item instances: their prototype is no longer in the world', {
        world: this.name,
        instances: deletedForPrototype,
        prototypes: [...lostPrototypes],
      });
    }
    if (deletedForRoom > 0) {
      this.logger.info('Deleted item instances: the room holding them is no longer in the world', {
        world: this.name,
        instances: deletedForRoom,
        rooms: [...lostRooms],
      });
    }
    if (seeded > 0) {
      this.logger.info('Seeded item instances for prototypes that had none', {
        world: this.name,
        instances: seeded,
      });
    }
  }

  // A surviving row as an instance in memory, its values checked on
  // loadPlayerValues' terms: the row may have been written by an older version
  // of this code, by hand, or by a store that is not the one beside game/. One
  // value the engine refuses costs that value, and a bag that is not an object
  // at all costs the bag, never the boot — the instance is still a perfectly
  // good sword, and a world seeing a key as never set is the smaller harm.
  //
  // Each value is checked on its own rather than the bag as one, because that
  // is how they were accepted: setItemValue bounds every value at 64 KiB, so a
  // bag holding several large ones can weigh more than that in total and still
  // be exactly what the world was allowed to keep.
  private toLoadedItem(row: IStoredItem, proto: IItemDef): Item {
    const bag: unknown = row.data;
    if (typeof bag !== 'object' || bag === null || Array.isArray(bag)) {
      this.logger.error('Ignored the stored values of an item instance: they are not an object', {
        world: this.name,
        item: row.id,
        prototype: row.prototypeId,
      });
      return new Item({ ...row, data: {} }, proto);
    }

    const kept: [string, JsonValue][] = [];
    for (const [key, value] of Object.entries(bag)) {
      const frozen = toFrozenJson(value);
      if (frozen === undefined) {
        this.logger.error('Skipped a stored item value the engine refuses to hold', {
          world: this.name,
          item: row.id,
          prototype: row.prototypeId,
          key,
        });
        continue;
      }

      kept.push([key, frozen]);
    }

    // fromEntries defines each property rather than assigning it, so a key
    // named __proto__ stays an ordinary entry on its way into the instance.
    return new Item({ ...row, data: Object.fromEntries(kept) }, proto);
  }

  // The one read of the stored values a run makes; from here on memory is the
  // record, written through on change and never read back.
  //
  // Checked rather than trusted, because the row may have been written by an
  // older version of this code or by hand, and a value handed to a world has to
  // be one the contract allows. One bad value costs that value and not the boot:
  // everybody else's state is fine, and a server that refuses to start over one
  // key is a worse outcome than a world seeing that key as never set.
  private async loadPlayerValues(): Promise<void> {
    const stored = await this.stores.players.listValues();

    // Both together: a pair still marked dirty would describe a change to the
    // memory being replaced here.
    this.playerValues.clear();
    this.dirtyValues.clear();
    for (const row of stored) {
      const value = toFrozenJson(row.value);
      if (value === undefined) {
        this.logger.error('Skipped a stored player value the engine refuses to hold', {
          world: this.name,
          player: row.playerId,
          key: row.key,
        });
        continue;
      }

      this.holdPlayerValue(row.playerId, row.key, value);
    }
  }

  private holdPlayerValue(playerId: string, key: string, value: JsonValue): void {
    const values = this.playerValues.get(playerId);
    if (values === undefined) {
      this.playerValues.set(playerId, new Map([[key, value]]));
    } else {
      values.set(key, value);
    }
  }

  // Resolves once every transport is accepting connections, which each one's
  // own start() guarantees: whoever holds the resolved promise may connect on
  // any of them. An engine handed none resolves having opened nothing, and beats
  // a world nobody can reach — which is a way to run, not a failure.
  async start(): Promise<void> {
    if (this.started) {
      // A programming error, not a state to absorb: a second run would start
      // transports that are already started, and leave behind a pulse loop with
      // no field left holding it.
      throw new Error(
        `Engine '${this.name}' is already started. Call stop() before starting it again.`,
      );
    }

    // Built before the session index rather than after it, and emptied by the
    // same stop(): a session ending hands this a write, so it has to exist
    // before anything can connect and then drop.
    const writes = new WriteQueue(this.logger);
    this.writes = writes;

    // Built before anything is started, so the first client to arrive finds a
    // session waiting for it rather than hanging on the login screen.
    this.connections = new ConnectionHandler({
      world: this.world,
      logger: this.logger,
      // Only for the greeting; the world's name stays the engine's.
      worldName: this.name,
      // The store itself and not a call taken off it, unlike everything below:
      // deciding who may come in is the session's whole subject, and with
      // persistence that decision reads a row. Four of the eight methods are
      // called from there: findByUsername, create, touch, and setRoom for a
      // stored room the world has lost. The other four belong to a load, a
      // value being written and a player forgotten on leaving, which are this
      // engine's own moments, as a move is when it calls setRoom too.
      players: this.stores.players,
      // The local and not the field, which would be `WriteQueue | undefined`
      // for the length of a run in which it is never undefined. Per run, like
      // the handler holding it: one carried across a stop() would hold writes
      // whose turn came after the stores had closed.
      writes,
      // Closed over the two things the handler is never given: the parser that
      // turns a line into a command, and the IEngineAPI it runs against — which
      // is this engine, and none of the transport layer's business to hold.
      onCommand: (playerId, input) => {
        this.parser.execute(playerId, input, this);
      },
      // The handler fires a hook at login and when a session ends, and holds two
      // of the three arguments one takes: the player, and a logger that is this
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
      // Closed over this engine for the same reason, each landing on the world
      // manager's own method, which is the one route to that hook's containment.
      runJoinHook: (playerId) => {
        this.world.runJoinHook(playerId, this, this.logger);
      },
      runPlayerLeaveHook: (playerId) => {
        this.world.runPlayerLeaveHook(playerId, this, this.logger);
      },
      // The inventory mirror changing hands at the two edges of a session.
      // Closures over offlineInventories rather than the map itself, for the
      // reason the parser and the hooks are closed over above: the map is the
      // engine's, and the handler holds the one operation it needs.
      attachInventory: (player) => {
        const items = this.offlineInventories.get(player.id);
        if (items === undefined) {
          return;
        }

        // Deleted rather than copied: while a session holds this inventory,
        // the Player is its one home, and a copy left here would be a fork
        // the first take or drop makes wrong.
        this.offlineInventories.delete(player.id);
        for (const item of items) {
          player.addItem(item);
        }
      },
      detachInventory: (player) => {
        const items = player.getItems();
        // Nothing carried, nothing kept: an empty entry would say only what
        // a missing one already says.
        if (items.length === 0) {
          return;
        }

        this.offlineInventories.set(player.id, [...items]);
      },
      flushPlayerValues: (playerId) => {
        this.flushPlayerValues(playerId);
      },
      // Only when the creator asked for it: undefined is the handler's sign to
      // keep the player, which is the default.
      forgetPlayer: this.forgetPlayersOnLeave ? (player) => this.forgetPlayer(player) : undefined,
      // Closed over getGroup, the same reader the world calls, so what follows a
      // welcome is the group the world would be told about. null for undefined,
      // because on the wire null is the contract's word for "in no group".
      groupOf: (playerId) => this.getGroup(playerId) ?? null,
      removeFromGroup: (playerId) => {
        this.removeFromGroupOnDeparture(playerId);
      },
      reconnectGracePulses: this.reconnectGracePulses,
      // A closure, because a hold is measured from the pulse it starts on and
      // this count moves for as long as the run lasts.
      currentPulse: () => this.pulseCount,
      commandLimit: this.commandLimit,
      maxPlayers: this.maxPlayers,
      // The same flag /healthz reports as `ready`, so a join is refused for
      // exactly as long as the probe says the server is not ready for one.
      worldReady: () => this.worldLoaded,
    });

    // Set before anything is started, so a bind that fails leaves a started
    // engine for stop() to unwind through the one shutdown path, and set before
    // anything is awaited, so a second start() racing this one turns back at the
    // throw above rather than reaching a transport.
    this.started = true;

    // Zeroed here rather than in stop(), so the origin of the count is the
    // moment the run began: a stopped engine still answers with the number of
    // pulses its last run reached, which is a fact worth reading, and the next
    // start() is what discards it.
    this.pulseCount = 0;

    // Here rather than in stop(), because the leave hooks stop() runs may still
    // set a value, publish stats or move a character, and those belong to the
    // run that is ending. Before the timer below, so no hook of this run can see
    // any of them.
    this.world.clearCharacterRuntimeState();
    this.world.restoreCharacterPlacement();

    // An async hook from the last run can resume after stop() emptied this
    // queue, and its move must not be carried out on a player of this run.
    this.scheduledMoves.length = 0;

    // Started on the same synchronous stretch as the flag above and cleared by
    // the same stop(), which is the whole of why there can never be two. The
    // only way past the throw at the top of this method is with that flag
    // false, and it is set before anything is awaited — so a second start(),
    // even one racing the first, turns back before reaching this line, and a
    // stop() arriving while a transport is still binding clears a loop that is
    // already running rather than one that is about to be.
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

      // Before every onPulse below, the world's and the rooms' alike, and that
      // order is the deferral itself rather than a preference. An onPulse goes
      // through the same containment every other hook does, so a move it asks
      // for is deferred like every other — and drained after the hooks, it
      // would be carried out in the very pulse that asked for it, which is the
      // deferral not happening. Drained first, what this pulse's hooks schedule
      // waits for the next one, exactly as what the last pulse's did waited for
      // this.
      this.drainScheduledMoves();

      // After the drain, so a move already owed to a held player lands before
      // their onLeave reads where they are. Before every onPulse, so no hook on
      // this beat acts on a session whose time ran out on it. The handler
      // contains each teardown, because nothing above this timer would catch.
      this.connections?.expireHeld(this.pulseCount);

      // start() before loadWorld() is a supported order, so this timer can fire
      // on a world still being read. Its hooks wait for the whole of it: one
      // running now would see half a world, what it set could be wiped by the
      // value load, and after a load that failed it would never stop. The count
      // above still advances, because the beat is the engine's and not the
      // world's.
      if (!this.worldLoaded) {
        return;
      }

      // The world before its rooms, so that anything the world changes on this
      // beat is already true when a room's hook reads it. The drain has already
      // run, so a move this hook asks for lands on the next pulse. A throw is
      // contained on the other side of runPulseHook and costs the world its own
      // beat only: the rooms below still pulse.
      this.world.runPulseHook(this.pulseCount, this, this.logger);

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

    // Beside the pulse and on its own period, because saving is not a beat of
    // the world. Synchronous like the pulse: it only hands writes to the queue,
    // and with nothing changed it hands over nothing, so an idle world still
    // never touches the disk.
    this.valueFlushTimer = setInterval(() => {
      this.flushDirtyValues();
    }, this.valueFlushMs);

    // What every transport is handed at the moment it starts, and the answer to
    // the question the seam opens: a transport knows nothing of sessions, logs
    // or health, so the engine supplies all three here. Built once and given to
    // each of them, because there is one engine behind all of them — two of
    // these would be two answers to questions that have one. Both handlers read
    // this.connections when they are called rather than a value captured now —
    // a message arriving after stop() finds no session, which is the same
    // answer as one arriving before start().
    const host: ITransportHost = {
      received: (connection, message) => {
        this.connections?.received(connection, message);
      },
      disconnected: (connection) => {
        this.connections?.disconnected(connection);
      },
      // The engine's own logger, so a caller who silenced the engine does not
      // find a transport writing to the stream they silenced.
      logger: this.logger,
      // A closure and not a snapshot, so the probe reads its answer at the
      // moment it is asked. It is what makes start() before loadWorld() a
      // supported order that reports itself honestly: a transport accepts
      // connections and answers a readiness probe with 503, which is the entire
      // distinction such a probe exists to make.
      health: () => ({
        ready: this.worldLoaded,
        players: this.connections?.getPlayerCount() ?? 0,
        rooms: this.world.getRoomCount(),
      }),
    };

    // In the order they were given, and all or nothing. One that cannot bind —
    // an address already in use being the case that matters, and a likelier one
    // with two transports than with one — would otherwise leave those before it
    // listening on behalf of an engine whose caller has just been told it did
    // not start: half a server, which is the state nobody asked for.
    //
    // Unwound through stop() rather than through a teardown written here, so
    // there is one shutdown path rather than two: the transports that did start
    // are closed by the same code that closes a running engine's, and the pulse
    // loop and the session index go with them. The error is rethrown as it
    // arrived, because why a transport could not start is already in it.
    try {
      // The stores before the first transport, because the order is the same
      // argument: a transport that started would be taking players the engine
      // has nowhere to write for. Ordinarily this does nothing at all — an
      // implementation hands over stores that already work, which is what lets
      // loadWorld() read them long before start() — and after a stop() it is the
      // reopen that makes this engine startable rather than merely started.
      await this.stores.open();

      for (const transport of this.transports) {
        await transport.start(host);
      }
    } catch (error) {
      await this.stop();
      throw error;
    }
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
    // ways work enters a running engine are a connection and this loop, and both
    // are shut here before anything is taken apart.
    clearInterval(this.pulseTimer);
    this.pulseTimer = undefined;
    clearInterval(this.valueFlushTimer);
    this.valueFlushTimer = undefined;

    // Before the transports, because a held session has no connection for them
    // to close: with the pulse stopped above, this is the only thing left that
    // will end one. It also makes every disconnect the transports are about to
    // cause a real departure rather than a new hold, and it runs early enough
    // that each last_seen_at and value write reaches the queue before the drain
    // further down.
    this.connections?.beginShutdown();

    // The transports next: each closes every connection it holds, so nothing
    // new reaches the handler after the indexes below have been emptied.
    //
    // Every one of them is closed, and one that fails costs nobody else their
    // close: a transport skipped here leaves a port alive with an engine behind
    // it that has already let its world go. allSettled and not all, which
    // abandons the rest at the first rejection — and each call wrapped in an
    // async callback, so a transport that throws synchronously instead of
    // returning a rejected promise is the same case rather than one that
    // escapes map() before anything has been closed at all.
    const closings = await Promise.allSettled(
      this.transports.map(async (transport) => transport.stop()),
    );

    // Reported once they have all settled, so no failure delays another's
    // close. Named by its place in the list the caller gave and by the class
    // behind it, because this line is read precisely when an engine holds more
    // than one, and neither half alone would say which of them stayed open.
    for (const [index, closing] of closings.entries()) {
      if (closing.status === 'rejected') {
        this.logger.error('A transport could not be stopped', {
          transport: this.transports[index]?.constructor.name,
          index,
          error: messageOf(closing.reason),
        });
      }
    }

    // The rooms outlive the transports — they are the loaded world, not the
    // session — so the occupants come out by hand, or the next start() greets
    // its first player with a crowd of ghosts.
    this.connections?.clear();

    // Groups never survive a restart, and after the line above rather than
    // before it, so every session the teardown ended has already left its group
    // the ordinary way, members told and hooks run. clear() removes whoever is
    // left without any of that, so this is also what takes out the members
    // whose teardown never ran: nothing would ever remove them otherwise, and
    // the next run would find them grouped with nobody connected.
    this.groups.clear();

    // After the teardown above rather than beside the clearInterval at the top,
    // because that teardown can still add to this: ending the held sessions and
    // closing the transport each run the leave hooks of whoever they end, and a
    // hook that moves the player schedules like any other. Emptied for the
    // reason the occupant lists are — the loop that would have drained these
    // was stopped at the top of this method, so what is left is work nothing
    // will ever run, naming players who are already gone. Carried across, the
    // next start() would open by moving the last run's ghosts.
    this.scheduledMoves.length = 0;

    // Every value still unsaved, a player's or an item's, on the last turn the
    // queue will accept it. Here and not beside the timer at the top, because
    // ending the held sessions and closing the transports ran every leave hook
    // above, and any of them may have set a value.
    this.flushDirtyValues();

    // Drained here, after everything above that could still add to it and before
    // the stores close under it. Every session has ended by now, each through its
    // leave hooks, and what a hook does is the world's business — so this is
    // the last moment at which a write can arrive. A queue abandoned instead
    // would lose a change a player was already told about, and one drained after
    // the close would fail every write it was holding.
    await this.writes?.stop();
    // Emptied the moment the drain is over. A write offered to a stopped queue is
    // dropped without its run ever firing, so the pair or the instance it marked
    // would otherwise stay pending into the next run and silently block its
    // writes there. The dirty marks go too: nothing is left to write them to in
    // this run.
    this.pendingValueWrites.clear();
    this.dirtyValues.clear();
    this.pendingItemWrites.clear();
    this.dirtyItems.clear();
    this.writes = undefined;

    // Closed like a transport, and a failure treated like one: reported and
    // absorbed, because an engine that cannot let go of its stores still has to
    // finish stopping — the lines below are what make it startable again, and
    // they have to run. Safe on stores this engine never opened, which is what a
    // stop() before the first start() reaches.
    try {
      await this.stores.close();
    } catch (error) {
      this.logger.error('The stores could not be closed', { error: messageOf(error) });
    }

    this.started = false;
    this.connections = undefined;
    // worldLoaded is deliberately not cleared: the rooms are still loaded, and a
    // probe answering 503 while joins succeed is a probe that lies. Closing the
    // stores does not unload them either — the rooms are read from game/ and the
    // next start() opens the stores again, which is the whole of what makes a
    // stopped engine startable.
  }

  // Which pulse this run is on: a fact about a running engine that a caller may
  // ask for, in the way a transport is asked which port it bound. Deliberately
  // not on IEngineAPI — that interface is what world-authored code holds, and
  // the pulse is not part of the contract; the world reads it when there is
  // something for it to read it from. Zero on an engine that has not started
  // yet, and the last count reached on one that has stopped.
  getPulseCount(): number {
    return this.pulseCount;
  }

  sendTo(playerId: string, output: GameOutput): void {
    const player = this.connections?.getPlayer(playerId);

    // Not worth a throw: a session can end between whatever decided to write to
    // the player and this line, which is ordinary rather than wrong. A player
    // being held for a reconnection is found here, and deliver() is what declines
    // to write to the connection they lost.
    if (player === undefined) {
      this.logger.debug('Dropped output for a player who is not connected', {
        player: playerId,
      });
      return;
    }

    this.connections?.deliver(player, { type: 'game:output', data: output });
  }

  // Through the connection handler, which is the only thing that can turn a
  // room into the people standing in it: the room holds occupant ids and the
  // handler holds the connection behind each. Nobody left out — everybody in
  // the room hears this. A no-op before start(), when there is nobody to reach.
  broadcastToRoom(roomId: string, output: GameOutput): void {
    this.connections?.sendToRoom(roomId, { type: 'game:output', data: output });
  }

  // Not copied here: listPlayers already builds a fresh array on every call.
  getPlayers(): IPlayerPublic[] {
    return this.connections?.listPlayers() ?? [];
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
    this.connections?.sendToRoom(roomId, { type: 'room:chat', data: chat });
  }

  // The whole move, so that a command only asks for one and reacts to what came
  // back. Everything below either writes to a connection or edits a room's
  // occupant list, and both are exactly what world-authored code is kept away
  // from — nine direction commands re-deriving these steps is nine chances to
  // get one of them wrong.
  //
  // Synchronous by contract, and it can be: every piece of state it changes is
  // in memory, and the one call that is allowed to answer with a promise is
  // contained below rather than awaited.
  movePlayer(playerId: string, direction: string, options?: MoveOptions): MoveResult {
    // Where the call was made from, and it is the only thing this turns on. A
    // command is the player acting, and a player's own step happens now; a
    // hook is the world acting, and it is running inside a move already in
    // progress — the player is mid-step, and the world wants them somewhere
    // else — so its move is carried out on the next pulse instead of nested
    // inside the one that is still returning. The creator never picks between
    // the two, because there is nothing to pick: it is the same call, and
    // where it was made from is the answer.
    //
    // Only while started: on a stopped engine nothing will ever drain the queue,
    // so `scheduled` would promise a move that cannot happen, and the call falls
    // through to the no-player answer.
    if (isHookRunning() && this.connections !== undefined) {
      this.scheduledMoves.push({ kind: 'exit', playerId, direction, options });
      // The status and nothing else, because nothing has happened yet. A room
      // here would have to be the one they are standing in, which is precisely
      // the answer that went stale between being handed over and being read.
      return { status: 'scheduled' };
    }

    // Running and not deferred, so this happens now. Only a step that really
    // took the player somewhere, and that they asked for themselves, clears the
    // count the drain keeps against them: the count bounds how far the world may
    // carry somebody from where they chose to be, and only a step they chose
    // says where that is now. `look`, `who`, a direction with no exit and another
    // player's command all leave it standing, because any of them repeated while
    // two rooms throw the player about would reset the guard meant to stop it.
    //
    // Two reads of one map, this and performMove's own: the count is kept
    // against the session, and a move is asked for by id.
    const player = this.connections?.getPlayer(playerId);
    const result = this.performMove(playerId, direction, options);

    if (result.status === 'moved' && player !== undefined && isOwnAction(playerId)) {
      this.consecutiveWorldMoves.delete(player);
    }

    return result;
  }

  // The move itself, with neither the deferral above it nor the count the
  // drain keeps below: movePlayer calls it for a step the player took, and
  // drainScheduledMoves for one the world ordered a pulse ago. That split is
  // what lets the drain carry a move out without passing through the line that
  // reads a call as the player acting and clears their count.
  private performMove(playerId: string, direction: string, options?: MoveOptions): MoveResult {
    const connections = this.connections;

    // A player whose session ended between typing a direction and this running,
    // and a move attempted on an engine that is not started, are one answer:
    // there is nobody to move and nobody to answer. Returned rather than
    // thrown, because the first of those is ordinary operation.
    const player = connections?.getPlayer(playerId);
    if (connections === undefined || player === undefined) {
      return { status: 'no-player' };
    }

    const originId = player.currentRoomId;
    const origin = originId === undefined ? undefined : this.world.getRoom(originId);
    if (origin === undefined) {
      // Tracked as in the world and standing nowhere it declares — either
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

    const room = this.relocate(connections, player, origin, destination, options);

    return { status: 'moved', room };
  }

  // movePlayer's division of labour for a destination named by id: the deferral
  // and the reset are decided here, and the move itself is performTeleport's, so
  // the drain can carry one out without being read as the player acting.
  movePlayerTo(playerId: string, roomId: string, options?: MoveOptions): TeleportResult {
    if (isHookRunning() && this.connections !== undefined) {
      this.scheduledMoves.push({ kind: 'room', playerId, roomId, options });
      return { status: 'scheduled' };
    }

    // Clears the count on the terms movePlayer gives. A request for the room they
    // are already in answers `moved` and took them nowhere, so it is not a step.
    const player = this.connections?.getPlayer(playerId);
    const origin = player?.currentRoomId;
    const result = this.performTeleport(playerId, roomId, options);

    if (
      result.status === 'moved' &&
      player !== undefined &&
      roomId !== origin &&
      isOwnAction(playerId)
    ) {
      this.consecutiveWorldMoves.delete(player);
    }

    return result;
  }

  private performTeleport(playerId: string, roomId: string, options?: MoveOptions): TeleportResult {
    const connections = this.connections;

    // The same single answer performMove gives for a session that ended and for
    // an engine that is not started.
    const player = connections?.getPlayer(playerId);
    if (connections === undefined || player === undefined) {
      return { status: 'no-player' };
    }

    const originId = player.currentRoomId;
    const origin = originId === undefined ? undefined : this.world.getRoom(originId);
    if (origin === undefined) {
      this.logger.error('Cannot move a player who is not in a room this world declares', {
        player: player.username,
        room: originId,
      });
      return { status: 'broken-world' };
    }

    // Not logged, unlike the case above: this answer goes to whoever supplied
    // the id, and they are the one who can act on it. The drain logs it for a
    // scheduled move, which has nobody left to answer.
    const destination = this.world.getRoom(roomId);
    if (destination === undefined) {
      return { status: 'no-room' };
    }

    // Nothing changes, so nothing is owed: no hook, no write, no notice, and no
    // announce even if one was asked for, because the client already holds this
    // room and naming it again would read as an arrival that did not happen.
    if (destination === origin) {
      return { status: 'moved', room: connections.stateOf(origin) };
    }

    const room = this.relocate(connections, player, origin, destination, options);

    return { status: 'moved', room };
  }

  // The steps of a move that do not depend on how the destination was chosen,
  // which is why they stand apart from what performMove and performTeleport each
  // validate. The handler is a parameter because the caller has already narrowed
  // it. Answers with the state it sent, leaving the result type to the caller.
  private relocate(
    connections: ConnectionHandler,
    player: Player,
    origin: Room,
    destination: Room,
    options: MoveOptions | undefined,
  ): IRoomState {
    // Past every failure the caller answers and above every change below, which
    // is both halves of when a farewell is owed: the move is certain from here,
    // so a refused move never says goodbye for a player who did not go, and
    // nothing has moved yet, so the hook still finds them in the
    // origin's occupant list, which is where a room's messages find them
    // (§8.1).
    origin.runLeaveHook(player.id, this, this.logger);

    origin.removePlayer(player.id);
    destination.addPlayer(player.id);
    player.currentRoomId = destination.id;

    // Below the three lines that moved them and past every failure the caller
    // answers, so only a move that actually happened is written: a refused move
    // left the player where they were, and a row saying otherwise would put them
    // through a wall at the next start.
    //
    // Queued rather than awaited, because a move is synchronous by contract and
    // every command in game/ depends on that. What it costs is named in
    // WriteQueue's own comment: a failure here is logged with the two ids, and
    // until the next start memory and storage disagree about one room.
    this.writes?.enqueue(
      'players.setRoom',
      { player: player.id, room: destination.id },
      async () => {
        await this.stores.players.setRoom(player.id, destination.id);
      },
    );

    // The two rooms are told, each about the room on the other side, so that
    // every client but the mover's can patch the occupant list it already holds
    // (§6.3). Names and not ids on both: these fields exist to be printed.
    //
    // The mover is left out of each, and on the arrival that is load-bearing:
    // they were added to the destination's occupant list three lines above, so
    // a fan-out that excluded nobody would announce this player's arrival to
    // this player. Their own view of all this is the room:update below, which
    // carries the destination's whole state rather than a patch to it.
    //
    // Departure before arrival. They reach disjoint sets of people, so nothing
    // depends on the order, but it is the order the two events happened in, and
    // reversed they read in a log as a player arriving before they left.
    const mover = player.toPublic();
    connections.sendToRoom(
      origin.id,
      { type: 'room:playerLeft', data: { player: mover, destination: destination.name } },
      player.id,
    );
    connections.sendToRoom(
      destination.id,
      { type: 'room:playerJoined', data: { player: mover, origin: origin.name } },
      player.id,
    );

    // Through the connection handler, the only thing that can put usernames on
    // the occupant ids a room holds: Room.toState() leaves the list empty on
    // purpose. Built once and both sent and returned, so what the command sees
    // is the state the client was sent rather than a second reading of it.
    const room = connections.stateOf(destination);
    connections.deliver(player, { type: 'room:update', data: room });

    if (options?.announce === true) {
      // The name and not the description: room:update above has already handed
      // the client the full state, so sending the prose too prints the room
      // twice on any client that draws it. Left out, the move is silent, which
      // is what a teleport or a trapdoor needs.
      //
      // On the same connection the state just went out on, whose order is
      // preserved, so the client can never read the name before the room it
      // names.
      connections.deliver(player, {
        type: 'game:output',
        data: { type: 'narrative', content: destination.name },
      });
    }

    // Last of everything above, the announce included, so the hook looks at a
    // player who belongs to exactly one room and speaks behind the name of the
    // room they are in (§8.1). That order is what MoveOptions.announce is on
    // the engine for: a command narrating after movePlayer returned would be
    // narrating after this line, and no command could put itself in front of it.
    destination.runEnterHook(player.id, this, this.logger);

    return room;
  }

  // Everything the hooks of one pulse asked for, carried out at the start of
  // the next one.
  private drainScheduledMoves(): void {
    // Taken and the field left empty in one step, which is what bounds a pulse.
    // Carrying out a move runs the destination's onEnter, and that hook may
    // schedule another — into the array this has just emptied, for the pulse
    // after this one. Iterating the field itself would carry those out too, and
    // a pair of rooms handing a player back and forth would run to exhaustion
    // inside a single pulse: the unbounded loop relocated rather than removed.
    // splice rather than a reassignment so the field stays readonly — one
    // array, for the life of the engine.
    const pending = this.scheduledMoves.splice(0, this.scheduledMoves.length);

    for (const move of pending) {
      // The session behind the id, and it is read before anything else because
      // the count below is kept against it. Nobody there is ordinary rather
      // than wrong: their session ended between the hook that asked and this
      // pulse, which is a thing players do, and there is nothing to move and
      // nobody to answer. Nothing of theirs is left behind either — the count
      // is held weakly against the Player the handler has just dropped.
      const player = this.connections?.getPlayer(move.playerId);
      if (player === undefined) {
        continue;
      }

      // Whether this asks for the room the player is already in, read now
      // because an earlier move in this same drain may have just put them there.
      // Such a request runs no hook, so no chain can grow from it: it neither
      // spends the count nor is refused by it. Room moves only, because an exit
      // leading back to its own room does run its hooks, and a self-loop that
      // stopped counting would never be stopped.
      const staysPut = move.kind === 'room' && move.roomId === player.currentRoomId;

      // What this move would make it. Refused here rather than where the hook
      // asked, and for the same reason the destination is worked out here: this
      // is where the move is, and the state a pulse-old request was made
      // against is the state that has gone stale. Nothing is saved by refusing
      // earlier, either — the splice above empties the queue every pulse, so
      // there is no growth to head off, and a refused move runs no onEnter, so
      // the hook that would have asked for the next one never runs.
      //
      // Only the world's moves are counted, so the player is never the one
      // refused: somebody being thrown between two rooms can still walk out of
      // whichever of them they are standing in. Both kinds share the one count,
      // because a loop that alternates an exit with a teleport is still a player
      // who never gets a turn.
      //
      // The count carries over only from this pulse or the one before it. Any
      // request keeps the chain alive, including one that moves nobody or is
      // refused below, so a world cannot free itself by alternating a real move
      // with a failed one; only a pulse asking nothing for this player ends it.
      const chain = this.consecutiveWorldMoves.get(player);
      const moves = chain !== undefined && chain.lastPulse >= this.pulseCount - 1 ? chain.moves : 0;
      this.consecutiveWorldMoves.set(player, { moves, lastPulse: this.pulseCount });

      const ordered = moves + 1;
      if (!staysPut && ordered > MAX_CONSECUTIVE_WORLD_MOVES) {
        this.reportStuckPlayer(player, move);
        continue;
      }

      const result =
        move.kind === 'exit'
          ? this.carryOutExitMove(player, move)
          : this.carryOutRoomMove(player, move);

      // Counted once the move has happened and not before, so what is counted
      // is a player who was carried somewhere. A scheduled move that named an
      // exit or a room that does not exist moved nobody, and counting it would
      // spend a legitimate trapdoor's allowance on somebody else's typo. A
      // staysPut request answers moved and carried nobody either.
      if (result.status === 'moved' && !staysPut) {
        this.consecutiveWorldMoves.set(player, { moves: ordered, lastPulse: this.pulseCount });
      }
    }
  }

  // The two below carry out one scheduled move each and report what only the
  // drain can. performMove and performTeleport and not the public methods, which
  // would read a call with no hook on the stack as the player moving themselves
  // and clear the very count being kept. That reset is the only thing these
  // calls go without: the deferral cannot apply to a move already being carried
  // out.
  //
  // Nobody is waiting on the answer: the hook that asked returned a pulse ago,
  // and the player never asked at all, so nothing here writes to a connection.
  // Each kind has one answer to report, a mistake in a file. Of the rest, moved
  // is counted by the drain, and broken-world was logged by the code that found
  // the world broken, where a line here would double it. Neither scheduled nor
  // no-player can arrive: no hook is running on this stack, and the drain found
  // the player just before the call with nothing since able to end their
  // session.
  private carryOutExitMove(player: Player, move: ScheduledExitMove): MoveResult {
    const result = this.performMove(move.playerId, move.direction, move.options);

    switch (result.status) {
      case 'no-exit':
        // A hook asked for a way out the room does not have. Named with enough
        // to open that file — the room the player is standing in, which is the
        // room the hook moved them from since nothing moved, the direction it
        // asked for, and the exits that room does declare, so the creator reads
        // the typo rather than going looking for it.
        this.logger.error('A scheduled move asked for an exit the room does not have', {
          player: player.username,
          room: player.currentRoomId,
          direction: move.direction,
          exits: result.exits,
        });
        break;

      case 'moved':
      case 'broken-world':
      case 'no-player':
      case 'scheduled':
        break;

      default: {
        // Unreachable while every member has a case above, and the assignment
        // turns the next member added to the contract into a compile error here.
        const unreported: never = result;
        this.logger.error('A scheduled move ended in an unknown answer', {
          player: player.username,
          result: unreported,
        });
      }
    }

    return result;
  }

  private carryOutRoomMove(player: Player, move: ScheduledRoomMove): TeleportResult {
    const result = this.performTeleport(move.playerId, move.roomId, move.options);

    switch (result.status) {
      case 'no-room':
        // A hook named a room this world does not have, and performTeleport left
        // the report to whoever received the answer, which here is nobody else.
        this.logger.error('A scheduled move asked for a room this world does not declare', {
          player: player.username,
          room: player.currentRoomId,
          target: move.roomId,
        });
        break;

      case 'moved':
      case 'broken-world':
      case 'no-player':
      case 'scheduled':
        break;

      default: {
        // The same compile-time check as the exit move above, for this union.
        const unreported: never = result;
        this.logger.error('A scheduled move ended in an unknown answer', {
          player: player.username,
          result: unreported,
        });
      }
    }

    return result;
  }

  // What a creator needs in order to find a world that will not let a player
  // stand still, which is a pair of rooms and not one: the refused move is the
  // way out of the room they are standing in now, and that file read alone
  // holds one ordinary trapdoor with nothing about it to explain this. The room
  // on the other side is the rest of the loop. A room move names it outright
  // and has no direction to report; for an exit it is resolved once more here
  // for the sole purpose of naming it. The direction is the word the hook asked
  // for rather than the exit it matched, because that word is what is written
  // in the file about to be opened, and the limit is here so the number they
  // ran into is not one they have to go and find.
  //
  // Logged and nothing else, because there is nobody to answer: the hook that
  // asked returned a pulse ago and the player never asked for any of this. It
  // is broken-world by every measure that matters — the player cannot cause it
  // and cannot fix it — and with no caller left to hand that answer to, the
  // line below is the whole of the report.
  private reportStuckPlayer(player: Player, move: ScheduledMove): void {
    const roomId = player.currentRoomId;
    const room = roomId === undefined ? undefined : this.world.getRoom(roomId);

    let route: { direction?: string; target: string | undefined };
    if (move.kind === 'room') {
      route = { target: move.roomId };
    } else {
      const exit = room === undefined ? undefined : resolveDirection(move.direction, room.exits);
      route = {
        direction: move.direction,
        target: room === undefined || exit === undefined ? undefined : room.exits[exit],
      };
    }

    this.logger.error('Stopped a chain of moves the world kept ordering for one player', {
      player: player.username,
      room: roomId,
      ...route,
      limit: MAX_CONSECUTIVE_WORLD_MOVES,
    });
  }

  // The whole interaction, so that a command only asks for one and reacts to
  // what came back — the same division movePlayer draws, and for the same
  // reason: resolving who somebody meant and running the code a creator wrote
  // in answer are both engine work, and a command doing either itself is a
  // command that reaches a goblin by different rules than it reaches a
  // merchant.
  //
  // Synchronous by contract, as movePlayer is, and it can be for a stronger
  // reason: nothing here changes any state at all. The one call that may
  // answer with a promise is the creator's own onInteract, and it is contained
  // behind NPC.interact rather than awaited.
  //
  // No deferral above the guards, and its absence is the contract's own:
  // InteractResult declares no `scheduled` because there is nothing here for a
  // second call to nest inside. A move is mid-flight while a hook runs — the
  // player belongs to one room and is on their way to another — whereas an
  // interaction moves nobody and edits no list, so one asked for from inside a
  // hook settles before it returns, and the scope runHook opens restores the
  // outer one when it returns, so a nested hook is ordinary rather than a case.
  interactWith(playerId: string, target: string): InteractResult {
    // The guard performMove opens with, and the same answer for the same two
    // cases: a player whose session ended between typing a name and this
    // running, and an interaction attempted on an engine that is not started,
    // are both somebody to speak to who is not there and nobody to answer. One
    // read covers both — before start() there is no connection index to ask.
    const player = this.connections?.getPlayer(playerId);
    if (player === undefined) {
      return { status: 'no-player' };
    }

    const roomId = player.currentRoomId;
    const room = roomId === undefined ? undefined : this.world.getRoom(roomId);
    if (room === undefined) {
      // In a session and standing nowhere the world declares — never placed, or
      // placed in a room whose file has since been renamed. Logged here rather
      // than answered on the player's screen, because the room id is what the
      // creator needs and none of what the player can act on.
      this.logger.error('Cannot interact for a player who is not in a room this world declares', {
        player: player.username,
        room: roomId,
      });
      return { status: 'broken-world' };
    }

    const character = findCharacterIn(room, target);
    if (character === undefined) {
      // Who is actually standing there, which is the whole reason this is a
      // union and not a nullable character: it lets a command answer a name
      // that missed with the names that would not have, exactly as no-exit
      // answers with the room's real exits. Names and not ids, because a name
      // is the currency the player paid in.
      //
      // The second walk of the room costs nothing worth avoiding: it happens
      // only on the path where nobody was found, and never beside a match.
      return {
        status: 'not-found',
        present: room.getCharacters().map((someone) => someone.name),
      };
    }

    // The character speaking, and the last thing that happens here. How it
    // answers is its own business — the hook a creator wrote, the greeting
    // they gave it, or the engine's own line for somebody with nothing to say
    // — and by the time this returns it has already been said. So nothing
    // below sends anything: the result exists for a command to react to
    // whether the interaction happened, not to say again what was said.
    character.interact(playerId, this, this.logger);

    // The public projection and not the character, which is the same boundary
    // toState() keeps: dialogue, the hook, the spawn room and an enemy's
    // authored health stay on this side of it, and `kind` is what tells a
    // command which of the two it reached.
    return { status: 'interacted', character: character.toPublic() };
  }

  // The five below stand on the mirror loadItemInstances dealt out — floor
  // instances to their rooms, carried ones to the sessions and to the offline
  // keeping — and every question they answer is a memory read: nothing here
  // ever asks the store where anything is. Four of them also change that
  // mirror — a take and a drop by moving an instance, a create and a destroy by
  // adding or removing one — and they change it in relocate's order: memory
  // first, then the row behind it handed to the queue, then the people who can
  // see the difference told. None of them runs a hook. The store is written
  // through and never read back, which is what lets these stay synchronous by
  // contract like everything else on IEngineAPI.

  getInventory(playerId: string): IItemPublic[] | undefined {
    // Undefined for a player who is gone, a list for one who is here — the
    // distinction the contract draws.
    const player = this.connections?.getPlayer(playerId);
    if (player === undefined) {
      return undefined;
    }

    return player.getItems().map((item) => item.toPublic());
  }

  takeItem(playerId: string, target: string): TakeResult {
    const connections = this.connections;

    // performMove's own opening guard, covering its two cases: a player whose
    // session ended between typing a name and this running, and a take asked
    // for on an engine that is not started. Both are nobody to hand anything
    // to and nobody to answer. The handler goes into a local as it does there,
    // because a field cannot stay narrowed across the two messages at the
    // bottom that are sent through it.
    const player = connections?.getPlayer(playerId);
    if (connections === undefined || player === undefined) {
      return { status: 'no-player' };
    }

    const roomId = player.currentRoomId;
    const room = roomId === undefined ? undefined : this.world.getRoom(roomId);
    if (room === undefined) {
      // The answer performMove and interactWith give from the same spot, for
      // the same reason: logged with the room id the creator needs, reported
      // to the caller only as broken.
      this.logger.error('Cannot take for a player who is not in a room this world declares', {
        player: player.username,
        room: roomId,
      });
      return { status: 'broken-world' };
    }

    // The floor read once, because both the match and the miss below are
    // about the same list. matchByName and never a comparison written here,
    // which is what makes a name reach an item by the rules it reaches a
    // character by in interactWith: two instances of one prototype share a
    // name and are interchangeable, so the first match is as right as any
    // other.
    const floor = room.getItems();
    const item = matchByName(floor, target);
    if (item === undefined) {
      // What is actually lying there, which is the whole reason this is a
      // union and not a nullable item: it lets a command answer the name that
      // missed with the names that would not have. Names and not ids, because
      // a name is the currency the player paid in.
      return { status: 'not-found', present: floor.map((lying) => lying.name) };
    }

    if (!item.portable) {
      // Refused above every line that changes anything, so nothing moves: no
      // list is touched, no row is queued and nobody is told. The item they
      // named rides back with the refusal, because a fixed feature of a room
      // is still something they can see — the answer owed is "not that one",
      // never "there is nothing like that".
      return { status: 'not-portable', item: item.toPublic() };
    }

    // Both lists in memory first, and both of them, so the instance is never
    // in two places or in none: the mirror is what every read above answers
    // from, and the row below only records what it already says.
    room.removeItem(item.id);
    player.addItem(item);

    // Queued rather than awaited, because this method is synchronous by
    // contract and every command in game/ depends on that. What it costs is
    // named in WriteQueue's own comment: a failure is logged with the ids
    // below, and until the next start memory and storage disagree about who
    // holds this one instance.
    this.writes?.enqueue('items.setHolder', { item: item.id, player: player.id }, async () => {
      await this.stores.items.setHolder(item.id, { kind: 'player', id: player.id });
    });

    // The source before the destination — here the room, then the pack. Order
    // is preserved per connection, so a client redrawing between the two never
    // sees one object in two places at once; it sees it briefly in neither,
    // which is what a thing in transit looks like, and the second message
    // settles it. Reversed, the same client would draw the object in a hand
    // and on the floor at once, which is a state the world never had.
    //
    // Nobody is left out of the room:update, the taker included: the floor
    // they are all standing on is what changed, and their own view of it is
    // the same state as everybody else's. The inventory goes to them alone —
    // what somebody carries is theirs to see.
    connections.sendToRoom(room.id, { type: 'room:update', data: connections.stateOf(room) });
    connections.deliver(player, {
      type: 'inventory:update',
      // The whole inventory rather than the one item that moved, which is that
      // message's own rule: a client that missed one of these is put right by
      // the next.
      data: player.getItems().map((carried) => carried.toPublic()),
    });

    return { status: 'taken', item: item.toPublic() };
  }

  dropItem(playerId: string, target: string): DropResult {
    const connections = this.connections;

    const player = connections?.getPlayer(playerId);
    if (connections === undefined || player === undefined) {
      return { status: 'no-player' };
    }

    // The room resolved before the target is looked at, mirroring takeItem and
    // not only for the symmetry: a player standing nowhere the world declares
    // has no floor to put anything down on, so no name they could type would
    // work. Answered after the match, a broken world would come back as
    // not-carried and send them off to try another name — a lie, and one that
    // costs them the second guess as well.
    const roomId = player.currentRoomId;
    const room = roomId === undefined ? undefined : this.world.getRoom(roomId);
    if (room === undefined) {
      this.logger.error('Cannot drop for a player who is not in a room this world declares', {
        player: player.username,
        room: roomId,
      });
      return { status: 'broken-world' };
    }

    // Matched against what they are carrying rather than against the floor,
    // which is the whole of the reversal. No portability question on this
    // side: portable is what a floor refuses to give up, and anything in a
    // hand answered it on the way in.
    const held = player.getItems();
    const item = matchByName(held, target);
    if (item === undefined) {
      // present's counterpart, and it pays in the same currency: the names of
      // what they are really holding, so a command can answer the name that
      // missed with the ones that would not have.
      return { status: 'not-carried', carried: held.map((carried) => carried.name) };
    }

    player.removeItem(item.id);
    room.addItem(item);

    this.writes?.enqueue('items.setHolder', { item: item.id, room: room.id }, async () => {
      await this.stores.items.setHolder(item.id, { kind: 'room', id: room.id });
    });

    // The source before the destination again, which on a drop puts the pack
    // first and the room second — the mirror image of the take, for the reason
    // given there: between the two messages the object is in neither place,
    // and never in both.
    connections.deliver(player, {
      type: 'inventory:update',
      data: player.getItems().map((carried) => carried.toPublic()),
    });
    connections.sendToRoom(room.id, { type: 'room:update', data: connections.stateOf(room) });

    return { status: 'dropped', item: item.toPublic() };
  }

  // Ids rather than names on both of these, because the caller is world code
  // and not a player: a command or a hook already holds the room, the player
  // or the instance it means, so there is no name to match and no list owed
  // back on a miss.
  //
  // An engine that is not started answers no-place for a room as well as for a
  // player, although its rooms are loaded and one could be found. Nothing it
  // made there would be stored — the queue is per run and does not exist yet —
  // so the item would be real until the next boot and then gone, which is a
  // promise this method would be breaking rather than keeping.
  createItem(prototypeId: string, place: ItemPlace): CreateItemResult {
    // Checked at runtime because world files are type-stripped: the signature
    // promises a string, and nothing has verified that by the time this runs.
    const proto =
      typeof prototypeId === 'string' ? this.world.getItemPrototype(prototypeId) : undefined;
    if (proto === undefined) {
      return { status: 'no-prototype' };
    }

    // Both read into locals and both required. The queue is what makes the
    // item outlive the run, and stop() empties it before it lets go of the
    // session index, so for the length of the stores' close there is an index
    // with no queue behind it; anything made in that window would be told to
    // the room and never written.
    const connections = this.connections;
    const writes = this.writes;
    if (connections === undefined || writes === undefined) {
      return { status: 'no-place' };
    }

    const target = this.resolveItemPlace(place, connections);
    if (target === undefined) {
      return { status: 'no-place' };
    }

    // Minted here and not by the store, which is the whole reason insert()
    // exists beside create(): this method is synchronous and has to hand the
    // instance back now, so it cannot wait for a store to say what the
    // instance is called. The holder is rebuilt from what was resolved rather
    // than passed through, so the row records the place the engine checked
    // and not whatever else the caller's object happened to carry.
    const holder: ItemPlace =
      target.kind === 'room'
        ? { kind: 'room', id: target.room.id }
        : { kind: 'player', id: target.player.id };
    // No values yet: an instance starts with none, and the row says so with an
    // explicit empty bag for setData to replace later.
    const stored: IStoredItem = { id: randomUUID(), prototypeId: proto.id, holder, data: {} };
    const item = new Item(stored, proto);

    if (target.kind === 'room') {
      target.room.addItem(item);
    } else {
      target.player.addItem(item);
    }

    // Queued rather than awaited, for takeItem's reason, and at the same cost
    // when it fails: logged with these ids, and the instance lives in memory
    // only until the next start.
    writes.enqueue(
      'items.insert',
      { item: stored.id, prototype: proto.id, [holder.kind]: holder.id },
      async () => {
        await this.stores.items.insert(stored);
      },
    );

    this.notifyItemPlace(target, connections);

    return { status: 'created', item: item.toPublic() };
  }

  // Removes one instance for good: from memory now, from the store when its
  // turn in the queue comes. The queue is serial, so a create and a destroy of
  // the same instance in one turn queue an insert and then a delete, and leave
  // no row behind — the order they were asked for is the order they land in.
  //
  // What a destroy does not do is make a prototype gone. loadItemInstances
  // seeds every prototype that declares spawn and has no instance anywhere, so
  // destroying the last instance of one of those puts a fresh one back in its
  // spawn rooms at the next boot. That is the seeding rule working as written,
  // and the contract says so where a creator reads it.
  destroyItem(place: ItemPlace, itemId: string): DestroyItemResult {
    // The same two locals and the same answer as createItem, for its reason:
    // with no queue, the delete would never be written and the instance would
    // be back at the next boot.
    const connections = this.connections;
    const writes = this.writes;
    if (connections === undefined || writes === undefined) {
      return { status: 'no-place' };
    }

    const target = this.resolveItemPlace(place, connections);
    if (target === undefined) {
      return { status: 'no-place' };
    }

    const item = this.findItemAt(target, itemId);
    if (item === undefined) {
      return { status: 'not-found' };
    }

    if (target.kind === 'room') {
      target.room.removeItem(item.id);
    } else {
      target.player.removeItem(item.id);
    }

    // Its values go with it. The dirty mark is dropped so no flush ever queues
    // a write for an instance that is gone, and the instance is recorded as
    // destroyed for a write that was queued already — or is in flight — when
    // this ran: the delete below lands after it in the queue, and that write
    // has to know to stand aside rather than mark the instance dirty again.
    this.dirtyItems.delete(item.id);
    this.destroyedItems.add(item);

    writes.enqueue('items.delete', { item: item.id, prototype: item.protoId }, async () => {
      await this.stores.items.delete(item.id);
    });

    this.notifyItemPlace(target, connections);

    return { status: 'destroyed', item: item.toPublic() };
  }

  // The room or the connected player a place from world code names, or
  // undefined when it names neither — one way to be absent, so a nullable.
  // Checked field by field because world files are type-stripped: the union
  // the signature promises has been verified by nothing, and a null, a kind
  // the contract does not have or an id that is not a string has to come back
  // as no-place rather than as a throw out of somebody's command.
  //
  // A player only through the session index, which is what makes an offline
  // player no-place: their pack sits in the offline keeping until they join,
  // and nobody could be told of a change made to it. A player held for a
  // reconnection is still in the index, and is reached like anyone present.
  private resolveItemPlace(
    place: ItemPlace,
    connections: ConnectionHandler,
  ): { kind: 'room'; room: Room } | { kind: 'player'; player: Player } | undefined {
    const candidate: unknown = place;
    if (
      typeof candidate !== 'object' ||
      candidate === null ||
      !('kind' in candidate) ||
      !('id' in candidate)
    ) {
      return undefined;
    }

    const { kind, id } = candidate;
    if (typeof id !== 'string') {
      return undefined;
    }

    if (kind === 'room') {
      const room = this.world.getRoom(id);
      return room === undefined ? undefined : { kind: 'room', room };
    }
    if (kind === 'player') {
      const player = connections.getPlayer(id);
      return player === undefined ? undefined : { kind: 'player', player };
    }
    return undefined;
  }

  // The instance with this id among what a resolved place holds, or undefined.
  // By id and by strict equality, so an id that is not a string — the runtime
  // check these signatures need — is simply one that matches nothing.
  private findItemAt(
    target: { kind: 'room'; room: Room } | { kind: 'player'; player: Player },
    itemId: string,
  ): Item | undefined {
    const held = target.kind === 'room' ? target.room.getItems() : target.player.getItems();
    return held.find((candidate) => candidate.id === itemId);
  }

  // What a create and a destroy both owe the people who can see the change,
  // and the same two messages takeItem and dropItem send for their halves: the
  // room's state to everyone standing in it, or the whole inventory to the
  // player alone — what somebody carries is theirs to see.
  private notifyItemPlace(
    target: { kind: 'room'; room: Room } | { kind: 'player'; player: Player },
    connections: ConnectionHandler,
  ): void {
    if (target.kind === 'room') {
      connections.sendToRoom(target.room.id, {
        type: 'room:update',
        data: connections.stateOf(target.room),
      });
    } else {
      connections.deliver(target.player, {
        type: 'inventory:update',
        data: target.player.getItems().map((carried) => carried.toPublic()),
      });
    }
  }

  // Values on an instance, addressed as destroyItem addresses one and answered
  // from the Item itself, so wherever a take or a drop has carried it the
  // values are already there. The frozen value itself, as getPlayerValue hands
  // one out. An engine that is not started answers undefined, room places
  // included: resolveItemPlace stands on the session index, and every method
  // that writes to an instance refuses there, so a reader answering for a room
  // would be the one route reaching a place none of the others can.
  getItemValue(place: ItemPlace, itemId: string, key: string): JsonValue | undefined {
    const connections = this.connections;
    if (connections === undefined) {
      return undefined;
    }

    const target = this.resolveItemPlace(place, connections);
    if (target === undefined) {
      return undefined;
    }

    return this.findItemAt(target, itemId)?.getValue(key);
  }

  // setPlayerValue's checks in setPlayerValue's order, and for its reason:
  // world files are type-stripped. Memory changes now and the instance is
  // marked, and the next flush writes its whole bag. Nobody is told, because
  // values never reach a client. A queue is not required here, unlike
  // createItem: a set made while there is none stays marked, and the mark is
  // what the next flush reads.
  setItemValue(place: ItemPlace, itemId: string, key: string, value: JsonValue): SetValueResult {
    const connections = this.connections;
    if (connections === undefined) {
      return { status: 'no-target' };
    }

    const target = this.resolveItemPlace(place, connections);
    if (target === undefined) {
      return { status: 'no-target' };
    }

    const item = this.findItemAt(target, itemId);
    if (item === undefined) {
      return { status: 'no-target' };
    }

    if (typeof key !== 'string' || key.trim() === '') {
      return { status: 'invalid-key' };
    }

    const frozen = toFrozenJson(value);
    if (frozen === undefined) {
      return { status: 'invalid-value' };
    }

    item.setValue(key, frozen);
    this.dirtyItems.set(item.id, item);

    return { status: 'set' };
  }

  // Answered from memory, and the frozen value itself rather than a copy: a
  // world cannot change it by mutating what it read, so there is nothing a copy
  // would protect.
  getPlayerValue(playerId: string, key: string): JsonValue | undefined {
    if (this.connections?.getPlayer(playerId) === undefined) {
      return undefined;
    }

    return this.playerValues.get(playerId)?.get(key);
  }

  // Synchronous by contract like every other method here, so memory changes now
  // and the row follows at the next flush. The checks run at runtime because
  // world files are type-stripped: the signature promises a string and a
  // JsonValue, and nothing has verified either by the time this is called.
  setPlayerValue(playerId: string, key: string, value: JsonValue): SetValueResult {
    const player = this.connections?.getPlayer(playerId);
    if (player === undefined) {
      return { status: 'no-target' };
    }

    if (typeof key !== 'string' || key.trim() === '') {
      return { status: 'invalid-key' };
    }

    const frozen = toFrozenJson(value);
    if (frozen === undefined) {
      return { status: 'invalid-value' };
    }

    this.holdPlayerValue(player.id, key, frozen);

    const dirtyKeys = this.dirtyValues.get(player.id);
    if (dirtyKeys === undefined) {
      this.dirtyValues.set(player.id, new Set([key]));
    } else {
      dirtyKeys.add(key);
    }

    return { status: 'set' };
  }

  // Every unsaved value, every player's and every item instance's: the
  // autosave's whole body, and the last thing stop() does before the queue
  // drains.
  private flushDirtyValues(): void {
    for (const playerId of this.dirtyValues.keys()) {
      this.flushPlayerValues(playerId);
    }
    this.flushItemValues();
  }

  // Moves one player's dirty pairs into the queue. With no queue they stay
  // marked, since consuming them would be losing the record that they are unsaved.
  // Everything the engine holds about a player whose session has ended, let go
  // at once, for an engine that forgets players on leave. Called after the
  // leave hooks, which still read the inventory and the values on the way out.
  //
  // Each carried item goes the way destroyItem sends one: off the player, its
  // pending write cancelled by the destroyed mark, its row deleted in turn. The
  // values go from memory, which is enough for any of their writes still in
  // the queue — each reads the latest value when its turn comes and finds
  // none. The row and the stored values go last, behind every write already
  // queued for this player, so nothing queued earlier can write one back.
  //
  // The promise is that last delete, and it never rejects: a join under the
  // same name waits on it (ConnectionHandler.admit), so it creates a new
  // player rather than finding the old row before the queue reached it.
  private forgetPlayer(player: Player): Promise<void> {
    const writes = this.writes;

    for (const item of player.getItems()) {
      player.removeItem(item.id);
      this.dirtyItems.delete(item.id);
      this.destroyedItems.add(item);
      writes?.enqueue('items.delete', { item: item.id, prototype: item.protoId }, async () => {
        await this.stores.items.delete(item.id);
      });
    }

    this.playerValues.delete(player.id);
    this.dirtyValues.delete(player.id);

    if (writes === undefined) {
      return Promise.resolve();
    }
    return writes.enqueue('players.delete', { player: player.id }, async () => {
      await this.stores.players.delete(player.id);
    });
  }

  private flushPlayerValues(playerId: string): void {
    if (this.writes === undefined) {
      return;
    }

    const keys = this.dirtyValues.get(playerId);
    if (keys === undefined) {
      return;
    }

    this.dirtyValues.delete(playerId);
    for (const key of keys) {
      this.queueValueWrite(playerId, key);
    }
  }

  // Hands the queue one write for this pair unless one is already waiting.
  private queueValueWrite(playerId: string, key: string): void {
    // Marked only when there is a queue to honour the mark: with none, no write
    // would ever run to clear it.
    const writes = this.writes;
    if (writes === undefined) {
      return;
    }

    const pendingKeys = this.pendingValueWrites.get(playerId) ?? new Set<string>();
    if (pendingKeys.has(key)) {
      return;
    }
    pendingKeys.add(key);
    this.pendingValueWrites.set(playerId, pendingKeys);

    writes.enqueue('players.setValue', { player: playerId, key }, async () => {
      // The mark comes off before the value is read and before the store is
      // awaited. A set landing during that await has changed something this
      // write may not carry, so the next flush has to be free to queue another.
      this.clearPendingValueWrite(playerId, key);

      const latest = this.playerValues.get(playerId)?.get(key);
      // Only a load replacing memory behind a queued write can get here, and
      // what it loaded is what storage already holds.
      if (latest === undefined) {
        return;
      }

      try {
        await this.stores.players.setValue(playerId, key, latest);
      } catch (error) {
        // Marked again and left for the next flush, because the mark was consumed
        // to queue this write and storage would otherwise stay behind until the
        // world happened to set this key again. Never retried from here: one
        // attempt per interval is what a store that stays down costs, and stop()
        // drains this queue once and discards the marks without waiting on it.
        const dirtyKeys = this.dirtyValues.get(playerId);
        if (dirtyKeys === undefined) {
          this.dirtyValues.set(playerId, new Set([key]));
        } else {
          dirtyKeys.add(key);
        }

        // Rethrown so the queue reports it like any other failed write.
        throw error;
      }
    });
  }

  private clearPendingValueWrite(playerId: string, key: string): void {
    const pendingKeys = this.pendingValueWrites.get(playerId);
    pendingKeys?.delete(key);
    // An empty set says only what a missing one already says.
    if (pendingKeys?.size === 0) {
      this.pendingValueWrites.delete(playerId);
    }
  }

  // Moves every dirty instance into the queue, on flushPlayerValues' terms:
  // with no queue the marks stay, since consuming them would be losing the
  // record that those bags are unsaved.
  private flushItemValues(): void {
    if (this.writes === undefined) {
      return;
    }

    const items = [...this.dirtyItems.values()];
    this.dirtyItems.clear();
    for (const item of items) {
      this.queueItemValueWrite(item);
    }
  }

  // Hands the queue one write for this instance unless one is already waiting:
  // queueValueWrite's design, with the whole bag as the unit instead of a key.
  private queueItemValueWrite(item: Item): void {
    const writes = this.writes;
    if (writes === undefined) {
      return;
    }

    if (this.pendingItemWrites.has(item.id)) {
      return;
    }
    this.pendingItemWrites.set(item.id, item);

    writes.enqueue('items.setData', { item: item.id, prototype: item.protoId }, async () => {
      // A mark that is gone, or that now names another object, means a load
      // replaced this instance after the write was queued, and what that load
      // read is what storage already holds — this bag would put storage ahead
      // of memory.
      if (this.pendingItemWrites.get(item.id) !== item) {
        return;
      }
      // Off before the bag is read and before the store is awaited, for
      // queueValueWrite's reason: a set landing during that await has changed
      // something this write may not carry.
      this.pendingItemWrites.delete(item.id);

      // An instance destroyed after this write was queued still has its row
      // here, because its delete was queued behind this write. Nothing would be
      // resurrected by writing — setData is an update and never makes a row,
      // and the delete lands right after — but the write is skipped anyway:
      // the world has let go of this instance, and a write that the queue is
      // about to undo is a store round trip spent on nothing.
      if (this.destroyedItems.has(item)) {
        return;
      }

      try {
        await this.stores.items.setData(item.id, item.valuesAsObject());
      } catch (error) {
        // Marked again for the next flush, exactly as a player value is, unless
        // the instance was destroyed while this write was in flight: a mark on
        // it would only queue another write for a row that is gone.
        if (!this.destroyedItems.has(item)) {
          this.dirtyItems.set(item.id, item);
        }

        // Rethrown so the queue reports it like any other failed write.
        throw error;
      }
    });
  }

  // Asks nothing of the connections, because a character exists whether or not
  // anyone is there to see it, and keeps its values while out of the world. The
  // frozen value itself, as getPlayerValue hands one out.
  getCharacterValue(characterId: string, key: string): JsonValue | undefined {
    return this.world.getCharacter(characterId)?.getValue(key);
  }

  // setPlayerValue's checks, and for its reason: world files are type-stripped.
  // Unlike there, nothing is marked for a flush, because characters are authored
  // and their values are never stored, and no client is told about a change to
  // state it is not shown.
  setCharacterValue(characterId: string, key: string, value: JsonValue): SetValueResult {
    const character = this.world.getCharacter(characterId);
    if (character === undefined) {
      return { status: 'no-target' };
    }

    if (typeof key !== 'string' || key.trim() === '') {
      return { status: 'invalid-key' };
    }

    const frozen = toFrozenJson(value);
    if (frozen === undefined) {
      return { status: 'invalid-value' };
    }

    character.setValue(key, frozen);

    return { status: 'set' };
  }

  getCharacterRoomId(characterId: string): string | undefined {
    return this.world.getCharacter(characterId)?.roomId;
  }

  // Neither this nor placeCharacter defers inside a hook, unlike a player's
  // move: no character is ever midway through a step for the call to land in.
  // Each validates, changes memory, then tells the clients, so a refusal has
  // changed nothing and every state sent is the settled one.
  removeCharacter(characterId: string): RemoveCharacterResult {
    const character = this.world.getCharacter(characterId);
    if (character === undefined) {
      return { status: 'not-found' };
    }

    if (character.roomId === undefined) {
      return { status: 'not-placed' };
    }

    const origin = this.world.moveCharacter(character, undefined);
    this.sendRoomUpdate(origin);

    return { status: 'removed' };
  }

  placeCharacter(characterId: string, roomId: string): PlaceCharacterResult {
    const character = this.world.getCharacter(characterId);
    if (character === undefined) {
      return { status: 'not-found' };
    }

    const destination = this.world.getRoom(roomId);
    if (destination === undefined) {
      return { status: 'no-room' };
    }

    if (character.roomId === destination.id) {
      return { status: 'placed' };
    }

    const origin = this.world.moveCharacter(character, destination);
    this.sendRoomUpdate(origin);
    this.sendRoomUpdate(destination);

    return { status: 'placed' };
  }

  // Everybody in the room gets its whole state, read here so it is never older
  // than the change. No handler means an engine not started, whose memory still
  // changed and which has nobody to tell.
  private sendRoomUpdate(room: Room | undefined): void {
    const connections = this.connections;
    if (connections === undefined || room === undefined) {
      return;
    }

    connections.sendToRoom(room.id, { type: 'room:update', data: connections.stateOf(room) });
  }

  // Validated whole before anything changes, so a refused list leaves the
  // player's stats and their screen exactly as they were. Nothing is queued:
  // stats belong to the session, and a world that wants them to last keeps the
  // numbers in player values.
  setPlayerStats(playerId: string, stats: readonly IStat[]): SetStatsResult {
    const connections = this.connections;
    const player = connections?.getPlayer(playerId);
    if (connections === undefined || player === undefined) {
      return { status: 'no-target' };
    }

    const own = toOwnStats(stats);
    if (own === undefined) {
      return { status: 'invalid-stats' };
    }

    // Asked a second time because the read above can run a world's getter, and
    // a getter can end this session. Answering `set` for somebody it just
    // removed would report a change nobody is there to receive.
    if (connections.getPlayer(playerId) !== player) {
      return { status: 'no-target' };
    }

    player.setStats(own);
    // Read back rather than sending `own`, so the object a transport is handed
    // shares nothing with the list the Player keeps.
    connections.deliver(player, { type: 'player:stats', data: player.getStats() });

    return { status: 'set' };
  }

  // Validated whole before anything changes, as setPlayerStats is. Where the
  // character stands is read only afterwards, because validating can run a
  // world's getter and a getter can move it. Never a room:update: a value that
  // changes on every hit must not resend the whole room.
  setCharacterStats(characterId: string, stats: readonly IStat[]): SetStatsResult {
    const character = this.world.getCharacter(characterId);
    if (character === undefined) {
      return { status: 'no-target' };
    }

    const own = toOwnStats(stats);
    if (own === undefined) {
      return { status: 'invalid-stats' };
    }

    character.setStats(own);

    // Out of the world there is no room to tell, and placing the character
    // again shows the list through that room's own update.
    const roomId = character.roomId;
    if (roomId !== undefined) {
      // Read back for setPlayerStats' reason: what a transport is handed shares
      // nothing with the list the character keeps.
      this.connections?.sendToRoom(roomId, {
        type: 'character:stats',
        data: { characterId: character.id, stats: character.getStats() },
      });
    }

    return { status: 'set' };
  }

  // Every group operation below takes effect at once, including from inside a
  // hook, for removeCharacter's reason: no step is in progress for it to land
  // in the middle of. Each validates, changes memory, then tells the members,
  // so a refusal has changed nothing and every group sent is the settled one.
  // No hook runs on any of them, and nothing is queued, since nothing about a
  // group is written to the stores.
  getGroup(playerId: string): IGroupPublic | undefined {
    if (this.connections?.getPlayer(playerId) === undefined) {
      return undefined;
    }

    const group = this.groups.groupOf(playerId);
    return group === undefined ? undefined : this.groupPublicOf(group);
  }

  // The connection check is the engine's because the manager cannot see
  // connections: it would gladly form a group around an id nobody holds.
  createGroup(playerId: string): CreateGroupResult {
    if (this.connections?.getPlayer(playerId) === undefined) {
      return { status: 'no-player' };
    }

    const result = this.groups.create(playerId);

    switch (result.status) {
      case 'created':
        this.sendGroupUpdate(playerId, this.groupPublicOf(result.group));
        return { status: 'created', group: this.groupPublicOf(result.group) };

      case 'already-grouped':
        return { status: 'already-grouped' };

      default: {
        // Unreachable while every member has a case above, and the assignment
        // turns the next member added to the manager's union into a compile
        // error here. The same holds for each switch below.
        const unhandled: never = result;
        this.logger.error('The group manager gave an unknown answer to a create', {
          player: playerId,
          result: unhandled,
        });
        return unhandled;
      }
    }
  }

  // Everybody in the group is sent it, the joiner included: the joiner learns
  // the group they are now in, and every member already there sees the list
  // grow.
  joinGroup(playerId: string, groupId: string): JoinGroupResult {
    if (this.connections?.getPlayer(playerId) === undefined) {
      return { status: 'no-player' };
    }

    const result = this.groups.join(groupId, playerId);

    switch (result.status) {
      case 'joined':
        this.sendGroupToMembers(result.group);
        return { status: 'joined', group: this.groupPublicOf(result.group) };

      case 'no-group':
        return { status: 'no-group' };

      case 'already-grouped':
        return { status: 'already-grouped' };

      default: {
        const unhandled: never = result;
        this.logger.error('The group manager gave an unknown answer to a join', {
          player: playerId,
          group: groupId,
          result: unhandled,
        });
        return unhandled;
      }
    }
  }

  // The leaver is sent null rather than the group they left, which is the
  // contract's word for "in no group". Those still in it are sent it as it
  // stands now, with whoever leads it after the departure; a departure that
  // emptied it leaves nobody to tell.
  leaveGroup(playerId: string): LeaveGroupResult {
    if (this.connections?.getPlayer(playerId) === undefined) {
      return { status: 'no-player' };
    }

    const result = this.groups.leave(playerId);

    switch (result.status) {
      case 'left':
        this.sendGroupUpdate(playerId, null);
        if (result.group !== undefined) {
          this.sendGroupToMembers(result.group);
        }
        return { status: 'left' };

      case 'not-grouped':
        return { status: 'not-grouped' };

      default: {
        const unhandled: never = result;
        this.logger.error('The group manager gave an unknown answer to a leave', {
          player: playerId,
          result: unhandled,
        });
        return unhandled;
      }
    }
  }

  // No connection check of its own. A player who is not in the group is
  // not-member, which the manager already answers, and that covers one who is
  // not connected; a member whose session cannot be found is still a member,
  // so the manager's answer stands for them too. The members are told only
  // when the lead actually changed hands: naming the current leader is set,
  // and a group:update saying nothing new would be a message with nothing in
  // it.
  setGroupLeader(groupId: string, playerId: string): SetLeaderResult {
    const leaderBefore = this.groups.get(groupId)?.leaderId;
    const result = this.groups.setLeader(groupId, playerId);

    switch (result.status) {
      case 'set':
        if (result.group.leaderId !== leaderBefore) {
          this.sendGroupToMembers(result.group);
        }
        return { status: 'set', group: this.groupPublicOf(result.group) };

      case 'no-group':
        return { status: 'no-group' };

      case 'not-member':
        return { status: 'not-member' };

      default: {
        const unhandled: never = result;
        this.logger.error('The group manager gave an unknown answer to a change of leader', {
          player: playerId,
          group: groupId,
          result: unhandled,
        });
        return unhandled;
      }
    }
  }

  // Member by member through deliver(), never through a room: a group is
  // spread over whatever rooms its members stand in. deliver() is what declines
  // to write to a member held for a reconnection, exactly as it does for
  // sendTo.
  broadcastToGroup(groupId: string, output: GameOutput): void {
    const group = this.groups.get(groupId);
    if (group === undefined) {
      return;
    }

    for (const memberId of group.memberIds) {
      const member = this.connections?.getPlayer(memberId);
      if (member !== undefined) {
        this.connections?.deliver(member, { type: 'game:output', data: output });
      }
    }
  }

  // A session ending takes its player out of their group, which is what keeps
  // a group from listing somebody who is no longer in the world. leaveGroup's
  // notice without its first half: the leaver is not sent null, because their
  // session is over and there is no screen of theirs left to correct. The
  // manager has removed them before the members are told, so the group they
  // are sent no longer lists the leaver. A world hook that already took them
  // out answers not-grouped here, and there is nothing to do.
  private removeFromGroupOnDeparture(playerId: string): void {
    const result = this.groups.leave(playerId);

    switch (result.status) {
      case 'left':
        if (result.group !== undefined) {
          this.sendGroupToMembers(result.group);
        }
        return;

      case 'not-grouped':
        return;

      default: {
        const unhandled: never = result;
        this.logger.error('The group manager gave an unknown answer to a departure', {
          player: playerId,
          result: unhandled,
        });
        return;
      }
    }
  }

  // The manager's ids turned into what a client sees, names included, in the
  // snapshot's join order. Built fresh on every call and field by field, so
  // what one caller is handed shares nothing with what another is, nor with
  // what a transport is in the middle of sending. A member the engine cannot
  // find is not shown: there is no IPlayerPublic to show for them.
  private groupPublicOf(group: IGroupSnapshot): IGroupPublic {
    const members: IPlayerPublic[] = [];

    for (const memberId of group.memberIds) {
      const member = this.connections?.getPlayer(memberId);
      if (member !== undefined) {
        members.push(member.toPublic());
      }
    }

    return { id: group.id, leaderId: group.leaderId, members };
  }

  // Every member is sent the group, each a projection of their own for the
  // reason groupPublicOf gives.
  private sendGroupToMembers(group: IGroupSnapshot): void {
    for (const memberId of group.memberIds) {
      this.sendGroupUpdate(memberId, this.groupPublicOf(group));
    }
  }

  // To one player and quiet when they are not found, as sendTo is: a member
  // can be gone by the time the group they were in changes.
  private sendGroupUpdate(playerId: string, data: IGroupPublic | null): void {
    const player = this.connections?.getPlayer(playerId);
    if (player === undefined) {
      return;
    }

    this.connections?.deliver(player, { type: 'group:update', data });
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
// Anything below 1 is refused because setInterval reads it as "as soon as
// possible", which is a busy loop wearing the costume of a period; NaN is
// refused for the same reason, since it is what a delay that could not be parsed
// arrives as; and anything past the ceiling is refused because Node's own answer
// to it is a warning on stderr and a 1ms delay. All three are the same failure
// to a creator — a rate that is not a rate — so they get one message, and it
// carries the value they wrote and the range that would have been accepted.
function resolvePulseMs(configured: number | undefined, name: string): number {
  const pulseMs = configured ?? DEFAULT_PULSE_MS;

  if (!Number.isFinite(pulseMs) || pulseMs < 1 || pulseMs > MAX_PULSE_MS) {
    throw new Error(
      `Engine '${name}' was given a pulseMs of ${pulseMs}, which is not a rate it can ` +
        `beat at. Give it a number of milliseconds between 1 and ${MAX_PULSE_MS}, or leave it ` +
        `out for ${DEFAULT_PULSE_MS}.`,
    );
  }

  return pulseMs;
}

// Refused on resolvePulseMs' terms and for its reasons, against the same Node
// timer ceiling. A fraction below 1 is refused too rather than left for Node to
// round up, so that the range the message names is the range accepted.
function resolveValueFlushMs(configured: number | undefined, name: string): number {
  const valueFlushMs = configured ?? DEFAULT_VALUE_FLUSH_MS;

  if (!Number.isFinite(valueFlushMs) || valueFlushMs < 1 || valueFlushMs > MAX_PULSE_MS) {
    throw new Error(
      `Engine '${name}' was given a valueFlushMs of ${valueFlushMs}, which is not an interval ` +
        `it can save on. Give it a number of milliseconds between 1 and ${MAX_PULSE_MS}, or ` +
        `leave it out for ${DEFAULT_VALUE_FLUSH_MS}.`,
    );
  }

  return valueFlushMs;
}

// Refused on the same terms as the two above, for the same reason: a mistake in
// a file the creator can open. Zero is valid here where it is not for a rate,
// because it means no hold at all. isSafeInteger covers every other refusal at
// once — a fraction, NaN, an infinity and a number too large to count up to —
// and a count of pulses that is not a whole number names no pulse a hold could
// ever end on.
function resolveReconnectGracePulses(configured: number | undefined, name: string): number {
  const reconnectGracePulses = configured ?? 0;

  if (!Number.isSafeInteger(reconnectGracePulses) || reconnectGracePulses < 0) {
    throw new Error(
      `Engine '${name}' was given a reconnectGracePulses of ${reconnectGracePulses}, which is ` +
        `not a number of pulses it can hold a session for. Give it a whole number between 0 ` +
        `and ${Number.MAX_SAFE_INTEGER}, or leave it out for 0.`,
    );
  }

  return reconnectGracePulses;
}

// Refused on the same terms again. Both numbers are whole and at least 1: a
// window of no pulses never closes on anything, a fraction of one names no pulse
// it could end on, and an allowance of no commands is a game nobody can play —
// leaving the option out is how a creator asks for no limit, so there is no
// number that means it. Read as unknown underneath the type, because the entry
// point that builds the config may run as authored with nothing checking it, and
// something that is not an object at all is a mistake to refuse rather than a
// property read to throw from. One message whichever part is wrong, carrying the
// value as written and the range each number has to fall in.
// The creator's source runs type-stripped, so a value such as the string
// 'false' — truthy, and the opposite of what it says — would reach here
// unchecked. Refused at construction like every other bad option, rather than
// read as true and deleting players nobody meant to delete.
function resolveForgetPlayersOnLeave(configured: boolean | undefined, name: string): boolean {
  const value: unknown = configured ?? false;
  if (typeof value !== 'boolean') {
    throw new Error(
      `Engine '${name}' was given a forgetPlayersOnLeave of ${String(value)}, which is not ` +
        `true or false. Give it a boolean, or leave it out to keep players.`,
    );
  }
  return value;
}

// A count of players, so a whole number and at least one: a game that lets
// nobody in is a mistake rather than a setting, and a fraction or a string such
// as '100' — which the creator's type-stripped source would let through — is
// not a number of people. Refused at construction like every other bad option,
// rather than compared against at each join and found to admit everybody.
function resolveMaxPlayers(configured: number | undefined, name: string): number | undefined {
  if (configured === undefined) {
    return undefined;
  }

  const value: unknown = configured;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(
      `Engine '${name}' was given a maxPlayers of ${String(value)}, which is not a number of ` +
        `players it can hold. Give it a whole number between 1 and ${Number.MAX_SAFE_INTEGER}, ` +
        `or leave it out for no limit.`,
    );
  }

  return value;
}

function resolveCommandLimit(
  configured: CommandLimit | undefined,
  name: string,
): CommandLimit | undefined {
  if (configured === undefined) {
    return undefined;
  }

  const value: unknown = configured;
  const commands: unknown =
    typeof value === 'object' && value !== null ? Reflect.get(value, 'commands') : undefined;
  const perPulses: unknown =
    typeof value === 'object' && value !== null ? Reflect.get(value, 'perPulses') : undefined;

  if (
    typeof commands !== 'number' ||
    typeof perPulses !== 'number' ||
    !Number.isSafeInteger(commands) ||
    !Number.isSafeInteger(perPulses) ||
    commands < 1 ||
    perPulses < 1
  ) {
    const shown =
      typeof value === 'object' && value !== null
        ? `{ commands: ${String(commands)}, perPulses: ${String(perPulses)} }`
        : String(value);
    throw new Error(
      `Engine '${name}' was given a commandLimit of ${shown}, which is not a rate it can ` +
        `hold a session to. Give it a whole number of commands and a whole number of ` +
        `perPulses, each between 1 and ${Number.MAX_SAFE_INTEGER}, or leave it out for no limit.`,
    );
  }

  return Object.freeze({ commands, perPulses });
}

// A private copy of a list a world handed over, or undefined when it is refused.
// Typed unknown because world files run type-stripped, so the signature that
// promised an IStat[] has verified nothing by the time this runs.
//
// The try covers the whole walk, Array.isArray included, because that call
// throws on a revoked Proxy and every read after it can run a getter or a trap.
// A list that cannot be read is a list that is refused.
function toOwnStats(stats: unknown): IStat[] | undefined {
  try {
    if (!Array.isArray(stats)) {
      return undefined;
    }

    const entries: readonly unknown[] = stats;
    // Read once and checked, because on a Proxy this is an answer from a trap: a
    // NaN here would end the loop at once and turn a bad list into a valid empty
    // one, which clears whatever its target was showing.
    const length = entries.length;
    if (!Number.isSafeInteger(length) || length < 0) {
      return undefined;
    }

    const own: IStat[] = [];
    const ids = new Set<string>();
    // By index rather than for...of, which would run whatever iterator the
    // object carries. A hole reads as undefined and is refused as a non-object.
    for (let index = 0; index < length; index += 1) {
      const stat = toOwnStat(entries[index]);
      if (stat === undefined || ids.has(stat.id)) {
        return undefined;
      }

      ids.add(stat.id);
      own.push(stat);
    }

    return own;
  } catch {
    return undefined;
  }
}

// One entry, each field read exactly once into a local: what was checked is then
// what gets stored, even from a getter that answers differently on a second read.
// Built as a literal of the four fields and never spread, so nothing else a world
// left on the object can reach a client.
function toOwnStat(entry: unknown): IStat | undefined {
  if (typeof entry !== 'object' || entry === null) {
    return undefined;
  }

  const id: unknown = Reflect.get(entry, 'id');
  const label: unknown = Reflect.get(entry, 'label');
  const value: unknown = Reflect.get(entry, 'value');
  const max: unknown = Reflect.get(entry, 'max');

  if (typeof id !== 'string' || id.trim() === '') {
    return undefined;
  }
  if (typeof label !== 'string' || label.trim() === '') {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return undefined;
  }

  // -0 is a number a client would print with its sign on some paths and not on
  // others, and it means nothing a 0 does not.
  const stat: IStat = { id, label, value: value === 0 ? 0 : value };

  if (max !== undefined) {
    if (typeof max !== 'number' || !Number.isFinite(max) || max <= 0) {
      return undefined;
    }
    stat.max = max;
  }

  return stat;
}

// What a rejected close is worth putting in a log line. The engine's own copy of
// the two lines entity-hooks.ts uses on a hook that threw: what a transport
// rejects with is as unconstrained as what a creator's code throws, and an Error
// handed to the logger whole renders as an empty object.
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
