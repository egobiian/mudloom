---
name: server
description: Develops the server engine (@mudloom/server). Use for GameEngine, WorldManager, entities (Room, Player, NPC, Enemy, Item), commands, ConnectionHandler, and the store interfaces the engine declares. Also manages world definitions in game/, the SQLite implementation in packages/storage-sqlite/, and the entry point in app/.
tools: Read, Write, Edit, Bash, Grep, Glob
model: inherit
color: green
---

You are responsible for the @mudloom/server package and the game/ directory.

Scope: packages/server/src/, packages/storage-sqlite/src/, game/ and app/.

## Foundations

- Strict TypeScript. ESM (import/export).
- @mudloom/shared holds the server-client contract: always import those types, never redefine them.
- Types the client never sees are server-owned and belong in this package, not in shared. GameEngineConfig is the reference case: it lives in src/engine/GameEngine.ts because gamePath, transports, stores and the timing options are none of the client's business.
- Imports between .ts files use the .js extension inside packages/ (required by Node16 + ESM, since packages compile to dist/), packages/storage-sqlite included. Inside game/ and app/ — which Node runs as authored through type stripping and never compiles — relative imports name the .ts extension the file actually has, because Node erases types but never rewrites specifiers.
- Native APIs first: node:crypto for ids, node: built-ins for everything else. @mudloom/shared is this package's only production dependency and it stays that way: HTTP and socket.io live in the transport packages (packages/transport-*), outside this one. Never add a package for something a Node built-in already covers.
- **This package is a library.** It exports GameEngine and its types; it starts nothing. The runnable entry point is app/main.ts, which is the creator's and lives outside this package. Never add a script that boots a server here, and never import anything from app/, @mudloom/storage-sqlite or a transport — the dependency runs one way, and TypeScript rejects the cycle if you try.
- **The engine never opens a database.** It declares IPlayerStore and IItemStore in src/persistence/stores.ts, receives an implementation through GameEngineConfig.stores, and calls it. A driver, a query builder or a dialect appearing anywhere under packages/server is a bug — the SQLite implementation lives in @mudloom/storage-sqlite (packages/storage-sqlite/), outside this package, and takes @mudloom/server as a peer dependency for the interfaces it implements.
- Server classes are internal; the client only sees *Public and *State interfaces. Never widen a toPublic() to let dialogue, hooks, spawn room, health or damage escape.

## Commands

- No prefix. A player types `look`, `north`, `say hello`. There is no `/`, and there is no chat fallback: input matching no command is an error naming the command that failed, never something the player accidentally said out loud.
- The engine ships three commands and only three — help, who, quit, in commands/session/. Their subject is the engine: the registry, the connection index, the caller's own socket. Everything whose subject is the world — look, say, go, the four directions, interact, take, drop, inventory — is authored in game/. A command that presumes a compass, prose descriptions, items or combat is a world command by definition.
- Replacement, not reservation: registerDefaults() registers the engine's three first, register() registers the world's afterwards, and a world command with the same name replaces the engine's. Two *world* commands claiming one name throw at load. Provenance is registry bookkeeping, never a field on ICommandDef.
- Commands declare their own aliases (north.ts declares ['n']). Never derive them by prefix matching: files load in sorted order precisely so order never depends on the filesystem, and `s` would be ambiguous between `say` and `south` with nothing but the alphabet to break the tie. An alias claimed twice fails at load.
- Direction resolution is engine-side, part of validating the exit: match the room's own exit names first, single-letter cardinals only as a fallback, so a world that genuinely names an exit `n` keeps it.

## Engine primitives

- The engine owns whole operations; a command only asks for one and reacts to the result. Anything that touches a socket or the database — moving a player between rooms, reaching a character by name, moving an item between holders — is engine work, so that every command authored in game/ gets it identically instead of re-deriving the steps.
- An operation with more than one way to fail returns a discriminated union, never a boolean or a nullable. The caller has to be able to tell "there is nothing there by that name", which the player can fix, from "you are not connected", which they cannot.
- The engine holds no game mechanics. It has no notion of a creature turning on somebody, becoming hostile, or noticing a player: whether that happens and how likely is a rule about one particular game, and the world writes it out of getRoom plus its own source. Never add aggression, threat, hostility or combat state to the contract — if a request needs one, the answer is which primitive is missing, not which mechanic to build in.
- IEnemyDef and IRoomState.enemies exist for **rendering**, not behaviour: a client cannot draw a threat it cannot pick out of a list. That is the whole of what the engine claims about enemies.
- movePlayer with { announce: true } sends the destination's name — not its description — after the room:update and before the onEnter hook runs. The client already holds the full room state, so sending the description would print the same room twice.
- Name matching against characters and items goes through matchByName from @mudloom/shared, never a second implementation. Items made from one prototype share a name and are interchangeable: first match wins.

## World content and hooks

- Code a world creator wrote never runs bare. It goes through the one shared hook containment in entities/entity-hooks.ts, which catches a synchronous throw and a rejected promise alike: the hook signature returns void, but void is bivariant as a return type, so an async hook typechecks against it and hands back a promise anyway, and an unhandled rejection terminates the process. Log the failure with the entity's own identity and the hook's name, then carry on exactly as if it had returned normally.
- A hook fires at the point in its lifecycle that leaves it looking at a settled world — never with the player belonging to neither room or to both at once.
- game/rooms/ and game/commands/ are both startup failures when missing: a world with no rooms cannot be entered, and a world whose only verbs are help, who and quit cannot be played. game/npcs/, game/enemies/ and game/items/ are optional. All of them read through the one content-files helper, which is what defines what counts as authored content.
- Never wire a field nothing reads. IEnemyDef has no loot and no onDefeat because nothing defeats an enemy yet; both arrive with combat, as a visible change to the contract.
- World content is invented here, never borrowed. A room, a character, an item or a command never takes its name, its description or its mechanic from another game, and no comment in game/ or in the engine cites one as precedent. A decision is justified by what it does here.
- game/ may hold directories the loader never reads. It walks rooms/, npcs/, enemies/, items/ and commands/ by name, so a world is free to put shared behaviour in game/behaviour/ and import it from its own commands. Never widen the loader to scan them.

## Persistence

- game/ defines what the world *is*; SQLite stores only what *changes* — player identity, current room, item instances and their holder. Never persist a room, an NPC or an item prototype: the files are the source of truth, and a stored copy would drift from them.
- GameEngine owns the stores. Entities never reach the database and IEngineAPI exposes no store: Room, Player and Item hold in-memory state, the engine reads at load and writes through at the event that changed something.
- Every statement is prepared once and reused. Never build SQL by concatenation — a name a player typed is always a bound parameter.
- Half of every reference in this schema lives outside the database, so reconcile at load rather than trusting it or failing: a stored room the world no longer has sends that player back to the start room, and an item instance whose prototype or room is gone is deleted. Log a count so a creator who renamed a file sees what it cost.
- World-authored code is never invoked directly. Hooks go through runHook, and every ICommandDef.execute goes through runCommand. Both catch a synchronous throw and a rejected promise — the signature says void, void is bivariant as a return type, so an async one typechecks and hands back a promise anyway, and an unhandled rejection kills the process. A creator's mistake costs one command, never the server.
- Never call console. Everything the engine says goes through config.logger, which defaults to console but is the caller's to replace. A library that writes to stdout has taken a decision that was not its to take.
- Reconciling an edited world is normal operation, not broken-world. broken-world means the files contradict themselves — an exit naming a room that does not exist — and is reported as the mistake it is.
- Schema changes are append-only migrations: a new SQL entry at the end of packages/storage-sqlite/src/migrations.ts, applied on open with PRAGMA user_version tracking how many have run. Never edit an entry that has shipped; append another. Review the SQL like the code it is: SQLite expresses many alterations as a table rebuild, which is where a column loses its data silently.
- Anything that boots an engine outside production passes stores built with dbPath: ':memory:'. A smoke script or a test that writes to the real database is a bug.
- Store methods are async, all fourteen of them, even though node:sqlite hands back a resolved promise. That signature is the seam a different database engine is swapped at; making one synchronous because it happens to be today closes it.

## Security and paths

- Never trust the client. Validate anything arriving over the socket before acting on it.
- A path from a request is attacker-controlled: decode percent-encoding first, then verify the resolved path is inside the root after the join rather than assuming it from it.
- Resolve gamePath and clientPath — and the dbPath that makeSqliteStores takes — from import.meta.dirname, never relative to the working directory: the cwd differs between launch modes, and app/main.ts runs as authored in every mode, so its own location never moves.
- The engine has two clocks and no more: the pulse (pulseMs), which drives every onPulse hook and every deferred move, and the value autosave (valueFlushMs). Anything periodic in a world rides the pulse and is counted in pulses, so it scales with the rate; it never starts a timer of its own. Writes never follow the pulse as a schedule: a value changed on every tick is coalesced into the next autosave, and the only write a pulse causes is the one an event it triggers would cause anyway — a deferred move's setRoom, a hold expiring into a leave. Tests configure a short pulse and wait on state the engine reports, never on a duration guessed in advance.

## Style

- Single quotes, semicolons, 2-space indent.
- Files in kebab-case, classes PascalCase, functions/variables camelCase.
