import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';

import type { JoinRejection, WelcomePayload } from '@mudloom/shared';
import { PROTOCOL_VERSION } from '@mudloom/shared';

import { useSocket } from '../hooks/useSocket.js';

// Mirrors the server's own limit (packages/server/src/net/ConnectionHandler.ts)
// so the player is not made to wait on a round trip to learn something the
// client could already tell them. It is convenience, not the rule: the server
// checks again, and its answer is the one that counts.
const MAX_USERNAME_LENGTH = 20;

export interface LoginScreenProps {
  // Called with the payload of every game:welcome this screen receives,
  // fresh join or resumed session alike. What happens next — hiding this
  // screen and rendering GameLayout — is Task 5.6's decision, not this
  // component's; its own job ends at reporting that a session now exists.
  onWelcome?: (payload: WelcomePayload) => void;
}

// The session a previous join established, kept only to answer a
// reconnection with resumeId instead of a name the server now sees as taken.
//
// It lives here, in LoginScreen, as a ref rather than as state lifted into
// App.tsx, for two reasons. First, App.tsx is not a stateful component until
// Task 5.6, so there is nowhere else to put it yet. Second, even once App
// exists, this value is read from a socket event handler and used only to
// decide what to emit — it never decides what this component renders, which
// is exactly the case a ref fits and a state variable would not (a change to
// it should not, by itself, cause a re-render). When 5.6 lifts the socket
// itself up into App, this ref lifts with it unchanged: the seam is the
// socket, not this piece of state.
interface ISession {
  username: string;
  playerId: string;
}

// Every JoinRejection reason is a different situation for the player, so
// each gets its own sentence rather than one generic "join failed".
function describeRejection(rejection: JoinRejection): string {
  switch (rejection.reason) {
    case 'name-taken':
      return 'That name is already in use. Try another.';
    case 'invalid-name':
      // The server already names the rule that was broken; inventing a
      // second wording here would drift from it the first time that rule
      // changes.
      return rejection.detail;
    case 'stale-client':
      // No name fixes this, so the message asks for a reload rather than
      // another attempt.
      return `This page is out of date and needs a reload (server expects protocol ${rejection.expected}).`;
  }
}

export function LoginScreen({ onWelcome }: LoginScreenProps) {
  const { socket } = useSocket();

  const [username, setUsername] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [rejection, setRejection] = useState<JoinRejection | null>(null);
  const [welcome, setWelcome] = useState<WelcomePayload | null>(null);

  const sessionRef = useRef<ISession | null>(null);
  // The callback held in a ref rather than named in the effect's dependencies.
  // A caller passing an inline arrow — the natural thing to write — would give
  // a new function identity on every render, and the effect would tear down and
  // re-register three socket listeners each time. Keeping the latest one here
  // means the effect subscribes once and the caller cannot get it wrong.
  const onWelcomeRef = useRef(onWelcome);
  onWelcomeRef.current = onWelcome;
  // The username behind whichever player:join is currently in flight — set
  // immediately before every emit, manual or automatic — so the welcome
  // handler below can pair it with the playerId the server hands back
  // without depending on component state that may have moved on by then.
  const pendingUsernameRef = useRef<string | null>(null);

  useEffect(() => {
    const handleWelcome = (payload: WelcomePayload): void => {
      const joinedUsername = pendingUsernameRef.current;
      if (joinedUsername !== null) {
        sessionRef.current = { username: joinedUsername, playerId: payload.playerId };
      }

      setFormError(null);
      setRejection(null);
      setWelcome(payload);
      onWelcomeRef.current?.(payload);
    };

    const handleRejected = (data: JoinRejection): void => {
      setRejection(data);
    };

    // socket.io fires 'connect' for the first connection and again for every
    // reconnection afterwards, and the two are told apart here by whether a
    // session was already established. A phone moving from wifi to mobile
    // data comes back on a new socket before its old one has timed out; without
    // resending the stored username and resumeId here, the server would see
    // that as a second player asking for a name its first is still holding
    // and answer name-taken, locking the player out of their own character.
    const handleConnect = (): void => {
      const session = sessionRef.current;
      if (session === null) {
        // No session yet: this is the very first connection, and the player
        // joins by submitting the form, not through this handler.
        return;
      }

      pendingUsernameRef.current = session.username;
      socket.emit('player:join', {
        username: session.username,
        protocol: PROTOCOL_VERSION,
        resumeId: session.playerId,
      });
    };

    socket.on('game:welcome', handleWelcome);
    socket.on('game:rejected', handleRejected);
    socket.on('connect', handleConnect);

    return () => {
      socket.off('game:welcome', handleWelcome);
      socket.off('game:rejected', handleRejected);
      socket.off('connect', handleConnect);
    };
  }, [socket]);

  function handleUsernameChange(value: string): void {
    setUsername(value);
    setFormError(null);
    setRejection(null);
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();

    const trimmed = username.trim();
    if (trimmed === '') {
      setFormError('Enter a username.');
      return;
    }
    if (trimmed.length > MAX_USERNAME_LENGTH) {
      setFormError(`A username is at most ${MAX_USERNAME_LENGTH} characters.`);
      return;
    }

    setFormError(null);
    setRejection(null);
    pendingUsernameRef.current = trimmed;
    // No resumeId here: this is a fresh submit, and exactOptionalPropertyTypes
    // requires the key to be absent rather than set to undefined when there is
    // none to send.
    socket.emit('player:join', { username: trimmed, protocol: PROTOCOL_VERSION });
  }

  const message = formError ?? (rejection !== null ? describeRejection(rejection) : null);

  if (welcome !== null) {
    return (
      <div className="login-screen">
        <div className="login-panel">
          <div className="login-logo">
            <span className="login-logo-mud">Mud</span>
            <span className="login-logo-loom">loom</span>
          </div>
          <p className="login-connected">{welcome.message}</p>
        </div>
      </div>
    );
  }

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
            maxLength={MAX_USERNAME_LENGTH}
            value={username}
            onChange={(event) => handleUsernameChange(event.target.value)}
          />
        </div>
        {message !== null ? (
          <p className="login-error" role="alert">
            {message}
          </p>
        ) : null}
        <button type="submit" className="login-submit">
          Enter
        </button>
      </form>
    </div>
  );
}
