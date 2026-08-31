# Mudloom

Mudloom is an engine and toolkit for building MUD-style (Multi-User Dungeon) games in TypeScript. It is not a framework: the engine supplies networking, world loading and command handling, and the creator supplies the world as typed files — rooms, NPCs, enemies, items and commands — under `game/`.

The design this project is built toward is documented in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), which states in its own header where it runs ahead of what is built. This file describes only what exists and works today.

## Status

The engine is handed the transports it runs on and starts and stops them without ever learning what any of them speaks. `app/main.ts` hands it one today: `SocketIOTransport`, which binds a `node:http` server with socket.io attached and resolves once the port accepts connections. `port: 0` asks the operating system for a free port, and the transport's own `getPort()` reports which one it got. `stop()` closes every transport it was given and leaves the engine startable again. Two players can really be in the same room at once: each joins with a username, receives the room's full state in return, and is told when the other arrives or leaves.

A person can now reach all of this from a browser. The client opens a socket, logs in with a username, and shows the room the player is standing in: a character card, a room panel, a minimap that grows as the player walks, a log of everything said and answered and of who comes and goes, and a command line to type into. `say`, `look`, `go` and the eight compass commands, `who`, `help`, `dance` and `quit` all work from that line. Another player logging in, walking through an exit, or disconnecting updates the occupant list without a refresh and writes a line to the log saying so — naming the room they came from or the one they are headed to when there is one to name, and saying only that they arrived or left when there is not — and a connection that drops and comes back reclaims the same session rather than starting a new one. A server-ordered disconnect — typing `quit`, or the header's Disconnect button, which sends the same command — returns the client to the login screen.

Two parts of the interface are still ahead of what they can show. The sidebar's NPCs and Enemies sections stay hidden, because `game/npcs/` and `game/enemies/` are still empty. And the health bar on the character panel is a number the client invents — there is no `health` field anywhere in `@mudloom/shared`, and the client's own source says so. None of it is saved: there is no database yet, so restarting the engine loses every player.

A username is validated on the server: trimmed, and refused when it is empty, over 20 characters, holding a control character, or not text at all. A name already in use is refused too, compared case-folded, so `User1` and `user1` count as one name. Every refusal is answered rather than dropped in silence. A reconnecting player can reclaim their own session by presenting the `playerId` from their previous welcome: the old socket is closed, the new one inherits the player, and the room is told nothing, because from its side nothing happened. `player:join` also carries a protocol number, and a client whose number disagrees with the server's is refused and told the version it should be at.

`GET /healthz`, answered by the web transport rather than the engine, carries a JSON body with a status, an uptime and the connected-player and room counts — 200 once the world has loaded, 503 before that. The same transport's static file server refuses any request path that resolves outside the client build, whether the escape is written plainly or percent-encoded. `SIGTERM` and `SIGINT`, Ctrl+C included, shut the process down through `engine.stop()` — once, no matter how many signals arrive — with a grace period after which it exits anyway.

`loadWorld()` reads every room definition under `game/rooms/` and every command definition under `game/commands/`, refuses a world that contradicts itself — two rooms sharing an id, two marked as the start, none marked at all, a room or a command definition that is not one, two commands claiming the same name or alias, a name or alias with whitespace in it — and reports what it loaded through the logger. A connected player can type now: `help`, `who` and `quit` are built into the engine, and `say`, `look`, `dance`, `go` and the eight compass commands are authored in `game/commands/` — a player can speak to whoever else is in the room, read the room they are standing in, see who else is online, and walk from room to room. Each of the eight compass commands declares its own abbreviation, `n` for `north` and `ne` for `northeast` among them, and a direction is matched against the room's own exit names before it falls back to one of those abbreviations — so a world that names an exit `n` keeps it. `IRoomDef.exits` is an open record: a room may name an exit anything at all, so the eight compass commands are the vocabulary this template ships rather than a limit the engine places on a world. Input matching no command is answered with an error naming the word, never mistaken for something said out loud. There is still nothing to interact with: `game/` holds four rooms — Town Square, Tavern, Forest Path and Dark Cave, connected by six exits, one pair of them diagonal — and empty `npcs/`, `enemies/` and `items/` directories. A room's definition can also react to a player arriving or leaving it. The dark cave's does: whoever walks in hears something the room says only to them, not to anyone else standing there. A creator adds this to a room the same way they add any other field.

The engine also beats on its own, at a steady rate a creator sets when building it, independent of anything a player does. A room's definition can act on that beat the same way it reacts to an arrival or a departure. The dark cave's does: every so often, whether or not anyone is standing there, whoever is in the cave hears a drop of water land somewhere past the light. A world writes its own longer stretches of time — how often that line should be said, or anything else that should happen every so often rather than every beat — by counting the number the engine hands to each one, rather than keeping a second clock of its own.

## Requirements

- Node.js 26 or newer.

The repository runs TypeScript source directly: `app/main.ts` and the files under `game/` execute with no separate compile step, using Node's native TypeScript type stripping, which is stable starting at this version.

## Installation

```
npm install
```

This installs dependencies for the root and for every workspace under `packages/` (`@mudloom/shared`, `@mudloom/server`, `@mudloom/client`) in one pass, and runs the `prepare` script, which points git at `.githooks/` so the repository's commit hooks are active.

## Commands

Run from the repository root. `npm run start` does not build first, so run `npm run build` at least once before it — `@mudloom/server` resolves to compiled output that only `npm run build` produces.

| Command | What it does |
|---|---|
| `npm run dev` | Builds the TypeScript solution once, then runs `tsc --build --watch` alongside the engine (`node --watch app/main.ts`) and the client's Vite dev server, so an edit to a package under `packages/` is recompiled while the session runs. |
| `npm run build` | Compiles the TypeScript solution, then bundles the client with Vite. |
| `npm run start` | Runs `node app/main.ts` directly, with no build step of its own. Requires `npm run build` to have already produced `packages/server/dist`. |
| `npm test` | Runs `vitest run --passWithNoTests`. The suite lives in `tests/` and covers the room entity, world loading, the multiplayer session lifecycle — joining and disconnecting, username validation, name collisions, session takeover, the protocol handshake, `GET /healthz`, and the static file server's path-traversal guard — the command system: parsing, registry replacement rules, loader startup failures, and the containment that keeps a broken world-authored command from taking the whole process down — and movement: resolving a typed direction against a room's own exits before falling back to a compass abbreviation, and each answer `movePlayer` gives back, whether there is an exit to take or not — and the room lifecycle: who is told when a player arrives in a room or leaves one, and the hooks a room's own definition can run at either moment or on the engine's own beat, including a move one of those hooks orders landing on the next beat rather than happening at once. It resolves `@mudloom/shared` to source rather than to a build, so it checks and runs the same code. |
| `npm run typecheck` | Type-checks the solution — `packages/shared`, `packages/server`, `packages/client` (its `src/` and its `vite.config.ts`, checked as two separate projects) and `game` — with `tsc --build`, then checks `app/`, `transports/` and `tests/` with a `tsc -p` invocation each. All three sit outside the solution, so `tsc --build` cannot reach them. |

In development the client runs on its own port (5173) and proxies `/socket.io` requests to port 3000, where the web transport listens.

## Packages

| Package | Contents |
|---|---|
| `packages/shared` | The type contract shared between server and client: entity interfaces, the engine API, socket event maps, command interfaces, and `matchByName`, the one function both ends need to agree on. |
| `packages/server` | The engine, as a library. Exports a `GameEngine` class, its config type, and the transport contract (`ITransport` and the rest of `net/transport.ts`) that a caller implements to reach it another way. No third-party dependency of its own — only `@mudloom/shared`. |
| `packages/client` | The React client: a login screen, and a three-column layout — character, room and minimap panels on the left, the chat log and command line in the centre, who else is present on the right — driven by a typed `useSocket` hook. |

`transports/` holds the implementations of that contract, outside every workspace package: `SocketIOTransport`, the web transport `app/main.ts` uses — one `node:http` server with static files, `/healthz` and the protocol handshake, with socket.io attached for the connection itself; `MemoryTransport`, built for the test suite, with no port and no wire; and `TelnetTransport`, a deliberately minimal demonstration that a second protocol can drive the same world (`nc localhost 4001`, or any raw TCP client — a real telnet client's own option negotiation is discarded). `socket.io` is declared as a dependency at the repository root rather than in any package, because it belongs to the transport the creator chose for `app/main.ts`, not to the engine.

`app/` is the creator's entry point: it builds a `GameEngine` with the configured name and game path and a list of transports — today one, a `SocketIOTransport` given the port and the client build path — and starts it, installing `SIGTERM` and `SIGINT` handlers that shut it down through `engine.stop()`, with a grace period after which the process exits anyway. `MUD_NAME` and `PORT` are read from the environment, falling back to `Mudloom` and `3000`. `game/` is where the world lives: presently four rooms — Town Square, Tavern, Forest Path and Dark Cave — and twelve commands in `game/commands/` (`say`, `look`, `dance`, `go` and the eight compass commands), and empty `npcs/`, `enemies/` and `items/` directories waiting for content.

## License

MIT. See [`LICENSE`](LICENSE).
