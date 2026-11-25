import { useEffect, useRef } from 'react';

import type { ChatMessage, GameOutput, PlayerNotification } from '@mudloom/shared';

// The log holds five shapes that arrive on different events: GameOutput, which
// the engine and the world send; ChatMessage, which is somebody speaking; and
// PlayerNotification, which arrives twice over — once for the room a player
// walks into and once for the room they left. Arrival and departure are kept
// as two kinds rather than one holding a nested flag, because classOf below
// maps a kind straight to a class, and a nested discriminant would make that
// mapping reach one level deeper for no gain.
//
// The discriminant is never written by a caller. Every entry is built by one
// of the four functions below, so there is no literal anywhere for somebody to
// build with the wrong `kind`, and no id for two entries to share.
export type LogEntry =
  | { kind: 'output'; id: number; at: number; output: GameOutput }
  | { kind: 'chat'; id: number; chat: ChatMessage }
  | { kind: 'arrival'; id: number; at: number; notification: PlayerNotification }
  | { kind: 'departure'; id: number; at: number; notification: PlayerNotification }
  | { kind: 'location'; id: number; at: number; roomName: string };

// A counter and not a timestamp: two messages can land in the same millisecond,
// and React needs the key to be unique rather than merely plausible.
let nextId = 0;

// Stamped on arrival, because GameOutput carries no time of its own — the
// engine sends what it has to say and the client is what notices when.
export function outputEntry(output: GameOutput): LogEntry {
  nextId += 1;
  return { kind: 'output', id: nextId, at: Date.now(), output };
}

// A ChatMessage brings its own timestamp, set by whoever spoke, so it is kept
// rather than replaced: when the words happened is the speaker's to say.
export function chatEntry(chat: ChatMessage): LogEntry {
  nextId += 1;
  return { kind: 'chat', id: nextId, chat };
}

// room:playerJoined fires both for a login and for a step through an exit, and
// the two are told apart by origin rather than by a second event: a login has
// no room to have walked out of, so the field is absent rather than standing
// in for one that failed to load.
export function arrivalEntry(notification: PlayerNotification): LogEntry {
  nextId += 1;
  return { kind: 'arrival', id: nextId, at: Date.now(), notification };
}

// The same reasoning in reverse: destination is absent exactly when the
// player disconnected rather than stepped into another room.
export function departureEntry(notification: PlayerNotification): LogEntry {
  nextId += 1;
  return { kind: 'departure', id: nextId, at: Date.now(), notification };
}

// A waypoint: the player is somewhere new. Built from a room name the client
// already holds, never from parsing server text, and only ever appended when
// the room itself changed (see App), so it marks where the text below it
// happened.
export function locationEntry(roomName: string): LogEntry {
  nextId += 1;
  return { kind: 'location', id: nextId, at: Date.now(), roomName };
}

// Four sentences, not two: origin/destination being absent is a different
// event from a room name that failed to arrive, so the short form is not a
// fallback — it is what a login or a disconnect actually looks like. The
// wording matches §13.2 of the architecture document.
function describeArrival(notification: PlayerNotification): string {
  return notification.origin !== undefined
    ? `${notification.player.username} has arrived from ${notification.origin}.`
    : `${notification.player.username} has arrived.`;
}

function describeDeparture(notification: PlayerNotification): string {
  return notification.destination !== undefined
    ? `${notification.player.username} has left towards ${notification.destination}.`
    : `${notification.player.username} has left.`;
}

export interface ChatLogProps {
  entries: readonly LogEntry[];
  // Printed at the top right of the log, beside the section label.
  roomName?: string;
  // Asked for by the Clear button. What clearing means is App's decision; the
  // log holds no state of its own to empty.
  onClear: () => void;
}

// Built by hand rather than through Intl, so the column is the same width on
// every machine: a locale that formats the hour differently would push the text
// out of the fixed time column the stylesheet sets.
function formatTime(at: number): string {
  const date = new Date(at);
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  const seconds = String(date.getSeconds()).padStart(2, '0');
  return `${hours}:${minutes}:${seconds}`;
}

// One class per kind of line, and the stylesheet maps class to colour. The six
// OutputType values each get their own, and combat is deliberately not the same
// as narrative: a player scanning a busy log has to be able to find the moment
// something turned on them without reading the words first. Arrival and
// departure get one each too, apart from those seven and from one another.
function classOf(entry: LogEntry): string {
  switch (entry.kind) {
    case 'chat':
      return 'log-line-chat';
    case 'output':
      return `log-line-${entry.output.type}`;
    case 'arrival':
      return 'log-line-arrival';
    case 'departure':
      return 'log-line-departure';
    case 'location':
      return 'log-line-location';
  }
}

// The scrolling record of everything the player has been told.
//
// Every string below is player-supplied or world-authored — usernames, chat,
// an error quoting what somebody typed. React escapes what it interpolates, so
// this stays plain text simply by never reaching for dangerouslySetInnerHTML.
// That is the rule (§6.3), not a habit: a username is otherwise an injection
// site, which is why GameOutput.content is specified as text and never markup.
export function ChatLog({ entries, roomName, onClear }: ChatLogProps) {
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const body = bodyRef.current;
    if (body !== null) {
      // After the DOM has been written, which is what makes scrollHeight the
      // height including the message that just arrived.
      body.scrollTop = body.scrollHeight;
    }
  }, [entries]);

  return (
    <div className="log">
      <div className="log-header">
        <span className="section-label">Log</span>
        <div className="log-header-actions">
          {roomName !== undefined ? <span className="log-header-room">{roomName}</span> : null}
          <button
            type="button"
            className="log-clear"
            aria-label="Clear the log"
            disabled={entries.length === 0}
            onClick={onClear}
          >
            Clear
          </button>
        </div>
      </div>

      <div className="log-body" ref={bodyRef}>
        {entries.map((entry) => (
          <div key={entry.id} className={`log-line ${classOf(entry)}`}>
            <span className="log-time">
              {formatTime(entry.kind === 'chat' ? entry.chat.timestamp : entry.at)}
            </span>
            <span className="log-text">
              {entry.kind === 'chat' ? (
                <>
                  <span className="log-from">{entry.chat.from}</span>
                  {entry.chat.message}
                </>
              ) : entry.kind === 'output' ? (
                <>
                  {entry.output.from !== undefined ? (
                    <span className="log-from">{entry.output.from}</span>
                  ) : null}
                  {entry.output.content}
                </>
              ) : entry.kind === 'location' ? (
                <>
                  <span className="log-glyph" aria-hidden="true">
                    ›
                  </span>
                  {entry.roomName}
                </>
              ) : entry.kind === 'arrival' ? (
                <>
                  <span className="log-glyph" aria-hidden="true">
                    ↑
                  </span>
                  {describeArrival(entry.notification)}
                </>
              ) : (
                <>
                  <span className="log-glyph" aria-hidden="true">
                    ↓
                  </span>
                  {describeDeparture(entry.notification)}
                </>
              )}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
