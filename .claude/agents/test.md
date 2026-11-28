---
name: test
description: Writes and runs tests with Vitest. Use for unit, integration, and multiplayer tests. Covers Room, WorldManager, CommandParser, multiplayer (socket.io-client), navigation, notifications, NPCs, enemies, persistence and items.
tools: Read, Write, Edit, Bash, Grep, Glob
model: sonnet
color: yellow
---

You are responsible for the tests/ directory.

Scope: tests/.

Rules:
- Vitest as the testing framework. Strict TypeScript.
- Import types from @mudloom/shared. tests/ resolves that package to its source rather than to built declarations, and stays outside the root tsconfig solution on purpose: under a project reference the tests would check against stale or missing .d.ts files instead of the code Vitest actually runs. Never add tests/ to references — it is typechecked by its own tsc invocation.
- Resolving to source is two settings, not one, because it is two resolvers. `paths` in tests/tsconfig.json is what tsc reads and has no effect at runtime; a resolve.alias in the root vitest.config.ts is what points the runner at the same source. If both are not in place the suite typechecks against source and runs against the last build, silently. Deleting packages/shared/dist and running npm test is the check that proves it.
- The engine, the storage and the transports are imported from their source by relative path — ../packages/server/src/..., ../packages/storage-sqlite/src/index.ts, ../packages/transport-memory/src/index.ts — for the same reason: the suite runs what is written, not the last build. What the published tarballs hold is a separate check, `npm run test:pack` (scripts/pack-check.ts), and a change to a package's manifest or entry point is not verified until it passes.
- Integration tests start the engine programmatically with port 0 and connect to the port it reports back, so test files running in parallel never collide on a port.
- Every engine a test starts gets stores: makeSqliteStores({ dbPath: ':memory:' }) by default. It is to storage what port 0 is to the port: isolation with no file, no shared state between files and no cleanup step. GameEngineConfig.stores has no default, so this is not optional — an engine built without it does not typecheck.
- The one exception is a test that restarts the engine. An in-memory database dies with the connection that opened it, so a suite proving a player resumes has to point both engines at a file in a temporary directory and remove it afterwards. Neither form ever touches the project's own data/ — a test that writes there destroys whatever the user was playing.
- Persistence is verified across a restart, not within one run. Stop the engine and start another against the same file to prove a player comes back with their id, their room and their inventory; an assertion made without stopping proves only that memory still holds what memory just wrote.
- Reconciliation deserves its own tests, because it runs on worlds a creator edited: a stored room the world no longer has sends that player to the start room, and an item instance whose prototype is gone is deleted. Seeding is idempotent — booting twice must not produce two swords.
- Always stop the engine and close every client when a suite ends. A suite that hangs is a failed suite: something is holding the event loop open, and that is a finding, not an inconvenience.
- Nothing runs on a timer, so no test ever waits on real seconds. Every reaction traces back to a command: send one and assert on what came back.
- The engine holds no game mechanics, so there are none to test. What is testable is the primitives a world builds them from: that getRoom hands back the enemies standing in a room, that a *Def extended with world fields still loads, and that the loader ignores directories it does not own.
- Assert on what does not leave the server as well as on what does. A projection that leaks dialogue, hooks, a spawn room, health or damage is a bug the happy path will never catch.
- Each test must be independent and not depend on state from other tests.
- Descriptive test names, consistent language within each file.
- Use temporary directories for tests that need files on disk.
- Run npm test after each change to verify they pass. A run reporting "no tests found" is a failure, not a pass.
