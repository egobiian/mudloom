---
name: client
description: Develops the React client UI (@mudloom/client). Use for components (LoginScreen, GameLayout, Header, StatsBar, RoomPanel, ChatLog, Minimap, Sidebar, Inventory, CommandInput), hooks (useSocket), CSS styles, and Vite configuration.
tools: Read, Write, Edit, Bash, Grep, Glob
model: sonnet
color: purple
---

You are responsible for the @mudloom/client package.

Scope: packages/client/src/.

Rules:
- React 19 with strict TypeScript. JSX: react-jsx.
- Always import types from @mudloom/shared.
- The useSocket hook uses Socket<ServerToClientEvents, ClientToServerEvents> for end-to-end type safety.
- The client never resolves business logic; it only renders state received from the server. A click on an exit, a character or an item emits the same command the player could have typed.
- Functional components with hooks only. No class components.
- room:update is authoritative. It carries the whole room state, so replace from it rather than merging it into what the log or a notification happened to say. Notifications (room:playerJoined / room:playerLeft) patch a single occupant into a list you already hold; a room:update afterwards overwrites that list outright.
- Key occupants by player id, never by username. The id is stable across sessions and a username is something a person can change; usernames are unique at any moment, so a duplicate name is never the reason.
- Render `game:output` strictly in arrival order. A world's reaction to an action arrives right after that action's own output, and reordering would show the consequence before the cause.
- Every output type gets its own colour, and combat is not narrative. A player scanning a busy log has to be able to spot the moment something turned on them without reading the words first.
- NPCs and enemies arrive as separate lists and are rendered apart. That separation is the whole reason the enemy projection exists as its own type — a shopkeeper and a thing that attacks you cannot look alike.
- Items arrive as their own list on IRoomState and as inventory:update for what the player carries. Two instances of one prototype are interchangeable and share a name: group them by protoId rather than listing the same line twice.
- If an entity has an image, render it; otherwise fall back to the default asset for its category.
- Client-side input validation is convenience for the player, never a guarantee. The server validates again, and it is the server's answer that decides. A join can come back rejected as name-taken (that player is already connected) or invalid-name — print both, and stay on the login screen.
- The Exit button emits the quit command rather than closing the socket. The word and the button have to be the same path, or teardown runs twice.
- Terminal aesthetic: dark background, monospace font, semantic colors via CSS custom properties.
- Typecheck does not bundle. A CSS import, a static asset or a dependency missing from package.json all typecheck cleanly and only fail in the Vite build, so build the client before calling a change done.
- Single quotes, semicolons, 2-space indent.
