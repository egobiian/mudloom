import { useCallback, useEffect, useRef, useState } from 'react';

import type {
  CharacterStatsPayload,
  ChatMessage,
  GameOutput,
  IEnemyPublic,
  IGroupPublic,
  IItemPublic,
  INPCPublic,
  IPlayerPublic,
  IRoomState,
  IStat,
  JoinRejection,
  PlayerNotification,
  WelcomePayload,
} from '@mudloom/shared';
import { PROTOCOL_VERSION } from '@mudloom/shared';

import { CharacterPanel } from './components/CharacterPanel.js';
import { ChatLog, arrivalEntry, chatEntry, departureEntry, locationEntry, outputEntry } from './components/ChatLog.js';
import type { LogEntry } from './components/ChatLog.js';
import { CommandInput } from './components/CommandInput.js';
import { GameLayout } from './components/GameLayout.js';
import { GroupPanel } from './components/GroupPanel.js';
import { Header } from './components/Header.js';
import { Inventory } from './components/Inventory.js';
import { describeRejection, LoginScreen } from './components/LoginScreen.js';
import { directionOf, Minimap, placeRoom } from './components/Minimap.js';
import type { VisitedRoom } from './components/Minimap.js';
import { RoomPanel } from './components/RoomPanel.js';
import { Sidebar } from './components/Sidebar.js';
import { useSocket } from './hooks/useSocket.js';

// A copy of the character with its stats replaced. Overloaded so that each of
// the room's two lists gets its own type back.
function withStats(character: INPCPublic, stats: IStat[]): INPCPublic;
function withStats(character: IEnemyPublic, stats: IStat[]): IEnemyPublic;
function withStats(
  character: INPCPublic | IEnemyPublic,
  stats: IStat[],
): INPCPublic | IEnemyPublic {
  const next = { ...character };
  if (stats.length > 0) {
    next.stats = stats;
  } else {
    delete next.stats;
  }
  return next;
}

export default function App() {
  const { socket, connected } = useSocket();

  const [playerId, setPlayerId] = useState<string | undefined>(undefined);
  const [room, setRoom] = useState<IRoomState | undefined>(undefined);
  // Authoritative and replacing, the same rule room:update follows for a
  // room: inventory:update carries the player's whole inventory every time,
  // so this is set from it outright rather than patched. Nothing here needs
  // persisting for a reconnection — the server sends it again behind every
  // game:welcome.
  const [inventory, setInventory] = useState<IItemPublic[]>([]);
  // The same rule once more, for the player's stats: player:stats carries the
  // whole list, set outright, and arrives behind every game:welcome even when
  // it is empty.
  const [stats, setStats] = useState<IStat[]>([]);
  // The same rule again, for the player's group: group:update carries the
  // whole group, or null when the player has none, and is set outright. It
  // also arrives behind every game:welcome, so a reconnection recovers it with
  // nothing remembered here.
  const [group, setGroup] = useState<IGroupPublic | null>(null);
  const [entries, setEntries] = useState<readonly LogEntry[]>([]);
  const [visited, setVisited] = useState<ReadonlyMap<string, VisitedRoom>>(new Map());
  const [rejection, setRejection] = useState<string | undefined>(undefined);

  // The name a reconnection sends again, and the id the welcome behind it is
  // checked against to tell the same character from a new one. A ref and not
  // state: it is read inside socket handlers to decide what to do, and it never
  // decides what renders.
  const sessionRef = useRef<{ username: string; playerId: string } | undefined>(undefined);
  // Set by game:ended and read by the disconnect that follows it, since the
  // server closes the socket right after sending that event. socket.io still
  // only hands the disconnect handler its own reason string, and this is what
  // stands in its place — true for an announced ending, false for anything
  // else a transport can do to the connection.
  const endedRef = useRef(false);
  // The name behind whichever join is in flight, so the welcome can be paired
  // with it. Set immediately before every emit, manual or automatic.
  const pendingNameRef = useRef<string | undefined>(undefined);
  // The direction of the last step asked for, so the room that comes back can
  // be placed on the map relative to the one just left. Cleared as it is used:
  // a stale direction would place the next room in the wrong square.
  const pendingDirectionRef = useRef<string | undefined>(undefined);
  const currentRoomIdRef = useRef<string | undefined>(undefined);
  // The name of the room just arrived in, held only until the next
  // game:output. The engine sends a walked move's room:update and then, right
  // behind it on the same connection, the destination's name as a plain
  // narrative line; this is what lets handleOutput tell that one line from
  // any other narrative.
  const arrivedAtRef = useRef<string | undefined>(undefined);
  // The exits of the room the player is currently standing in, so sendCommand
  // can read a direction the way the engine does — against those names first —
  // without depending on room and being rebuilt on every arrival.
  const currentExitsRef = useRef<readonly string[]>([]);

  const append = useCallback((entry: LogEntry): void => {
    setEntries((previous) => [...previous, entry]);
  }, []);

  // Local only: it empties what is on screen and tells the server nothing.
  // Room, inventory, stats, group and the map are not part of the log.
  const clearLog = useCallback((): void => {
    setEntries([]);
  }, []);

  const sendCommand = useCallback(
    (input: string): void => {
      const direction = directionOf(input, currentExitsRef.current);
      if (direction !== undefined) {
        pendingDirectionRef.current = direction;
      }
      socket.emit('player:command', { input });
    },
    [socket],
  );

  const join = useCallback(
    (username: string): void => {
      setRejection(undefined);
      pendingNameRef.current = username;
      socket.emit('player:join', { username, protocol: PROTOCOL_VERSION });
    },
    [socket],
  );

  useEffect(() => {
    // Where a room goes on the map. The placement itself is pure and lives in
    // Minimap; this only supplies what it cannot know — which room was left and
    // which way — and clears the pending step so a stale direction cannot place
    // the room after next in the wrong square.
    const remember = (next: IRoomState): void => {
      const from = currentRoomIdRef.current;
      const direction = pendingDirectionRef.current;
      pendingDirectionRef.current = undefined;
      // Only a change of room arms the waypoint check in handleOutput: a
      // room:update for the room already held, or a reconnection resuming in
      // it, must not.
      if (next.id !== from) {
        arrivedAtRef.current = next.name;
      }
      currentRoomIdRef.current = next.id;
      currentExitsRef.current = next.exits;
      setVisited((previous) => placeRoom(previous, next, from, direction));
    };

    // Everything that described a session, dropped at once: when the server
    // ends it, when a reconnection is refused, and when the character that
    // comes back is not the one that was on screen. sessionRef above all: left
    // behind, the next reconnection would quietly sign the player back in and
    // the Disconnect button would do nothing.
    const resetSession = (): void => {
      sessionRef.current = undefined;
      pendingNameRef.current = undefined;
      pendingDirectionRef.current = undefined;
      currentRoomIdRef.current = undefined;
      arrivedAtRef.current = undefined;
      currentExitsRef.current = [];
      setPlayerId(undefined);
      setRoom(undefined);
      setInventory([]);
      setStats([]);
      setGroup(null);
      setEntries([]);
      setVisited(new Map());
      setRejection(undefined);
    };

    const handleWelcome = (payload: WelcomePayload): void => {
      // A reconnection that came back as a different player: the previous
      // session ended while the socket was away, so this is a new character
      // under the same name, and the log and map of the old one are not its.
      const previous = sessionRef.current;
      if (previous !== undefined && previous.playerId !== payload.playerId) {
        const pending = pendingNameRef.current;
        resetSession();
        pendingNameRef.current = pending;
      }

      const name = pendingNameRef.current;
      if (name !== undefined) {
        sessionRef.current = { username: name, playerId: payload.playerId };
      }

      setRejection(undefined);
      setPlayerId(payload.playerId);
      setRoom(payload.room);
      remember(payload.room);
      append(outputEntry({ type: 'system', content: payload.message }));
    };

    // A refusal while a session is on screen can only answer the automatic
    // join behind a reconnection, and leaving the game screen up would strand
    // the player in front of a session that is no longer theirs. So it goes
    // back to the login screen, with the refusal said there.
    const handleRejected = (data: JoinRejection): void => {
      const rejoining = sessionRef.current !== undefined;
      if (rejoining) {
        resetSession();
      }
      setRejection(
        rejoining && data.reason === 'name-taken'
          ? 'The connection dropped, and the server has not seen the old one close yet. Try again in a moment.'
          : describeRejection(data),
      );
    };

    // socket.io fires this for the first connection and for every reconnection
    // after it, and the two are told apart by whether a session exists. On a
    // reconnection the name is sent again: a server holding the dropped session
    // gives it back, one that already ended it starts a new character under the
    // name (handleWelcome), and one that has not yet seen the old connection
    // close answers name-taken (handleRejected).
    const handleConnect = (): void => {
      const session = sessionRef.current;
      if (session === undefined) {
        return;
      }
      pendingNameRef.current = session.username;
      socket.emit('player:join', { username: session.username, protocol: PROTOCOL_VERSION });
    };

    // The server sends this and only then closes the socket, in that order and
    // guaranteed to arrive in that order — so by the time the close reaches
    // handleDisconnect below, this has already had the chance to say the
    // ending was announced rather than leaving it to guess from the close
    // itself.
    const handleEnded = (): void => {
      endedRef.current = true;
      resetSession();
    };

    // This fires for a dropped network exactly as it does for the close that
    // follows game:ended, and acting on every one of them would be wrong:
    // socket.io comes back from a dropped network on its own, and calling
    // connect() into that would fight its own reconnection rather than help
    // it — handleConnect above is what reclaims the character once socket.io
    // settles it. useSocket tearing down its own socket on unmount fires this
    // too, including the extra time Strict Mode replays it, and the same
    // reasoning leaves that alone as well.
    //
    // endedRef is what tells a server-ordered close apart from the rest,
    // because the reason string socket.io hands this handler is one
    // library's word for that close and a second transport never produces
    // it — the server says the ending outright instead, and game:ended is
    // read before this fires.
    const handleDisconnect = (): void => {
      if (!endedRef.current) {
        return;
      }
      endedRef.current = false;

      // Reopened by hand, because socket.io will not: a server-ordered close
      // is taken as final. Without this the login screen would come back
      // with its button disabled and nothing to wait for.
      socket.connect();
    };

    // Only the output immediately after an arrival can be the engine's
    // announcement of the room, so the pending name is spent on the first one
    // whether it matches or not. That leaves a teleport's own text, and a later
    // `look` that merely starts with the room's name, as ordinary narrative.
    // This is an inference from state and order, not a parse of what the
    // server said.
    const handleOutput = (output: GameOutput): void => {
      const arrivedAt = arrivedAtRef.current;
      arrivedAtRef.current = undefined;
      if (
        arrivedAt !== undefined &&
        output.type === 'narrative' &&
        output.from === undefined &&
        output.content === arrivedAt
      ) {
        append(locationEntry(arrivedAt));
        return;
      }
      append(outputEntry(output));
    };

    const handleChat = (chat: ChatMessage): void => {
      append(chatEntry(chat));
    };

    // room:update is authoritative: the list it carries replaces the one held
    // rather than merging into it (§6.3).
    const handleRoomUpdate = (next: IRoomState): void => {
      setRoom(next);
      remember(next);
    };

    // The same rule as room:update, for the other list the server owns: the
    // whole inventory replaces what is held, never merged into it. Arrives
    // after every take or drop, and immediately behind every game:welcome —
    // which is the entire mechanism a reconnection needs to recover this
    // panel, with nothing for the client to remember on its own.
    const handleInventory = (items: IItemPublic[]): void => {
      setInventory(items);
    };

    // Replaces the list held, never merged into it: a stat the world no longer
    // publishes has to disappear from the panel, and only a replacement can
    // say so.
    const handleStats = (next: IStat[]): void => {
      setStats(next);
    };

    // Replaces the group held, never merged into it: a member who left has to
    // disappear and a new leader has to take the mark, and only the whole group
    // can say so. Members stay in the order the server sent them.
    const handleGroup = (next: IGroupPublic | null): void => {
      setGroup(next);
    };

    // Patches one character's stats in the room held. Searched in both lists
    // by id, since the payload does not say which kind it is. An empty list
    // drops the key rather than storing [], because absent is how the contract
    // says "none". Nobody held, or nobody matching (a late message for someone
    // who has already left), returns the same state so React skips the render.
    const handleCharacterStats = (payload: CharacterStatsPayload): void => {
      setRoom((previous) => {
        if (previous === undefined) {
          return previous;
        }
        const isNpc = previous.npcs.some((npc) => npc.id === payload.characterId);
        const isEnemy = previous.enemies.some((enemy) => enemy.id === payload.characterId);
        if (!isNpc && !isEnemy) {
          return previous;
        }
        return {
          ...previous,
          npcs: previous.npcs.map((npc) =>
            npc.id === payload.characterId ? withStats(npc, payload.stats) : npc,
          ),
          enemies: previous.enemies.map((enemy) =>
            enemy.id === payload.characterId ? withStats(enemy, payload.stats) : enemy,
          ),
        };
      });
    };

    // The other half of §6.3: everybody who did not move patches their own
    // occupant list from a notification. The same notification also becomes a
    // log line, built in ChatLog rather than here — turning it into a sentence
    // is presentation, and this hook only routes events to state.
    const patchPlayers = (change: (players: IPlayerPublic[]) => IPlayerPublic[]) => {
      setRoom((previous) =>
        previous === undefined ? previous : { ...previous, players: change([...previous.players]) },
      );
    };

    const handleJoined = (notification: PlayerNotification): void => {
      patchPlayers((players) =>
        players.some((player) => player.id === notification.player.id)
          ? players
          : [...players, notification.player],
      );
      append(arrivalEntry(notification));
    };

    const handleLeft = (notification: PlayerNotification): void => {
      patchPlayers((players) => players.filter((player) => player.id !== notification.player.id));
      append(departureEntry(notification));
    };

    socket.on('connect', handleConnect);
    socket.on('disconnect', handleDisconnect);
    socket.on('game:ended', handleEnded);
    socket.on('game:welcome', handleWelcome);
    socket.on('game:rejected', handleRejected);
    socket.on('game:output', handleOutput);
    socket.on('room:chat', handleChat);
    socket.on('room:update', handleRoomUpdate);
    socket.on('inventory:update', handleInventory);
    socket.on('player:stats', handleStats);
    socket.on('group:update', handleGroup);
    socket.on('character:stats', handleCharacterStats);
    socket.on('room:playerJoined', handleJoined);
    socket.on('room:playerLeft', handleLeft);

    return () => {
      socket.off('connect', handleConnect);
      socket.off('disconnect', handleDisconnect);
      socket.off('game:ended', handleEnded);
      socket.off('game:welcome', handleWelcome);
      socket.off('game:rejected', handleRejected);
      socket.off('game:output', handleOutput);
      socket.off('room:chat', handleChat);
      socket.off('room:update', handleRoomUpdate);
      socket.off('inventory:update', handleInventory);
      socket.off('player:stats', handleStats);
      socket.off('group:update', handleGroup);
      socket.off('character:stats', handleCharacterStats);
      socket.off('room:playerJoined', handleJoined);
      socket.off('room:playerLeft', handleLeft);
    };
  }, [socket, append]);

  if (playerId === undefined || room === undefined) {
    return <LoginScreen onSubmit={join} ready={connected} {...(rejection !== undefined ? { error: rejection } : {})} />;
  }

  // The welcome's room already lists the player who just joined — the server
  // indexes and places them before it builds that state — so the fallback is
  // here to satisfy the type rather than to cover a case that happens.
  const me = room.players.find((player) => player.id === playerId) ?? {
    id: playerId,
    username: sessionRef.current?.username ?? 'You',
  };

  return (
    <GameLayout
      header={<Header onCommand={sendCommand} connected={connected} />}
      left={
        <>
          <CharacterPanel player={me} stats={stats} />
          <GroupPanel group={group} playerId={playerId} />
          <Inventory items={inventory} onCommand={sendCommand} />
        </>
      }
      centre={
        <>
          <RoomPanel room={room} onCommand={sendCommand} />
          <ChatLog entries={entries} roomName={room.name} onClear={clearLog} />
          <CommandInput onCommand={sendCommand} disabled={!connected} />
        </>
      }
      right={
        <>
          <Minimap
            visited={visited}
            currentRoomId={room.id}
            currentExits={room.exits}
            onCommand={sendCommand}
          />
          <Sidebar room={room} playerId={playerId} onCommand={sendCommand} />
        </>
      }
    />
  );
}
