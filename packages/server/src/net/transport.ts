import type {
  CharacterStatsPayload,
  ChatMessage,
  GameOutput,
  IGroupPublic,
  IItemPublic,
  IRoomState,
  IStat,
  JoinRejection,
  PlayerNotification,
  WelcomePayload,
} from '@mudloom/shared';

import type { ILogger } from '../logging/logger.js';

// What the engine needs from a transport, and the whole of it. The engine
// declares this and is handed an implementation, exactly as it declares its
// stores and is handed one: whoever constructs the engine chooses the protocol,
// and the engine never learns which was chosen.
//
// Nothing here names the machinery under a connection, and that is the line
// this file draws. A transport built on a browser protocol, on a line-oriented
// TCP one, or on nothing at all under test implements the same declarations,
// and everything the engine says leaves as a ServerMessage.

// Everything the server says, as one closed union. The names are the ones this
// project already uses on the wire: they are its own protocol vocabulary rather
// than any library's, and keeping one vocabulary on both sides of the seam is
// what stops an implementation from growing a second set of names for the same
// things and drifting from the engine unnoticed.
//
// Closed is the point of it. A transport switches over `type`, and the compiler
// rejects a switch that misses a member, so the day another message is added
// nothing compiles until every transport has been taught to carry it. That is
// what makes "another protocol can be added" something the compiler checks
// rather than something documentation claims.
//
// The payload rides whole under `data`, in the shape @mudloom/shared already
// declares. Flattened, each member would be a second declaration of a contract
// that exists, free to go stale the moment the first one changes.
export type ServerMessage =
  | { type: 'game:welcome'; data: WelcomePayload }
  | { type: 'game:rejected'; data: JoinRejection }
  | { type: 'game:output'; data: GameOutput }
  | { type: 'room:chat'; data: ChatMessage }
  | { type: 'room:update'; data: IRoomState }
  // The whole inventory rather than what changed, which is room:update's rule
  // applied to what a player carries: a client that missed one of these is put
  // right by the next, instead of holding a list only a delta nobody kept could
  // correct. Sent to one player and never to a room — what somebody carries is
  // theirs to see, and the floor they took it from is what room:update reports.
  | { type: 'inventory:update'; data: IItemPublic[] }
  // The whole list on inventory:update's rule, so an empty one is a client told
  // to clear what it holds rather than a message with nothing to say. Sent to one
  // player and never to a room: these numbers are private to whoever they
  // describe, which is why they travel apart from the IPlayerPublic a room sees.
  | { type: 'player:stats'; data: IStat[] }
  // One character's whole list, on the same rule, but sent to everyone in its
  // room: what a world publishes about a character is public there. Apart from
  // room:update so that a value changing on every hit does not resend the room.
  | { type: 'character:stats'; data: CharacterStatsPayload }
  // The whole group on inventory:update's rule, so a client that missed one is
  // put right by the next. Sent to each member a change affects, one by one,
  // and never to a room: a group is spread over whatever rooms its members
  // stand in, and those rooms are full of people who are not in it. null is a
  // player in no group, which is what somebody who has just left is sent.
  | { type: 'group:update'; data: IGroupPublic | null }
  | { type: 'room:playerJoined'; data: PlayerNotification }
  | { type: 'room:playerLeft'; data: PlayerNotification }
  // The one member with no `data`, and the absence is the contract's rather
  // than a field forgotten here: @mudloom/shared declares 'game:ended' as a
  // signature that takes nothing, so anything invented under `data` would be a
  // payload no client is told to expect.
  | { type: 'game:ended' };

// Everything a client can say, once a transport has read it off the wire. A
// union rather than methods on a handler, for the reason the seam exists at
// all: a transport parses and delivers, and what a message means belongs to the
// session that receives it. Methods would put a share of that meaning into
// every implementation, where it would be written slightly differently each
// time.
//
// The types below say what a field is, never that it is usable: a username is
// text and nothing more is promised about it. Every rule about what makes a
// name acceptable is the session's, checked on its side, because the wire is
// where a client can send anything at all.
//
// No `protocol` on the join, and the absence is a decision rather than an
// oversight. That check answers one failure — a cached bundle in a browser
// outliving the deploy that changed the contract — which is a fact about how a
// page is delivered, not about a session. A transport with no cache to go stale
// has nothing to check, so the check belongs to the implementation that has the
// problem, which settles it before ever producing one of these.
export type ClientMessage =
  | { type: 'player:join'; username: string; resumeId?: string }
  | { type: 'player:command'; input: string };

// One live connection, as the engine sees it: somewhere to send, and a way to
// end it.
export interface IPlayerConnection {
  // For log lines, and for nothing else. Never a key: the session indexes by the
  // connection object itself, so two transports that both number their
  // connections from 1 can never collide, and each is free to make this whatever
  // reads best in its own logs.
  readonly id: string;

  // Hands one message over for delivery.
  //
  // (4) send() never throws, and after close() it does nothing. A delivery that
  // fails is the transport's to log and absorb: it costs that one connection,
  // never the caller and never the broadcast the caller was halfway through.
  // This is the containment in entities/entity-hooks.ts applied to the wire —
  // one participant's failure is not everybody's.
  //
  // (5) Order is preserved per connection. The engine sends a room's state and
  // then a line naming that room, and the order of those two is a promise it
  // already makes to whoever is reading them. Nothing is promised about order
  // between two different connections.
  send(message: ServerMessage): void;

  // Ends the connection.
  //
  // (3) close() flushes before it cuts: whatever was handed to send() reaches
  // the wire before the connection ends. In node:net that is the difference
  // between end() and destroy(), and it is what makes a goodbye followed by a
  // close a goodbye the player actually reads.
  //
  // (6) close() is idempotent. A second call does nothing at all, and in
  // particular produces no second disconnected().
  close(): void;
}

// What a health route reports. Vocabulary of the host rather than of the
// transport that happens to serve it today: the three numbers are the engine's,
// and where they are published is the transport's business. Read per request
// rather than held, because readiness flips when the world finishes loading and
// the counts change with every join. Counts and nothing else — no names, no
// paths, no configuration — because the probe is unauthenticated by design
// (§13.3).
export interface IHealthSnapshot {
  ready: boolean;
  players: number;
  rooms: number;
}

// What start() hands the transport, and the answer to the question the
// inversion opens: the transport is constructed outside the engine, so where do
// the handlers, the logger and the health numbers come from? They are the
// engine's, so the engine supplies them at the moment it starts one.
export interface ITransportHost {
  // A message that arrived and parsed, delivered as it stands. Whether the
  // sender is a player at all is the host's question, not the transport's.
  received(connection: IPlayerConnection, message: ClientMessage): void;

  // There is deliberately no connected(). The session does nothing when a
  // connection opens — it learns of one when a join arrives — and a method that
  // nothing reads is a method that grows a caller nobody meant to write.
  //
  // (1) The close always arrives. Every connection that dies ends here exactly
  // once, whatever ended it: the client dropped, the transport stopped, or the
  // engine called close(). This is the session's only notice of the death, and
  // what happens to the player starts here: either the teardown runs now — the
  // player unindexed, their room told, their name released — or the session is
  // held for a reconnection and that teardown runs when the hold ends. A
  // transport that closed a connection quietly would get neither, and leave a
  // player indexed forever, holding a name nobody can use again.
  //
  // (2) A connection the host never heard of is ordinary here, not an error.
  // Two cases produce one: a connection that opened, said nothing and died, and
  // a reconnection, which drops the old connection from the index before
  // closing it — that order being what stops the reconnection from tearing down
  // the session it came to rescue.
  //
  // Whether this arrives synchronously inside close() or on a later turn is the
  // transport's own business, and nothing on this side assumes either.
  disconnected(connection: IPlayerConnection): void;

  // The engine's logger, handed over rather than chosen: a transport that
  // picked its own would write to the stream the caller had deliberately
  // silenced.
  logger: ILogger;

  // A provider and not a value, because the answer changes while the process
  // runs. A transport that speaks HTTP serves it on a route; one with nowhere
  // to publish it simply never asks.
  health(): IHealthSnapshot;
}

// The implementation the engine is handed. Two calls, and neither takes a port:
// a port belongs to whoever has one, and is a construction option of the
// transport that has it. The engine has none and knows of none.
export interface ITransport {
  // Resolves once the transport can accept connections, and rejects when it
  // cannot — an address already in use being the case that matters. A caller
  // holding a resolved promise is entitled to assume a client can arrive.
  start(host: ITransportHost): Promise<void>;

  // Resolves once every connection is closed and nothing is still listening.
  // Safe on a transport that never started, so a startup that failed halfway
  // unwinds through the same path a running one does. Each connection it closes
  // on the way out reaches the host's disconnected(), by (1).
  stop(): Promise<void>;
}
