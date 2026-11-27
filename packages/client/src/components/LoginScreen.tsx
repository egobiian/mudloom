import { useState } from 'react';
import type { FormEvent } from 'react';

import type { JoinRejection } from '@mudloom/shared';

// Mirrors the server's own limit (packages/server/src/net/ConnectionHandler.ts)
// so the player is not made to wait on a round trip to learn something the
// client could already tell them. It is convenience, not the rule: the server
// checks again, and its answer is the one that counts.
const MAX_USERNAME_LENGTH = 20;

// Every JoinRejection reason is a different situation for the player, so each
// gets its own sentence rather than one generic "join failed". It sits with the
// screen that shows it rather than with the socket that receives it: turning a
// refusal into a sentence is presentation, and this is where login presentation
// lives.
export function describeRejection(rejection: JoinRejection): string {
  switch (rejection.reason) {
    case 'name-taken':
      return 'That name is already in use. Try another.';
    case 'invalid-name':
      // The server already names the rule that was broken; a second wording
      // here would drift from it the first time that rule changes.
      return rejection.detail;
    case 'stale-client':
      return `This page is out of date and needs a reload (the server expects protocol ${rejection.expected}).`;
    case 'not-ready':
      return 'The world is still loading. Try again in a moment.';
    case 'full':
      return 'The game is full. Try again in a little while.';
  }
}

export interface LoginScreenProps {
  onSubmit: (username: string) => void;
  // Whatever the server last refused this player with, already a sentence —
  // App reads the event off the wire and runs it through describeRejection
  // above, so this screen never touches a socket.
  error?: string;
  // False while the socket is down, so the button does not invite a join that
  // has nowhere to go.
  ready: boolean;
}

// The way in. A name, and whatever the server had to say about the last one.
export function LoginScreen({ onSubmit, error, ready }: LoginScreenProps) {
  const [username, setUsername] = useState('');
  const [localError, setLocalError] = useState<string | undefined>(undefined);

  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();

    const trimmed = username.trim();
    if (trimmed === '') {
      setLocalError('Enter a username.');
      return;
    }

    setLocalError(undefined);
    onSubmit(trimmed);
  }

  // The client's own complaint wins while it stands, because it is about what
  // is in the box right now; the server's is about a name already sent.
  const message = localError ?? error;

  return (
    <div className="login-screen">
      <form className="login-panel" onSubmit={handleSubmit}>
        <div className="login-logo">
          <span className="login-logo-mud">Mud</span>
          <span className="login-logo-loom">loom</span>
        </div>
        <div className="login-field">
          <label htmlFor="login-username" className="login-label">
            Username
          </label>
          <input
            id="login-username"
            className="login-input"
            type="text"
            autoComplete="off"
            autoFocus
            maxLength={MAX_USERNAME_LENGTH}
            value={username}
            onChange={(event) => {
              setUsername(event.target.value);
              setLocalError(undefined);
            }}
          />
        </div>
        {message !== undefined ? (
          <p className="login-error" role="alert">
            {message}
          </p>
        ) : null}
        <button type="submit" className="login-submit" disabled={!ready}>
          {ready ? 'Enter' : 'Connecting…'}
        </button>
      </form>
    </div>
  );
}
