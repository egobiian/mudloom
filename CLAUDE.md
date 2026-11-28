# Mudloom

An engine and toolkit for building MUD-style (Multi-User Dungeon) games in strict
TypeScript. The creator supplies the world as typed files and the engine loads and
runs them; the engine imposes no inversion of control.

Requires **Node.js >= 26**. The floor is there because the design leans on two
native features that are stable at that version: the built-in SQLite module and
TypeScript type stripping, which is what lets a creator's world and entry point
run as authored without a build step.

## Shape of the repository

A monorepo on native npm workspaces.

| Location | Holds |
|---|---|
| `packages/shared/` | `@mudloom/shared`: the contract shared by both ends of the socket. |
| `packages/server/` | `@mudloom/server`: the engine, as a library. It exports; it starts nothing. |
| `packages/storage-sqlite/` | `@mudloom/storage-sqlite`: the SQLite implementation of the stores the engine declares. |
| `packages/transport-memory/` | `@mudloom/transport-memory`: the in-memory implementation of the engine's transport contract. |
| `packages/transport-socketio/` | `@mudloom/transport-socketio`: the socket.io implementation, which also serves the client. |
| `packages/transport-telnet/` | `@mudloom/transport-telnet`: the telnet implementation. |
| `packages/client/` | `@mudloom/client`: the React UI, shipped prebuilt with the path of its page. |
| `game/` | World content, authored by the creator. Here, the demo. |
| `app/` | The runnable entry point that wires a world to the engine. |
| `scripts/` | Repository scripts, such as the pack check. |
| `docs/` | Project documentation. |
| `tests/` | The test suite, outside the tsconfig solution on purpose. |

Everything under `packages/` is compiled to `dist/` and is what Mudloom
publishes to npm, so a creator installs everything a game needs to run and
writes only a world and an entry point. `game/` and `app/` are this repository's instance of that: the
creator's side, run as authored — Node strips the types, so it is never
compiled. They exist as TypeScript projects anyway, so that a malformed
definition fails the build rather than the game. `scripts/` runs as authored
too.

**Every new project directory goes into `references` in the root `tsconfig.json`,
or into the `typecheck` script when it lives outside the solution.** The solution
build only visits what is listed there, so a missing entry means the typecheck
exits clean without having checked anything — a green light that verified nothing.

**A new package is published like the others or not at all.** It carries the
same manifest fields (`files`, `exports`, `publishConfig`, the shared version),
its own `LICENSE` and `README.md`, and a place in the dependency-ordered list in
`.github/workflows/publish.yml`; `npm run test:pack` is what proves the tarball
works. Every package moves to a new version together.

## Commands

Run from the root:

| Command | Does |
|---|---|
| `npm install` | Installs every workspace and points git at the repository's own hooks. |
| `npm run dev` | Builds, then runs the game server with watch plus the client dev server. |
| `npm run build` | Compiles the solution and bundles the client. |
| `npm start` | Runs the game server, serving the client build as static files. |
| `npm run typecheck` | Typechecks the solution and each project outside it. |
| `npm test` | Runs the test suite. |
| `npm run test:pack` | Packs every package, installs the tarballs into an empty project and boots a world on them. |

## The contract rule

`packages/shared/` is what the server and the client both see, and nothing else:
interfaces, types and literal unions, plus the occasional pure function both ends
have to agree on. It never gains a runtime dependency. No `enum`: for a contract
that crosses a socket, an enum is a runtime object both ends must import and
agree on, while a union is erased — and the compiler rejects one anyway, in every
project.

**A type the client never sees is server-owned** and belongs in the server
package. Configuration is the reference case: a port, a filesystem path or a
storage handle is none of the client's business.

Both ends import these types. Neither redefines them.

## Code conventions

- Strict TypeScript, with unchecked indexed access and exact optional property
  types on as well. No escape hatches.
- Only syntax Node can erase: no `enum`, no `namespace`, no parameter property,
  and every type-only import written `import type`. The compiler enforces it
  everywhere, because a creator's world runs as authored — Node strips types
  but generates nothing, so anything needing emitted code would typecheck and
  then fail at load. A set of named values is a literal union, or a `const`
  object with `as const` when the values must exist at runtime.
- ESM everywhere. A relative import inside `packages/` carries the `.js`
  extension, because those files compile to `dist/`. A relative import in the
  directories Node runs as authored carries the real `.ts` extension, because
  Node erases types but never rewrites import specifiers.
- Native APIs before dependencies. A dependency has to earn its place by doing
  something a built-in does not.
- Single quotes, semicolons, two-space indentation.
- A file whose subject is one class or one React component is named after it,
  in PascalCase; every other file is kebab-case. Classes and components in
  PascalCase, functions and variables in camelCase. Data interfaces take an `I`
  prefix.
- Entity interfaces require only what the engine reads. Everything else is
  optional and the world creator adds it when needed.
- An operation with more than one way to fail returns a discriminated union,
  never a boolean or a nullable: a caller has to be able to tell a mistake the
  player can fix from one they cannot.
- The client resolves no business logic. It renders the state it receives.

## Commits and branches

**Conventional Commits, header only and without a scope:**

```
<type>: <description>
```

One line. Nothing else. Imperative mood, description lowercase, no trailing
period, 72 characters at most including the type. No body, no footers, no
trailers, no breaking-change marker. A change that does not fit in one line is
doing more than one thing: split it.

What the commit does not carry, the pull request does — rationale, tradeoffs, the
decision behind the change, the issue it closes. Nothing reaches `develop` or
`main` without a pull request, so that description is always there.

Neither commits nor pull requests carry an attribution trailer or an agent byline.

**Branches are cut from `develop` and merged back into `develop` by pull
request** — never from `main`, never from another feature branch. A pull request
is never approved or merged from code: that is the user's, on the forge.

Pushing a branch and opening a pull request are two separate requests, and each
has to be asked for by name. A local commit can be amended; a push cannot be
taken back.

**A release is a `v<version>` tag on `main`**, and pushing it is what makes
`.github/workflows/publish.yml` publish every package to npm. Creating or
pushing a tag, running `npm publish` and changing the repository's visibility
are the user's actions, never done from code.

The full format lives in §11 of `docs/ARCHITECTURE.md`.

## Tooling

- `.claude/agents/` holds specialized agents, each with a bounded scope and
  restricted tools. Use the one whose scope covers the work.
- The `verify-build` skill is the gate before any commit that touches source. Run
  it, read its output, and never report a gate as passing without having run it.
- `.githooks/` rejects a commit message that breaks the convention above and
  refuses to push an unsigned commit. `npm install` is what wires them up.
- `.github/workflows/ci.yml` runs the gate — typecheck, tests, build and the
  pack check — on every pull request into `develop` or `main`.

## Documentation

`README.md` describes what exists and works today; a reader follows it, so a
feature named there has to be there. `docs/ARCHITECTURE.md` is the design
document and may run ahead of the code, but intent has to read as intent. Where
the code and that document disagree, surface it rather than resolving it alone:
either the code is wrong or the design moved, and only the user knows which.

When implementation forces a different decision, `docs/ARCHITECTURE.md` is what
changes.

## Language

Code, comments, engine output, commits and documentation are **English**, with no
translated variants of any document. World content is in whatever language the
game's creator chooses. The user may write in any language; everything produced
is in English.
