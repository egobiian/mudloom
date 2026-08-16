import { useEffect, useRef } from 'react';

import type { ChatMessage, GameOutput } from '@mudloom/shared';

// The log holds two shapes that arrive on different events: GameOutput, which
// the engine and the world send, and ChatMessage, which is somebody speaking.
// They are kept apart rather than flattened into one string, because a chat
// line has a speaker the renderer sets apart and an output line has a type that
// decides its colour — and a flattened string could carry neither.
//
// The discriminant is never written by a caller. Both entries are built by the
// two functions below, so there is no literal anywhere for somebody to build
// with the wrong `kind`, and no id for two entries to share.
export type LogEntry =
  | { kind: 'output'; id: number; at: number; output: GameOutput }
  | { kind: 'chat'; id: number; chat: ChatMessage };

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

export interface ChatLogProps {
  entries: readonly LogEntry[];
  // Printed at the top right of the log, beside the section label.
  roomName?: string;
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
// something turned on them without reading the words first.
function classOf(entry: LogEntry): string {
  return entry.kind === 'chat' ? 'log-line-chat' : `log-line-${entry.output.type}`;
}

// The scrolling record of everything the player has been told.
//
// Every string below is player-supplied or world-authored — usernames, chat,
// an error quoting what somebody typed. React escapes what it interpolates, so
// this stays plain text simply by never reaching for dangerouslySetInnerHTML.
// That is the rule (§6.3), not a habit: a username is otherwise an injection
// site, which is why GameOutput.content is specified as text and never markup.
export function ChatLog({ entries, roomName }: ChatLogProps) {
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
        {roomName !== undefined ? <span className="log-header-room">{roomName}</span> : null}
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
              ) : (
                <>
                  {entry.output.from !== undefined ? (
                    <span className="log-from">{entry.output.from}</span>
                  ) : null}
                  {entry.output.content}
                </>
              )}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
