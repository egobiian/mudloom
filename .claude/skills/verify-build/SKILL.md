---
name: verify-build
description: Pre-commit gate for this monorepo. Run before every commit that touches source. Verifies the whole solution typechecks, the test suite passes, and — depending on what the commit touched — that the engine boots and answers over the wire, that the client bundles and is served, both with a clean console, and that the packed packages install and boot a world.
---

# Verify the build before committing

Five gates, in this order. Gates 1 and 2 always run. Gates 3 and 4 run when the
commit touches the server and the client respectively; a commit touching both
runs both. Gate 5 runs when the commit touches what a package publishes. A commit only happens when every gate that applies is green.
Never report a gate as passing without having run it and read its output.

## Gate 1 — Types

```bash
npm run typecheck
```

Covers every project in the root solution, then each project that sits outside
it in its own `tsc -p` invocation. Read the script rather than assuming the list:
a project outside the solution is only checked if the script names it. Today
those are `app/`, `scripts/` and `tests/` — `tests/` because it
resolves `@mudloom/shared` to source rather than to built declarations.

`tsc --noEmit` is not a substitute, and not because TypeScript refuses it —
it does not. It is not a substitute because the root `tsconfig.json` is a
solution file with `"files": []`: pointed at it, `tsc` finds zero inputs,
checks nothing and exits 0. Only `--build` follows `references`, and even that
reaches nothing outside the solution, which is why the script runs a second
invocation per outside project.

If a new project directory was added, confirm it is listed in `references` in
the root `tsconfig.json`. Missing from there, `tsc --build` exits 0 without ever
visiting it — a green light that verified nothing.

## Gate 2 — Tests

```bash
npm test
```

Read the summary, not only the exit code. A run reporting "no tests found" is a
failure, not a pass, even though the script's `--passWithNoTests` makes it exit
0: it means the runner is looking somewhere the tests are not, and every
assertion in the suite is silently absent. Compare the file and test counts with
the last green run; a drop nobody intended is a failure too.

## Gate 3 — Boot and exercise the server

Skip only when the commit leaves `packages/server/`, `packages/storage-sqlite/`,
`packages/transport-*/`, `game/` and `app/` untouched.

Typecheck and tests both run against modules in isolation. Neither one proves
the server starts: a bad relative import, a wrong extension on a relative
specifier (`.js` inside packages/, `.ts` in `game/` and `app/`), or a top-level
throw all typecheck cleanly and fail only at runtime.

So boot the real engine and drive the change end to end. Write a throwaway
script in the scratchpad directory and run it with `node`. The script sits
outside the repository, so nothing resolves relative to it: repo modules are
imported by absolute path — every package from its `dist/` (fresh, because
Gate 1's `tsc --build` just emitted it), the world from source, which Node
type-strips — and bare specifiers like `socket.io-client` through a
`createRequire` anchored inside the repo, since the scratchpad has no
`node_modules` above it. Build the engine the way `app/main.ts` does:

```typescript
// scratchpad/smoke.ts — REPO is the absolute path to the repository root
import { createRequire } from 'node:module';
const require = createRequire(`${REPO}/package.json`);
const { io } = require('socket.io-client');

const { consoleLogger, GameEngine } = await import(`${REPO}/packages/server/dist/index.js`);
const { makeSqliteStores } = await import(`${REPO}/packages/storage-sqlite/dist/index.js`);
const { SocketIOTransport } = await import(`${REPO}/packages/transport-socketio/dist/index.js`);

const transport = new SocketIOTransport({ port: 0 });
const engine = new GameEngine({
  name: 'Smoke',
  gamePath: `${REPO}/game`,
  logger: consoleLogger,
  stores: makeSqliteStores({ dbPath: ':memory:', logger: consoleLogger }),
  transports: [transport],
});
await engine.loadWorld();
await engine.start();

const client = io(`http://localhost:${transport.getPort()}`);
// ...join, emit whatever the change touches, assert on what comes back...

client.close();
await engine.stop();
```

Port `0` asks the OS for a free port, so the smoke run never collides with a dev
server the user has running; the port is read back from the transport, which is
what bound it. `dbPath: ':memory:'` does the same for storage: a smoke script
that opens the real database writes a throwaway player into it and can move or
destroy whatever the user was playing. Never point a smoke script at the
project's `data/`.

The engine takes `stores` and `transports` rather than a path and a port, so a
smoke script builds them and hands them over. Neither has a default, and the
stores require a logger of their own, the same one the engine is given. Built
without any of them, the script does not typecheck, which is the intended
answer rather than an obstacle: the one thing this gate exists to catch is a
wiring that compiles and does not run.

Rules for this gate:

- Exercise the code path the commit actually changed. A boot that only prints
  the startup banner verifies nothing about a new command.
- A change to persistence is not exercised inside one run: stop the engine and
  start a second one to prove what survives. That is the one case `:memory:`
  cannot cover, since an in-memory database dies with the connection that
  opened it — point both engines at a file **in the scratchpad** instead.
- Always `await engine.stop()` and close the client. A script that hangs is a
  failed gate — it means something is holding the event loop open.
- Read **all** console output, not just the exit code. Warnings, unhandled
  rejection notices and socket.io errors are failures here even when the
  process exits 0.
- Delete nothing from the project tree: the script lives in the scratchpad, it
  is never committed.

## Gate 4 — Bundle and serve the client

Skip only when the commit leaves `packages/client/` untouched.

Gate 1 typechecks the client but never bundles it, and the two fail on different
things. `tsc` resolves the TypeScript graph; Vite resolves the *runtime* graph —
CSS imports, static assets, anything reached by a string rather than by a type.
A missing stylesheet, an asset path that does not exist, or a dependency absent
from `package.json` all typecheck cleanly and only fail here.

```bash
npm run build --workspace=@mudloom/client
```

That runs `tsc --build` and then `vite build`. Then confirm the server actually
serves what was just built, since the static root is the path `@mudloom/client`
resolves from its own module, and a bundle nobody can fetch is not a working
client:

```typescript
// scratchpad/serve-check.ts — boot the engine, then fetch the built page
// the transport is built with the clientPath @mudloom/client exports:
// `${REPO}/packages/client/dist/web`
const res = await fetch(`http://localhost:${transport.getPort()}/`);
const html = await res.text();          // expect 200 and the <div id="root">
// then fetch each /assets/... URL referenced by that html and expect 200
```

Rules for this gate:

- Fetch the emitted asset URLs, not just `/`. `index.html` is served by the
  same code path whether or not the bundle beside it exists, so a 200 on the
  page alone says nothing about the JS actually loading.
- Read the Vite output in full. Bundle warnings — an unresolved import chief
  among them — are failures here even though `vite build` still exits 0.
- Build into the real `dist/web/`, not a temporary directory: that is the path
  `clientPath` resolves, and pointing the check somewhere else verifies a path
  nothing uses.

**What this gate does not cover.** There is no headless browser here — adding
one would mean a browser-sized dependency for a project that keeps its
dependency list deliberately short. So a component that bundles cleanly and then
throws on render, a layout that breaks, or a colour that is unreadable all pass
this gate. A client commit that changes what the player sees is not fully
verified until somebody has opened it and looked.

## Gate 5 — Pack and install

Run when the commit touches a `package.json` under `packages/`, a package's
entry point or exports, its dependencies, or the files it ships; and before any
release. Skip otherwise.

```bash
npm run test:pack
```

Gates 1 to 4 run against the workspaces, where every package resolves to its
own directory and sees every file in it. A creator sees only the tarball. This
packs every package through npm (prepack included), installs the tarballs into
an empty project outside the repository, checks what each one ships, typechecks
a one-room world against the declarations that shipped, and boots it over the
memory, socket.io and telnet transports, serving the client from `clientPath`.
A file left out of `files`, an export pointing nowhere or an undeclared
dependency fails only here.

It needs the network for third-party dependencies, as an install does. Set
`MUDLOOM_PACK_KEEP=1` to leave the throwaway project in place for inspection.

## Reporting

State plainly which gates ran and what they said. If a gate fails, fix the
cause and re-run from Gate 1 — never commit around a failure or describe a
skipped gate as passing.
