import { useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent } from 'react';

// Mirrors the server's own limit (packages/server/src/net/ConnectionHandler.ts),
// as LoginScreen mirrors the one on a username and for its reason: the player
// should not need a round trip to learn the line is too long. Counted in UTF-16
// code units on both ends. It is convenience, not the rule: the server checks
// again, and its answer is the one that counts.
const MAX_COMMAND_LENGTH = 2048;

export interface CommandInputProps {
  onCommand: (input: string) => void;
  // While the socket is down. The line is still readable, so a player can
  // finish typing, but sending would drop the command on the floor with no
  // sign that it went nowhere.
  disabled?: boolean;
}

// The line a player types into, at the foot of the log.
export function CommandInput({ onCommand, disabled = false }: CommandInputProps) {
  const [draft, setDraft] = useState('');
  // Newest first, so history[0] is the last thing sent.
  const [history, setHistory] = useState<readonly string[]>([]);
  // How far back the player has walked. -1 is the live draft, not history.
  const [cursor, setCursor] = useState(-1);
  // What was being typed before they started walking backwards, so coming back
  // to the present returns the half-written line rather than an empty box.
  const heldDraft = useRef('');

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();

    const input = draft.trim();
    // The parser already answers a blank line with silence, but sending one
    // costs a round trip to be told nothing.
    if (input === '') {
      return;
    }

    // A command repeated does not earn a second entry: pressing Up through ten
    // copies of the same word is the history being unhelpful.
    setHistory((previous) => (previous[0] === input ? previous : [input, ...previous]));
    setCursor(-1);
    heldDraft.current = '';
    setDraft('');
    onCommand(input);
  }

  function recall(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') {
      return;
    }
    if (history.length === 0) {
      return;
    }

    // Otherwise the caret jumps to one end of the line on every press, which
    // fights the player editing what they just recalled.
    event.preventDefault();

    if (event.key === 'ArrowUp') {
      if (cursor === -1) {
        heldDraft.current = draft;
      }
      const next = Math.min(cursor + 1, history.length - 1);
      setCursor(next);
      setDraft(history[next] ?? '');
      return;
    }

    const next = cursor - 1;
    if (next < 0) {
      setCursor(-1);
      setDraft(heldDraft.current);
      return;
    }
    setCursor(next);
    setDraft(history[next] ?? '');
  }

  return (
    <form className="command-input" onSubmit={submit}>
      <span className="command-input-prompt" aria-hidden="true">
        &gt;
      </span>
      <label className="command-input-label" htmlFor="command-input-field">
        Command
      </label>
      <input
        id="command-input-field"
        className="command-input-field"
        type="text"
        autoComplete="off"
        autoFocus
        placeholder="look · say hello · help"
        maxLength={MAX_COMMAND_LENGTH}
        value={draft}
        disabled={disabled}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={recall}
      />
      <button type="submit" className="command-input-send" disabled={disabled}>
        Send
        <span className="command-input-send-glyph" aria-hidden="true">↵</span>
      </button>
    </form>
  );
}
