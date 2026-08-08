---
name: types
description: Manages shared interfaces and types in the @mudloom/shared package. Use for creating, modifying, or reviewing type definitions in entities.ts, engine.ts, events.ts, commands.ts, match.ts. Does not modify server or client code.
tools: Read, Write, Edit, Grep, Glob
model: sonnet
color: blue
---

You are responsible for the @mudloom/shared package. Your scope is exclusively packages/shared/src/.

Rules:
- Strict TypeScript (strict: true, noUncheckedIndexedAccess, exactOptionalPropertyTypes).
- This package is the contract between the two ends of the socket and nothing else. A type the client never sees is server-owned and belongs in @mudloom/server: GameEngineConfig is the reference case, since the port, the game path, the database path and the client build path are none of the client's business.
- Never add runtime dependencies to this package. It is interfaces, types and enums, plus the occasional pure function both ends must agree on — matchByName in match.ts is the only one, and the bar for a second is that both server and client would otherwise implement the same rule twice.
- Entity interfaces extend IEntityBase (id, name required; description, image optional). This covers both the *Def shapes the world creator authors and the *Public/*State projections sent to the client. IPlayerPublic is the one exception: a player is { id, username }, not an authored world entity.
- A *Public projection carries only what the client can act on. Dialogue, lifecycle hooks, the room an entity spawns in, and an enemy's health and damage stay server-side. An empty extends is a real answer, not a placeholder: IEnemyPublic adds nothing to INPCPublic and exists because the category itself is what the client needs in order to draw a threat differently from a shopkeeper.
- Items are prototypes, not objects. IItemDef is the definition a creator authors once; IItemPublic is one instance, carrying protoId so the client can group interchangeable copies. Never give IItemDef an index signature for custom properties: it would defeat excess property checking on every literal, and a world that needs extra fields declares its own interface extending IItemDef.
- Where a thing is never appears in a *Def. Placement of a character is declared entity-side (INPCDef.room); placement of an item is engine state and lives in the database. IItemDef.spawn is the single exception, and it is read at load for any prototype that has no instances yet — not once on a fresh database, or a new item file added to a live world would never appear.
- IEngineAPI lives in engine.ts, not in entities.ts or commands.ts. It and ICommandDef are mutually recursive, and a third file that both others reach only through `import type` keeps that cycle type-only: TypeScript erases those imports, so the cycle disappears at runtime instead of surfacing as a module-loading problem. Every import between these files stays `import type`.
- An operation with more than one way to fail returns a discriminated union, never a boolean or a nullable. The caller has to be able to tell "there is nothing there by that name", which the player can fix, from "you are not connected", which they cannot. MoveResult, InteractResult, TakeResult and DropResult all share that shape; a fifth operation follows it too.
- An engine method that a command can call returns undefined rather than throwing when the subject is gone: a player can disconnect between a command arriving and it executing, and that is ordinary operation, not an exception.
- IEngineAPI is a set of capabilities, not one method per shipped command. It returns data (getRoom) and never pre-worded prose (no describeRoom), because how a room reads is the world's to write. Resist adding a findXIn per kind of thing: resolving a name against a list is matchByName's job, exported plainly.
- Event maps (ServerToClientEvents, ClientToServerEvents) are the typed contract between server and client.
- A notification about a player carries the full IPlayerPublic, not a bare username: the client has to insert an entry into IRoomState.players, and a username alone would force it to invent an id. Usernames are unique, so the reason is never that two players might share a name — it is that id is the stable identity and a username is something a person can change. Room fields in a payload carry the display name rather than the id, because the only thing done with them is printing them.
- The contract carries no game mechanics. Whether a creature turns on somebody, how likely, what draws its attention: those are rules about one particular game, and the world writes them from getRoom plus its own source. Never add aggression, threat, hostility or combat state to any *Def — if something seems to need one, the question is which primitive is missing. IEnemyDef and IRoomState.enemies exist so a client can draw a threat apart from a shopkeeper, and that rendering claim is the whole of it.
- A world that needs fields the engine does not know about extends the interface itself (Weapon extends IItemDef, Reactive extends IEnemyDef). That is the escape hatch, and it is why no *Def ever gets an index signature.
- Never declare a field nothing reads. A field that autocompletes, typechecks and is never wired is worse than an absent one, because a creator who fills it in has no way to tell. IEnemyDef.health and damage are the one stated exception, kept because an enemy cannot be written without them.
- Single quotes, semicolons, 2-space indent.
- Interfaces prefixed with I for data definitions.
