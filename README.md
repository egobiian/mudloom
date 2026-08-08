# Mudloom

Mudloom is an engine and toolkit for building MUD-style (Multi-User Dungeon) games in TypeScript. It is not a framework: the engine supplies networking, world loading and command handling, and the creator supplies the world as typed files — rooms, NPCs, enemies, items and commands — under `game/`.

The design this project is built toward is documented in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), which states in its own header where it runs ahead of what is built. This file describes only what exists and works today.

## Status

There is no playable game here yet. What exists is the monorepo layout, the type contract shared between server and client, a server package that exports an engine class, and a client scaffold that builds but is not wired to a server. The engine's `start`, `stop` and `loadWorld` methods are stubs: calling them boots, stops and restarts the engine cleanly, but each one currently just logs what it would do — open a port, load `game/`, serve the client — rather than doing it. `game/` itself holds one example room and empty directories for NPCs, enemies, items and commands.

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
| `npm test` | Runs `vitest run --passWithNoTests`. There are no tests yet, so this currently reports that no test files were found and exits 0. |
| `npm run typecheck` | Type-checks the solution — `packages/shared`, `packages/server`, `packages/client` (its `src/` and its `vite.config.ts`, checked as two separate projects) and `game` — with `tsc --build`, then checks `app/` on its own with `tsc -p app/tsconfig.json`. |

In development the client runs on its own port (5173) and proxies `/socket.io` requests to port 3000, where the engine is expected to listen once it does.

## Packages

| Package | Contents |
|---|---|
| `packages/shared` | The type contract shared between server and client: entity interfaces, the engine API, socket event maps, command interfaces, and `matchByName`, the one function both ends need to agree on. |
| `packages/server` | The engine, as a library. Exports a `GameEngine` class and its config type. Its declared dependency is `socket.io`, not yet used. |
| `packages/client` | A Vite + React scaffold for the game UI: an entry point and a placeholder page. |

`app/` is the creator's entry point: it builds a `GameEngine` with the configured name, port and game path, and starts it. `MUD_NAME` and `PORT` are read from the environment, falling back to `Mudloom` and `3000`. `game/` is where the world lives: presently one room, `Town Square`, and empty `npcs/`, `enemies/`, `items/` and `commands/` directories waiting for content.

## License

MIT. See [`LICENSE`](LICENSE).
