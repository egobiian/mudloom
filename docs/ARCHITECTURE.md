# Technical Analysis — Mudloom: MUD Engine/Toolkit (TypeScript)

> **Last updated:** 2026-11-27
> **Status:** In development — this document describes the design and may run ahead of what is built. Where it does, the text says so in words: authentication, running more than one process and a scaffolding CLI are future work, and publishing the packages to npm is prepared but not done (§13.5). §14 lists what exists today; to find out exactly what a piece does, read the code.

## 1. Project Vision

**Mudloom** is an engine/toolkit for building MUD-style (Multi-User Dungeon) games, written in **strict TypeScript** and structured as a monorepo with types shared between the server and the React client. It is not a framework: it imposes no inversion of control. The creator supplies the world as typed files — rooms, NPCs, enemies, items, commands — and the engine loads and runs them. Optional hooks (`onEnter`, `onLeave`, `onPulse`, `onInteract`, and `onPlayerJoin`, `onPlayerLeave` and `onPulse` on the world as a whole) attach custom logic; none is required.

Requires **Node.js ≥ 26**. The floor is 26 because the two native features this design leans on hardest — `node:sqlite` and TypeScript type stripping — are both stable from that version. Native Node.js APIs — `node:http`, `node:crypto`, `node:sqlite` — cover what would otherwise be dependencies. Persistence included: it runs on SQLite through the built-in `node:sqlite` module (§9.1).

Everything a game needs to run is a package, and the packages are prepared for npm: all seven sit at version `0.1.0`, and a workflow publishes them. Nothing has been published yet, and a scaffolding CLI is future work (§13.5).

---

## 2. Design Principles

| Principle | Decision |
|---|---|
| **Minimal dependencies** | Only dependencies that provide real, irreplaceable value. |
| **End-to-end type safety** | Types shared between server and client. WebSocket events are typed on both ends. Game definitions (rooms, NPCs, enemies, items) are TypeScript interfaces. |
| **Monorepo** | Native npm workspaces. |
| **Native HTTP server** | `node:http` + a custom static file middleware (~30 lines), inside the web transport rather than the engine. |
| **Transport with a seam** | The engine declares what it needs from a transport (§7) and is handed an implementation built outside it — `@mudloom/transport-socketio` today, `@mudloom/transport-memory` and `@mudloom/transport-telnet` beside it — without ever learning which protocol is running. |
| **Persistence with a seam** | SQLite in one file, through `node:sqlite`, no server to run and nothing to install. The seam is the pair of store interfaces the engine declares (§9.3); an executable contract (§9.9) says what a replacement must do. |
| **React client** | Vite + React. The client imports the same types as the server. |
| **Minimal entities** | Game entity interfaces require only what the engine reads: `id` and `name` on every entity, plus `exits` on a room and `room` on a character. Everything else is optional and added as needed by the world creator. |
| **Authored world, stored state** | `game/` defines what the world *is*; SQLite stores what *changes* — player identity, current room, item instances and where each one is, and the values a world keeps on players and items. |
| **Primitives, not vocabulary** | The engine provides the operations — move a player, reach a character, pick up a thing, read a room — and the world provides the words that invoke them. The three commands it ships are about the session rather than the world, and a world command of the same name replaces any of them. |
| **Nothing declared until something reads it** | A field appears in the contract on the day the engine acts on it, not before. One stated exception, §6.5. |

---

## 3. General Architecture

```
┌─────────────────────────────────────────────────────────────────────────┐
│                        Monorepo (npm workspaces)                        │
│                                                                         │
│     ┌─────────────────┐   ┌─────────────────┐   ┌─────────────────┐     │
│     │ @mudloom/shared │   │ @mudloom/server │   │ @mudloom/client │     │
│     │                 │   │                 │   │                 │     │
│     │  Interfaces     │◄──│  Engine         │   │  React UI       │     │
│     │  Event maps     │   │  Transport seam │   │  Hooks          │     │
│     │  DTOs           │◄──│  World manager  │   │  Components     │     │
│     │  Unions         │   │  Commands       │   │                 │     │
│     │                 │   │  Persistence    │   │                 │     │
│     └─────────────────┘   └────────┬────────┘   └────────┬────────┘     │
│                                    │                     │              │
│                                    │     a transport     │              │
│                                    │◄────────────────────┘              │
│                                    │                                    │
│                  ┌─────────────────┴───────────────┐                    │
│                  │ reads                read/write │                    │
│                  ▼                                 ▼                    │
│     ┌─────────────────────────┐       ┌─────────────────────────┐       │
│     │ game/   world content   │       │ data/   SQLite database │       │
│     │ rooms/ · npcs/ ·        │       │ players                 │       │
│     │ enemies/ · items/ ·     │       │ item_instances          │       │
│     │ commands/               │       │ player_values           │       │
│     └─────────────────────────┘       └─────────────────────────┘       │
└─────────────────────────────────────────────────────────────────────────┘
```

The line marked "a transport" is the boundary the engine itself holds no socket behind. `@mudloom/server` declares the seam on the box's own edge instead — "Transport seam" above — and is handed an implementation built outside it; the diagram draws the one this repository runs, `SocketIOTransport`, which lives in its own package, `@mudloom/transport-socketio`, rather than in `@mudloom/server` (§7).

### 3.1 Data Flow

```
 Player (React)
     │
     │  socket.io-client  (typed: ServerToClientEvents / ClientToServerEvents)
     ▼
┌────────────────┐
│  node:http     │─── SocketIOTransport, from its own package — serves the
│  + socket.io   │    client build (static files) too
└───────┬────────┘
        │  ITransportHost.received()
        ▼
┌─────────────────┐      ┌────────────────┐
│  CommandParser  │─────▶│   GameEngine   │
│ (parse + route) │      │    (state)     │
└─────────────────┘      └───────┬────────┘
                                 │
              ┌────────────┬─────┴──────┬────────────┐
              ▼            ▼            ▼            ▼
        ┌──────────┐ ┌──────────┐ ┌──────────┐ ┌──────────┐
        │  World   │ │Connection│ │ Command  │ │  Store   │
        │ Manager  │ │ Handler  │ │ Registry │ │ (SQLite) │
        └──────────┘ └──────────┘ └──────────┘ └──────────┘
```

The registry holds three commands the engine ships — `help`, `who`, `quit` — and everything else in it was authored in `game/`.

---

## 4. Technology Stack

### Runtime (4 packages)

What runs when a game is played: on the server, or bundled into the page `@mudloom/client` ships. Only `socket.io` is installed by a game; the other three reach it already inside that page.

| Package | Use | Installed by |
|---|---|---|
| `socket.io` | WebSocket server: the connection itself, and the automatic reconnection a dropped network needs, typed against the event maps in `@mudloom/shared`. | `@mudloom/transport-socketio` |
| `socket.io-client` | WebSocket client. Shares the typed event interfaces with the server. | `@mudloom/client` as a devDependency, bundled into the page, and the repository root as a devDependency, for the test suite |
| `react` | Component composition for the game UI. | `@mudloom/client` as a devDependency, bundled into the page |
| `react-dom` | DOM renderer for React. | `@mudloom/client` as a devDependency, bundled into the page |

### Development (4 packages)

| Package | Use |
|---|---|
| `typescript` | Compilation and type checking. `strict: true`. |
| `vite` | Build and dev server for the React client. |
| `@vitejs/plugin-react` | Vite plugin for JSX/TSX. |
| `vitest` | Testing. Native TS compatible, same config as Vite. |

There is no `tsx`. Node ≥ 26 runs `app/main.ts`, `scripts/` and `game/` as authored through native type stripping (§10), and `node --watch` restarts on change in development; the engine, the stores and the transports are compiled packages under `packages/`.

### Types (development)

| Package | Use |
|---|---|
| `@types/node` | Node.js typings (`node:http`, `node:fs`, `node:crypto`, `node:sqlite`). |
| `@types/react` | React typings. React ships none of its own, and `jsx: react-jsx` does not typecheck without them. |
| `@types/react-dom` | Typings for the DOM renderer. |

**Total: 4 runtime + 7 development = 11 packages**, `@types` included: a dependency the build fails without is a dependency.

**No database package appears anywhere in that list, and no protocol one either.** Persistence runs on `node:sqlite`, which ships with the Node.js this project already requires (§9.1); `@mudloom/server` has no third-party production dependency at all — only `@mudloom/shared`. `socket.io` is a dependency of `@mudloom/transport-socketio`, and of nothing else that ships. A creator who replaces that transport with one of their own, or `@mudloom/storage-sqlite` with a store for another database, changes which packages their entry point imports; the engine's dependency list moves for neither. `@mudloom/storage-sqlite` and the three transports declare `@mudloom/server` as a peer dependency, so a game resolves one copy of the engine.

That is why the count above is the *template's* budget rather than the engine's. Somebody who installs `@mudloom/server` (from npm, once the packages are published), writes their own stores and brings their own transport installs one package: `@mudloom/shared`. The client is the other way round: `@mudloom/client` ships its page already bundled, so a game that serves it installs neither React nor a bundler, and the packages that go into the page are its development dependencies.

---

## 5. Monorepo Structure

The tree below is the repository's shape. Every directory and file in it exists, with one exception: under `tests/` it names a representative handful of suites, not all of them. `tests/` holds one `*.test.ts` file per subject, and the file name says which. Every package under `packages/` also holds a `LICENSE` and a short `README.md`, which the tree leaves out.

```
mudloom/
├── package.json                  # workspaces: ["packages/*"], type: module
│                                 # "prepare" points core.hooksPath at .githooks
├── tsconfig.base.json            # Shared TS config (strict: true)
├── tsconfig.json                 # Solution file: references to every package
├── vitest.config.ts              # Resolves @mudloom/shared to source for the runner
├── README.md
├── LICENSE
├── CLAUDE.md                     # Claude Code project instructions (tooling, root-only)
│
├── .claude/
│   ├── settings.json             # Project policy (attribution) — versioned
│   ├── agents/                   # Specialized agent definitions
│   │   ├── types.md
│   │   ├── server.md
│   │   ├── client.md
│   │   ├── test.md
│   │   ├── transport.md
│   │   ├── docs.md
│   │   ├── commit-writer.md
│   │   ├── pr-develop-writer.md
│   │   ├── pr-release-writer.md
│   │   └── lore-reviewer.md
│   └── skills/
│       └── verify-build/         # Pre-commit gate: types, tests, boot, bundle
│           └── SKILL.md
│
├── .githooks/
│   ├── commit-msg                # Refuses a message that breaks §11.1
│   └── pre-push                  # Refuses to publish an unsigned commit
│
├── docs/                         # Project documentation
│   └── ARCHITECTURE.md
│
├── app/                          # The example game. Owns the wiring, not the engine
│   ├── tsconfig.json             # Typechecking gate, emits nothing (§10)
│   └── main.ts                   # Builds transports + engine and starts it
│
├── scripts/                      # The repository's own scripts, run as authored (§10)
│   ├── tsconfig.json             # Typechecking gate, emits nothing (§10)
│   ├── pack-check.ts             # npm run test:pack: packs, installs and boots (§10)
│   └── pack-fixture/             # A small world and a check, run against the installed tarballs
│
├── .github/
│   └── workflows/
│       ├── ci.yml                # The commit gate, on every pull request and push to develop or main (§11.3)
│       └── publish.yml           # Publishes every package when a v* tag is pushed (§11.3)
│
├── data/                         # Runtime state — gitignored; the demo stores its players here by default (§6.6)
│   └── mudloom.db                # SQLite database, created on first boot unless MUD_DB_PATH names another (§9)
│
├── packages/
│   ├── shared/                   # @mudloom/shared — the contract, zero deps
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       ├── index.ts          # Re-exports everything
│   │       ├── entities.ts       # IRoomDef, IRoomState, INPCDef, IEnemyDef, IItemDef, ItemPlace, IStat, IGroupPublic, IWorldDef
│   │       ├── engine.ts         # IEngineAPI, MoveResult, TeleportResult, InteractResult, TakeResult, DropResult, CreateItemResult, DestroyItemResult, SetStatsResult, RemoveCharacterResult, PlaceCharacterResult, CreateGroupResult, JoinGroupResult, LeaveGroupResult, SetLeaderResult
│   │       ├── values.ts         # JsonValue, JsonObject, SetValueResult
│   │       ├── events.ts         # ServerToClientEvents, ClientToServerEvents, PROTOCOL_VERSION
│   │       ├── commands.ts       # ICommandDef
│   │       └── match.ts          # matchByName — the one shared function
│   │
│   ├── server/                   # @mudloom/server — the engine. deps: @mudloom/shared only
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       ├── index.ts          # Library entry: GameEngine, its config, the transport seam
│   │       ├── engine/
│   │       │   └── GameEngine.ts
│   │       ├── logging/
│   │       │   └── logger.ts             # ILogger + the console default (§9.8)
│   │       ├── net/
│   │       │   ├── ConnectionHandler.ts
│   │       │   └── transport.ts          # ITransport, ITransportHost — the seam (§7.1)
│   │       ├── persistence/
│   │       │   ├── stores.ts             # IPlayerStore, IItemStore — interfaces only
│   │       │   ├── json-value.ts         # the runtime check behind a player value (§6.2)
│   │       │   └── WriteQueue.ts         # the writes with nothing left to await (§9.3)
│   │       ├── world/
│   │       │   ├── WorldManager.ts
│   │       │   ├── content-files.ts
│   │       │   ├── directions.ts         # the eight compass points and their abbreviations
│   │       │   ├── characters.ts
│   │       │   └── GroupManager.ts       # who is grouped with whom, by id, in memory (§8.3)
│   │       ├── entities/
│   │       │   ├── Room.ts
│   │       │   ├── Player.ts
│   │       │   ├── NPC.ts
│   │       │   ├── Enemy.ts
│   │       │   ├── Item.ts
│   │       │   └── entity-hooks.ts       # runHook + runCommand (§8.1)
│   │       └── commands/
│   │           ├── CommandParser.ts
│   │           ├── CommandRegistry.ts
│   │           ├── CommandLoader.ts
│   │           └── session/       # the only commands the engine ships
│   │               ├── help.ts    #   lists the whole registry, by category
│   │               ├── who.ts     #   lists players in the game
│   │               └── quit.ts    #   closes your own session
│   │
│   ├── storage-sqlite/           # @mudloom/storage-sqlite — the default store implementation, swappable
│   │   ├── package.json          # peer: @mudloom/server; dep: @mudloom/shared
│   │   ├── tsconfig.json
│   │   └── src/
│   │       ├── index.ts          # makeSqliteStores(): the one export app/ needs
│   │       ├── migrations.ts     # append-only SQL migrations, applied in order (§9.5)
│   │       ├── Database.ts       # open, pragmas, migrations, close
│   │       ├── PlayerStore.ts
│   │       └── ItemStore.ts
│   │
│   ├── transport-socketio/       # @mudloom/transport-socketio — the web transport app/main.ts uses
│   │   ├── package.json          # peer: @mudloom/server; deps: @mudloom/shared, socket.io
│   │   ├── tsconfig.json
│   │   └── src/
│   │       ├── index.ts
│   │       └── SocketIOTransport.ts  # node:http + socket.io + static files + /healthz
│   │
│   ├── transport-memory/         # @mudloom/transport-memory — no port, no wire; built for the test suite
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       ├── index.ts
│   │       └── MemoryTransport.ts
│   │
│   ├── transport-telnet/         # @mudloom/transport-telnet — a deliberately minimal demonstration, over node:net
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       ├── index.ts
│   │       └── TelnetTransport.ts
│   │
│   └── client/                   # @mudloom/client — React UI, shipped prebuilt
│       ├── package.json          # devDeps: react, react-dom, socket.io-client, @mudloom/shared; no runtime deps
│       ├── tsconfig.json         # src/, types: ["vite/client"]
│       ├── tsconfig.node.json    # vite.config.ts alone, types: ["node"]
│       ├── tsconfig.lib.json     # node/ alone, types: ["node"]; emits dist/index.js
│       ├── node/
│       │   └── index.ts          # exports clientPath: where dist/web/ is
│       ├── vite.config.ts        # writes the page to dist/web/
│       ├── index.html
│       └── src/
│           ├── main.tsx
│           ├── App.tsx
│           ├── hooks/
│           │   └── useSocket.ts          # Typed hook with ServerToClientEvents
│           ├── components/
│           │   ├── LoginScreen.tsx
│           │   ├── GameLayout.tsx        # the full-viewport shell: header and three columns
│           │   ├── Header.tsx            # logo, connection indicator, Disconnect
│           │   ├── CharacterPanel.tsx    # name, level badge, stats as bars
│           │   ├── StatBar.tsx           # one stat: a bar with a max, a label and number without
│           │   ├── stat-tones.ts         # tint by stat id, neutral fallback; the level badge
│           │   ├── RoomPanel.tsx         # the room bar: name, brief line, exit buttons
│           │   ├── ChatLog.tsx
│           │   ├── Minimap.tsx           # the 3x3 window on the current room and its exits
│           │   ├── Sidebar.tsx           # players, NPCs, enemies and floor items
│           │   ├── GroupPanel.tsx        # the player's group, hidden when there is none
│           │   ├── Inventory.tsx
│           │   ├── ActionIcon.tsx        # the small verb button: an icon, or text for a verb with none
│           │   ├── item-groups.ts        # one row per prototype, with a count
│           │   └── CommandInput.tsx
│           └── styles/
│               └── global.css
│
├── game/                         # World content (imported by server)
│   ├── tsconfig.json             # Typechecking gate, emits nothing
│   ├── world.ts                  # optional: what the world does as a whole — on a join, on a leave, on every pulse (§8.1)
│   ├── rooms/
│   │   ├── town-square.ts
│   │   ├── tavern.ts
│   │   ├── forest-path.ts
│   │   ├── dark-cave.ts
│   │   ├── still-pool.ts
│   │   ├── bone-passage.ts
│   │   └── great-hollow.ts
│   ├── npcs/
│   │   ├── old-merchant.ts       #   prices: the shop's list — see §6.5
│   │   └── tavern-keeper.ts      #   questLines and an onInteract: the quest giver
│   ├── enemies/
│   │   ├── goblin.ts
│   │   ├── cave-rat.ts           #   count: 2 — one definition, two creatures
│   │   ├── blind-crawler.ts      #   count: 2
│   │   ├── ghoul.ts
│   │   └── ogre.ts               #   the boss: returnPulses, fallLine, returnLine
│   ├── items/                    # prototypes, not objects — see §6.1
│   │   ├── rusty-sword.ts        #   verb: equip; respawnPulses, read by behaviour/item-respawn.ts
│   │   ├── healing-draught.ts    #   verb: use; no spawn: used up or dropped as loot, see §9.5
│   │   ├── iron-sword.ts         #   verb: equip; no spawn: made when it is bought
│   │   ├── thighbone-club.ts     #   verb: equip; no spawn: made when the Ogre falls
│   │   └── fountain.ts           #   portable: false
│   ├── behaviour/                # world source the loader never reads
│   │   ├── movement.ts           #   refusal wording shared by the nine movement commands — see §6.4
│   │   ├── provoke.ts            #   game rules the world composes — see §6.5
│   │   ├── combat.ts             #   rounds, defeat and return — the world's rules, see §6.5
│   │   ├── respawn.ts            #   when a defeated creature is due back
│   │   ├── item-respawn.ts       #   when a bare floor is restocked with an opted-in item
│   │   ├── equipment.ts          #   wielding a weapon — see §6.5
│   │   ├── consumables.ts        #   using something up — see §6.5
│   │   ├── loot.ts               #   what a defeated creature leaves, and when it lapses — see §6.5
│   │   ├── party.ts              #   invitations, size limit and following over the group calls — see §8.3
│   │   ├── progression.ts        #   experience, levels, shared rewards and the one published stat list — see §6.5
│   │   ├── purse.ts              #   gold as a stored value, read only
│   │   ├── economy.ts            #   changing gold, and the merchant's trade — see §6.5
│   │   ├── quests.ts             #   a quest's stages, the kill's credit, the giver's answers — see §6.5
│   │   ├── rhythm.ts             #   periods the world counts off the pulse — see §8.2
│   │   └── vitals.ts             #   health as a stored value — see §6.2
│   └── commands/                 # every word about the world itself
│       ├── say.ts
│       ├── tell.ts
│       ├── shout.ts
│       ├── emote.ts
│       ├── look.ts               #   aliases: ['l']
│       ├── go.ts
│       ├── north.ts              #   aliases: ['n']
│       ├── south.ts              #   aliases: ['s']
│       ├── east.ts               #   aliases: ['e']
│       ├── west.ts               #   aliases: ['w']
│       ├── northeast.ts          #   aliases: ['ne']
│       ├── northwest.ts          #   aliases: ['nw']
│       ├── southeast.ts          #   aliases: ['se']
│       ├── southwest.ts          #   aliases: ['sw']
│       ├── interact.ts           #   aliases: ['talk', 'greet']
│       ├── consider.ts           #   aliases: ['x']
│       ├── take.ts               #   aliases: ['get']
│       ├── drop.ts
│       ├── inventory.ts          #   aliases: ['i', 'inv']
│       ├── score.ts
│       ├── attack.ts             #   aliases: ['kill']
│       ├── equip.ts              #   aliases: ['wield']
│       ├── remove.ts             #   aliases: ['unwield']
│       ├── use.ts
│       ├── list.ts
│       ├── buy.ts
│       ├── sell.ts
│       ├── quest.ts
│       ├── flee.ts
│       ├── invite.ts
│       ├── accept.ts
│       ├── decline.ts
│       ├── leave.ts
│       ├── promote.ts
│       ├── gsay.ts               #   aliases: ['gtell']
│       ├── follow.ts
│       ├── assist.ts
│       └── dance.ts
│
└── tests/
    ├── tsconfig.json             # Typechecking gate, outside the root solution
    ├── store-contract.ts         # parameterised suite any store must pass (§9.9)
    ├── transport-contract.ts     # conformance suite every transport must pass (§7.1)
    ├── multiplayer.test.ts       # the suites below are examples, not the full list
    ├── session-grace.test.ts     # the reconnect hold
    ├── command-limits.test.ts    # command length and rate (§13.3)
    ├── pulse.test.ts
    ├── persistence.test.ts
    ├── item-lifecycle.test.ts
    ├── groups.test.ts
    ├── demo-combat.test.ts       # the demo's rules sit in demo-*.test.ts
    └── demo-playthrough.test.ts
```

**The client's colour tokens and typefaces come from a design reference the creator maintains outside this repository, titled "Interfaz MUD en React".** The tokens in `global.css` and both typefaces (IBM Plex Sans, IBM Plex Mono) are taken from it. The layout, the refinement of the palette and the markers are the project's own. The reference itself is written in Spanish; the interface stays English regardless (§13.2).

**The client is a full-viewport shell of a header and three columns, and draws no images.** On a desktop-width screen the shell never scrolls: each side column scrolls on its own and the log scrolls inside the centre. The `image` field of §6.1 is still carried by the contract and still reaches the client; the bundled client does not draw it.

| Region | Contents |
|---|---|
| Header | The logo, a connection indicator, and a Disconnect button, which sends `quit`. |
| Left column | The character: the name with a `LVL nn` badge, then each other stat as a bar when it has a `max` and a label and number when it does not. A bar is tinted by stat id (`stat-tones.ts`: `health`, `experience` and `gold` each have a tone, any other id a neutral one); the engine gives a stat no meaning, so the tint is presentation only. Then the player's group, hidden when there is none, then the inventory, hidden when empty. |
| Centre column | The room bar: the room's name, its brief `description` and one button per exit, with a direction glyph on a compass exit. Then the log, with a Clear button that empties what is on screen and tells the server nothing. Then the command line. |
| Right column | A 3×3 minimap of the current room and its exits only, with a connector drawn only along a real exit. Then players, with the player's own entry marked `(you)`; NPCs, each with a talk button sending `interact`; enemies, which show no description, take a `#01`, `#02` ordinal when several share a name, and have an attack button; and the items on the floor, each with a take button that is hidden when `IItemPublic.portable` is `false`. |

**The name of a character, an enemy or a floor item, and every name in the inventory, is a button that sends `consider <name>`.** Player names, in the room list and in the group panel, are plain text, since no verb is aimed at another player. An inventory row whose item carries a `verb` has one more button sending `<verb> <name>`; the client draws an icon for `equip` and `use` and a text button for any other word. Every button sends the command a player could have typed, so the client resolves nothing itself.

**The log keeps the line breaks and spacing of what it prints.** The engine's line announcing a walked move, a narrative equal to the new room's name that follows `room:update`, is drawn as a `›` waypoint instead of as text.

**The layout is responsive in two steps.** At 1100px wide and below the side columns narrow; at 820px and below the three columns become one scrolling column.

---

## 6. Shared Type System (`@mudloom/shared`)

This package is the contract between server and client. It has no npm dependencies of its own, and it holds **interfaces, types and literal unions, plus the occasional pure function both ends need to agree on**. A literal union states a closed set of cases the same way an `enum` does, but it is erased at compile time rather than carried as a runtime object both ends have to import and agree on — `OutputType` (§6.3) is written this way.

`matchByName` is the only such function: it resolves a typed name against a list of named things — case-folded, then exact match, then prefix, then substring, in that order. The server calls it for characters (`world/characters.ts`) and for items, and world commands call it for the names they resolve themselves, players and shop goods among them. The client does not import it: it sends the name and the server resolves it.

`PROTOCOL_VERSION` (§6.3) is the only runtime constant the package holds.

Interfaces require only the fields the engine reads. Everything else is optional. All game entities support an optional `image`, which the engine passes to the client and the bundled client does not draw.

A world that needs fields the engine does not know about extends the interface:

```typescript
interface Weapon extends IItemDef { damage: number; }
```

### 6.1 Entities (`entities.ts`)

```typescript
// ── Base ─────────────────────────────────────────────

// Common properties for all game entities
export interface IEntityBase {
  id: string;
  name: string;
  description?: string;
  image?: string;              // URL or path to image (optional on all entities)
}

// ── Rooms ────────────────────────────────────────────

// Room definition (exported by game/rooms/xxx.ts)
export interface IRoomDef extends IEntityBase {
  detail?: string;                 // full prose for the world's look; description stays the brief line
  start?: boolean;                 // where a player with no stored room begins
  exits: Record<string, string>;   // direction → roomId
  onEnter?: (playerId: string, engine: IEngineAPI) => void;
  onLeave?: (playerId: string, engine: IEngineAPI) => void;
  onPulse?: (pulse: number, engine: IEngineAPI) => void;  // fires every beat, no player involved
  // No occupant list and no item list: what is in a room is declared by the
  // thing that is in it, or held in the database.
}

// Room state sent to the client (no callbacks)
export interface IRoomState extends IEntityBase {
  detail?: string;                  // look reads the room through getRoom(), which returns this
  exits: string[];                  // available directions only
  players: IPlayerPublic[];
  npcs: INPCPublic[];
  enemies: IEnemyPublic[];          // held apart from npcs
  items: IItemPublic[];             // what is on the floor right now
}

// ── Players ──────────────────────────────────────────

export interface IPlayerPublic {
  id: string;                       // stored player id, stable across sessions
  username: string;
}

// ── NPCs ─────────────────────────────────────────────

export interface INPCDef extends IEntityBase {
  room: string;                     // roomId where it starts each run
  count?: number;                   // how many characters this definition places; one when absent
  dialogue?: Record<string, string>;
  onInteract?: (playerId: string, engine: IEngineAPI) => void;
}

// Dialogue, hooks and spawn room stay server-side. kind is what the client
// switches on to tell this apart from IEnemyPublic — see the prose below.
export interface INPCPublic extends IEntityBase {
  kind: 'npc';
  protoId: string;                  // the definition this character was made from; equal to id for a count of one
  stats?: IStat[];                  // what the world shows about it to its room; absent when none
}

// ── Enemies ──────────────────────────────────────────

export interface IEnemyDef extends INPCDef {
  health?: number;                  // checked at load, read by the demo world, acted on by the engine in no way
  damage?: number;                  // likewise
  // The contract declares no loot and no onDefeat; the demo world adds its own
  // `loot` field to its enemy definitions (§6.5). No aggro either: whether a
  // creature turns on somebody is a game rule, and the world writes it — see §6.5.
}

// Health and damage stay server-side, same as any NPC; only what the world
// puts in stats is published. A sibling of INPCPublic, not a subtype of it:
// the two literals conflict, so the client discriminates on kind rather than
// on which interface a value satisfies.
export interface IEnemyPublic extends IEntityBase {
  kind: 'enemy';
  protoId: string;
  stats?: IStat[];
}

// ── Items ────────────────────────────────────────────

// Item prototype (exported by game/items/xxx.ts). One definition, any number
// of instances: on a floor, in an inventory, carried by two different players.
export interface IItemDef extends IEntityBase {
  spawn?: string[];                 // roomIds seeded with one instance — see §9.5
  portable?: boolean;               // default true; false refuses takeItem
  verb?: string;                    // the one command word this item proposes to its holder; checked at load
}

// One item that exists in the world. `protoId` names the IItemDef it was made
// from; `id` identifies this object. Name, description and image come from the
// prototype.
export interface IItemPublic extends IEntityBase {
  protoId: string;
  portable?: boolean;               // sent only as false, for an item takeItem refuses; a drawing hint
  verb?: string;                    // sent only when the definition declares one; a drawing hint
}

// Where an instance is: the floor of a room, by room id, or a player's pack, by
// player id. An instance is in exactly one of the two. It is the contract's
// name for what the server stores as an item's holder.
export type ItemPlace = { kind: 'room'; id: string } | { kind: 'player'; id: string };

// ── Stats ────────────────────────────────────────────

// One number the world shows about a player or a character. The engine gives it
// no meaning beyond these four fields; a stat with max is drawn as a bar.
export interface IStat {
  id: string;
  label: string;
  value: number;
  max?: number;
}

// ── Groups ───────────────────────────────────────────

// A group of players as everyone in it sees it. members is in join order,
// oldest first, and the leader is always one of them.
export interface IGroupPublic {
  id: string;
  leaderId: string;
  members: IPlayerPublic[];
}

// ── World ────────────────────────────────────────────

// The optional default export of game/world.ts or game/world.js: what the world
// declares about itself rather than about one room or character.
export interface IWorldDef {
  onPlayerJoin?: (playerId: string, engine: IEngineAPI) => void;
  onPlayerLeave?: (playerId: string, engine: IEngineAPI) => void;
  onPulse?: (pulse: number, engine: IEngineAPI) => void;  // fires every beat, no player involved
}
```

**A player's stats are private to that player.** `IStat` is deliberately apart from `IPlayerPublic`, which every occupant of a room receives: a stat reaches the one client it belongs to, as the `player:stats` event (§6.3). The engine does not know what a stat measures. A client draws a stat with `max` as a bar and one without as a label and a number.

**A group is public to its members and built from `IPlayerPublic`.** `IGroupPublic.members` carries each member's public projection and nothing private, in the order they joined, and `leaderId` names one of them. It reaches a client as the `group:update` event (§6.3); how the engine keeps groups is §8.3.

**A character's stats are public to its room.** `INPCPublic.stats` and `IEnemyPublic.stats` carry what the world chose to show about a character, such as a health bar, to everyone standing with it. They arrive inside `room:update` and change through the `character:stats` event (§6.3). They are absent for a character the world never gave any.

**`IWorldDef` is the world's own declaration, and has three members, all optional.** `onPlayerJoin` is what the world does each time a player enters the game; §8.1 gives the moment it fires. `onPlayerLeave` is what it does when that player's session ends, and §8.1 gives its conditions. `onPulse` is what the world does as a whole on every engine beat, with no player attached, whether or not anyone is connected; it is handed the same pulse count a room's `onPulse` is, and §8.2 gives its place in the beat. A rhythm that belongs to the world rather than to one room — health regenerating, a day turning — is written here. The type lives in the contract because world files run type-stripped and may import only `@mudloom/shared`.

**A room reads at two lengths.** `description` is the brief line a client shows beside the room's name — the same weight it carries on an NPC or an item — and `detail` is the full prose the world's `look` prints, falling back to `description` when absent. Only rooms carry `detail`.

**Placement is declared once, by the thing being placed.** `INPCDef.room` says where a character starts; `IRoomDef` carries no occupant list. Where a character stands afterwards is runtime state (§8): `removeCharacter` and `placeCharacter` change it, and every run of the engine puts each character back in the room its definition names.

**One definition can place several characters.** `INPCDef.count` is a positive whole number, one when absent, and a value that is not one fails at load. Each character it places is separate, with its own values, stats and placement. Their ids are the definition's `id` for the first, then `id#2`, `id#3` and so on, and `protoId` on the public shapes is always the definition's id, which is how a world joins a character to its definition. An id names exactly one character across `game/npcs/` and `game/enemies/`, generated ids included, so a duplicate fails at load naming both files.

**A room can also act without anyone asking.** `onEnter` and `onLeave` answer a player's own step through the room; `onPulse` runs on the engine's own beat instead, whether or not anyone is standing there (§8.2).

**An id names one room, and exactly one room is the start.** Both are checked while `game/rooms/` loads, and either one broken is a startup failure naming the two files that disagree:

| Rule | What a violation would otherwise do |
|---|---|
| No two room definitions share an `id` | One of the rooms is discarded, and which one comes down to the order the directory was read in |
| No two room definitions set `start: true` | Players arrive wherever that same read order happened to land |

Failing at load rather than picking a winner is the same rule §6.4 states for two world commands claiming one name: a world that contradicts itself is reported, never resolved by the engine on the creator's behalf. Several entry points into a world — a spawn chosen by class, by origin, by anything — is not expressible: `start` marks one room, and a world that needs more is a change to this contract rather than a second marked room.

**An item's placement is engine state, not world content.** Where a thing is changes while the game runs, so it lives in the database (§9) rather than in a `game/` file: `IItemDef` describes what a rusty sword is, `item_instances` records where each one is. `IItemDef.spawn` is the one exception, read at load and only for a prototype with no instances yet (§9.5).

**`portable` and `verb` on `IItemPublic` are hints for drawing, and the server rule is unchanged.** `portable` is sent only as `false`, for an item `takeItem` would refuse, so a client can leave off a take button; the server answers `not-portable` regardless of what a client sent. `verb` is the one command word an item proposes to whoever holds it, such as `equip` or `use`. `WorldManager` refuses a definition whose `verb` is not a single non-empty word, naming the file and the item, and `toPublic()` passes it through only when declared. The engine gives it no meaning and runs nothing from it: a client may offer a button that sends `<verb> <item name>`, and the command decides what happens. An item with no `verb` offers nothing.

**An item's holder is a room or a player.** Containers and chests do not exist, so the schema names the two holders there are. The demo's shop needs no third: it holds no stock, and makes an instance in a pack when it sells and destroys one when it buys (§6.5). `ItemPlace` is how world code spells one: the engine API takes it to make, destroy and read the values of an instance (§6.2), and the server's `ItemHolder` is an alias of it, so a row can only record a place the world could name.

`IRoomState` keeps `enemies` apart from `npcs` even though `Enemy` is an `NPC` on the server, so the client can render a shopkeeper and a threat differently. `INPCPublic` and `IEnemyPublic` are siblings, not a hierarchy: each extends `IEntityBase` directly and carries its own `kind` literal (`'npc'` / `'enemy'`), so the two form a discriminated union the client switches on rather than two structurally identical shapes distinguished only by which array they arrived in. A value typed as one where the other is expected is a compiler error (`TS2375`), not a value quietly filed under the wrong category.

**The `kind` discriminant is the whole of what the engine claims about enemies, and the claim is about rendering.** The engine has no notion of a creature attacking, becoming hostile, being hurt or being defeated: those are the game's rules, and §6.5 shows a world writing them.

**`health` and `damage` are validated at load and acted on by nothing in the engine.** An enemy whose `health` is not a finite number above zero, or whose `damage` is not a finite number of zero or more, fails `loadWorld()` naming the file and the field; an NPC's stray `health` is not checked. Each is read once per definition at load, and the definition object is left whole. The demo world reads both to run its fights (§6.5).

**The definition side stays a hierarchy; the projection side does not.** `IEnemyDef` still extends `INPCDef` — an enemy has a name, a room, dialogue and an `onInteract` before anything about it differs, and a definition exists to be extended. A projection exists to be told apart, which is what the discriminated union buys on the public side. No `*Def` carries a `kind`: the file's own directory (`game/npcs/` or `game/enemies/`) already says what it is, so a field repeating that would only restate it.

`GameEngineConfig` does **not** live here. It is server-only — the client never sees the game path, a transport's port, or a client build path — so it is exported from `@mudloom/server` (`src/engine/GameEngine.ts`). A transport's own construction options, a port and a client build path among them, live beside that transport instead: `SocketIOTransportOptions` in `@mudloom/transport-socketio` (§7.2), not in `@mudloom/server` at all.

### 6.2 Engine API (`engine.ts`)

`IEngineAPI` and `ICommandDef` are mutually recursive: `execute` takes an `IEngineAPI`, and `getCommands()` returns `ICommandDef[]`. Keeping `IEngineAPI` in its own file, reached only through `import type`, keeps the cycle type-only — TypeScript erases those imports, so it never becomes a module-loading problem. Every import between these three files stays `import type`.

```typescript
import type { IEnemyPublic, IGroupPublic, INPCPublic, IItemPublic, IPlayerPublic, IRoomState, IStat, ItemPlace } from './entities.js';
import type { ChatMessage, GameOutput } from './events.js';
import type { ICommandDef } from './commands.js';
import type { JsonValue, SetValueResult } from './values.js';

// What became of an attempted move.
export type MoveResult =
  | { status: 'moved'; room: IRoomState }
  | { status: 'no-exit'; exits: string[] }
  | { status: 'no-player' }
  | { status: 'broken-world' }
  | { status: 'scheduled' };

// How a move should be carried out, beyond the move itself.
export interface MoveOptions {
  announce?: boolean;
}

// What became of an attempted movePlayerTo: MoveResult with no-room, an id
// naming no room in this world, in place of no-exit.
export type TeleportResult =
  | { status: 'moved'; room: IRoomState }
  | { status: 'no-room' }
  | { status: 'no-player' }
  | { status: 'broken-world' }
  | { status: 'scheduled' };

// What became of an attempted interaction.
export type InteractResult =
  | { status: 'interacted'; character: INPCPublic | IEnemyPublic }
  | { status: 'not-found'; present: string[] }
  | { status: 'no-player' }
  | { status: 'broken-world' };

// What became of an attempted pickup.
export type TakeResult =
  | { status: 'taken'; item: IItemPublic }
  | { status: 'not-found'; present: string[] }
  | { status: 'not-portable'; item: IItemPublic }
  | { status: 'no-player' }
  | { status: 'broken-world' };

// What became of an attempted drop.
export type DropResult =
  | { status: 'dropped'; item: IItemPublic }
  | { status: 'not-carried'; carried: string[] }
  | { status: 'no-player' }
  | { status: 'broken-world' };

// What became of an attempted createItem.
export type CreateItemResult =
  | { status: 'created'; item: IItemPublic }
  | { status: 'no-prototype' }
  | { status: 'no-place' };

// What became of an attempted destroyItem.
export type DestroyItemResult =
  | { status: 'destroyed'; item: IItemPublic }
  | { status: 'not-found' }
  | { status: 'no-place' };

// What became of an attempted setPlayerStats or setCharacterStats.
export type SetStatsResult =
  | { status: 'set' }
  | { status: 'no-target' }
  | { status: 'invalid-stats' };

// What became of an attempted removeCharacter.
export type RemoveCharacterResult =
  | { status: 'removed' }
  | { status: 'not-found' }
  | { status: 'not-placed' };

// What became of an attempted placeCharacter.
export type PlaceCharacterResult =
  | { status: 'placed' }
  | { status: 'not-found' }
  | { status: 'no-room' };

// What became of an attempted createGroup. A player is in at most one group.
export type CreateGroupResult =
  | { status: 'created'; group: IGroupPublic }
  | { status: 'no-player' }
  | { status: 'already-grouped' };

// What became of an attempted joinGroup. no-group is an id that names no
// current group, whether it never existed or has since dissolved.
export type JoinGroupResult =
  | { status: 'joined'; group: IGroupPublic }
  | { status: 'no-player' }
  | { status: 'no-group' }
  | { status: 'already-grouped' };

// What became of an attempted leaveGroup.
export type LeaveGroupResult =
  | { status: 'left' }
  | { status: 'no-player' }
  | { status: 'not-grouped' };

// What became of an attempted setGroupLeader.
export type SetLeaderResult =
  | { status: 'set'; group: IGroupPublic }
  | { status: 'no-group' }
  | { status: 'not-member' };

export interface IEngineAPI {
  sendTo(playerId: string, output: GameOutput): void;
  broadcastToRoom(roomId: string, output: GameOutput): void;

  getPlayer(playerId: string): IPlayerPublic | undefined;
  getPlayerRoomId(playerId: string): string | undefined;

  // Everyone in the game, as public projections.
  getPlayers(): IPlayerPublic[];

  // The room as data. There is no describeRoom beside it: how a room reads is
  // the world's to write, and the world needs the data to write it.
  getRoom(roomId: string): IRoomState | undefined;

  broadcastChat(roomId: string, chat: ChatMessage): void;

  movePlayer(playerId: string, direction: string, options?: MoveOptions): MoveResult;
  movePlayerTo(playerId: string, roomId: string, options?: MoveOptions): TeleportResult;

  interactWith(playerId: string, target: string): InteractResult;

  getInventory(playerId: string): IItemPublic[] | undefined;
  takeItem(playerId: string, target: string): TakeResult;
  dropItem(playerId: string, target: string): DropResult;

  // An instance is addressed by the place it is in and its own id.
  createItem(prototypeId: string, place: ItemPlace): CreateItemResult;
  destroyItem(place: ItemPlace, itemId: string): DestroyItemResult;
  getItemValue(place: ItemPlace, itemId: string, key: string): JsonValue | undefined;
  setItemValue(place: ItemPlace, itemId: string, key: string, value: JsonValue): SetValueResult;

  getPlayerValue(playerId: string, key: string): JsonValue | undefined;
  setPlayerValue(playerId: string, key: string, value: JsonValue): SetValueResult;

  // A character is an NPC or an enemy, addressed by its id.
  getCharacterValue(characterId: string, key: string): JsonValue | undefined;
  setCharacterValue(characterId: string, key: string, value: JsonValue): SetValueResult;
  getCharacterRoomId(characterId: string): string | undefined;
  removeCharacter(characterId: string): RemoveCharacterResult;
  placeCharacter(characterId: string, roomId: string): PlaceCharacterResult;
  setCharacterStats(characterId: string, stats: readonly IStat[]): SetStatsResult;

  setPlayerStats(playerId: string, stats: readonly IStat[]): SetStatsResult;

  // Groups are addressed by ids, never by typed names.
  getGroup(playerId: string): IGroupPublic | undefined;
  createGroup(playerId: string): CreateGroupResult;
  joinGroup(playerId: string, groupId: string): JoinGroupResult;
  leaveGroup(playerId: string): LeaveGroupResult;
  setGroupLeader(groupId: string, playerId: string): SetLeaderResult;
  broadcastToGroup(groupId: string, output: GameOutput): void;

  getCommands(): readonly ICommandDef[];
}
```

`values.ts` holds the types a stored value is written in:

```typescript
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export type JsonObject = { readonly [key: string]: JsonValue };

export type SetValueResult =
  | { status: 'set' }
  | { status: 'no-target' }
  | { status: 'invalid-key' }
  | { status: 'invalid-value' };
```

These are `type` aliases rather than `I`-prefixed interfaces, the one exception to the data-interface convention: a TypeScript `interface` is not assignable to an index-signature type, so state a world declares as an interface would be refused wherever a `JsonValue` is expected.

This is the entire contact a creator's code has with the engine. It is a set of capabilities, not one method per shipped command: `getRoom` returns a room as data and there is no pre-worded `describeRoom`, so `look` is writable in the world's own voice. `IRoomState` is already what every client receives on `room:update`, so nothing leaks.

`getRoom` is also how a command reaches a *player* by typed name: `IRoomState.players` is the candidate list, `matchByName` the rule.

**Undefined, not thrown.** `getPlayer`, `getPlayerRoomId`, `getRoom`, `getInventory`, `getItemValue`, `getPlayerValue`, `getCharacterValue`, `getCharacterRoomId` and `getGroup` return `undefined` when the subject is gone. A player can disconnect between a command arriving and executing.

**`getPlayers()`** returns the public projection of everyone in the game, players held for a reconnection included (§8.1), as a fresh array the caller may keep or change. It is how a hook with no player of its own — the world's `onPulse` — walks the players. It answers an empty list while the engine is not running. `who` reads the same list.

**`broadcastChat`** takes a fully-built `ChatMessage`, timestamp included: it is a transport, not a clock.

**`getCommands()`** returns a `readonly` array — a command reads the registry, never changes it.

**`movePlayer` performs the whole move**: validating the exit, updating both rooms' occupant lists and the player's current room, writing `players.room_id`, and pushing the new room state to the mover's client. A command asks and reacts; it never performs one.

`MoveResult` separates three failures — `no-exit` carries the room's actual exits, `no-player` means they disconnected and there is no socket to answer on, `broken-world` means the world contradicts itself and the engine has already logged it — from `scheduled`, which is not a failure at all (§8.2).

**`scheduled` answers a hook, never a command.** A command a client sent always gets `moved` or one of the three failures above; `scheduled` appears only when the call descends from a hook (§8.1) — made on its stack, after one of its `await`s, or from a timer it started, an in-process command dispatched from it included — and it means the move will happen on the next pulse rather than being nested inside this one. It carries nothing beyond the status, because nothing has moved yet. On an engine that is not running the call answers `no-player` instead, since nothing would drain the queue.

`MoveOptions.announce` sends the destination's **name** — not its description — as `narrative` output to the mover alone, **after `room:update` and before the destination's `onEnter`**. That ordering is why the option lives here: the hook fires inside the same call, so a command narrating afterwards would always be too late. The name alone, because `room:update` has already handed the client the full state. Unset by default, which is what makes a silent teleport expressible; `go` and the eight direction commands pass `{ announce: true }`.

**`movePlayerTo` is the same move reached by room id**, for a world that sends a player somewhere no exit leads, such as a respawn point. It answers `TeleportResult`: the failures of `MoveResult` with `no-room` in place of `no-exit`, since an id naming no room carries nothing a player could act on. From inside a hook it answers `scheduled` and the move lands on the next pulse, and consecutive moves the world orders count against the same limit as `movePlayer`'s (§8.2). Asking for the room the player already stands in answers `moved` with that room's state, runs no hook and notifies nobody. `MoveOptions` means what it means for `movePlayer`.

**`interactWith`** finds the character a player meant and runs what it does. Matching is engine-side (`world/characters.ts` → `matchByName`) against display names, not ids, over both NPCs and enemies — `character` carries whichever `kind` matched. `not-found` carries the names present.

**`takeItem` / `dropItem`** match the same way — against the room's items and the player's inventory respectively — move the instance's holder, write `item_instances`, then send `inventory:update` to the player and `room:update` to the room. `not-portable` answers for a fixed feature the player can see and name.

**Duplicate names are expected, and the first match wins.** Two instances of `rusty-sword` in one room are both `Rusty Sword`; they are interchangeable, so `matchByName` need not tell them apart. `IItemPublic.protoId` is what lets a client stack them into one entry.

**Instances are made and removed by id, not by name.** The caller is world code that already holds the room, the player or the instance it means, so nothing is matched and a failure lists nothing back.

| Call | Answers |
|---|---|
| `createItem` | `created` with the new instance; `no-prototype` for an id that names no item definition in this world; `no-place` for a room the world does not declare, a player who is not connected, and any call while the engine is not running. |
| `destroyItem` | `destroyed` with the instance that went; `not-found` for a place that exists and holds no instance with that id; `no-place` as for `createItem`. |

A player place reaches a connected player only, one held for a reconnection included; an offline player's pack cannot be touched. Both calls take effect at once, including from inside a hook: like `removeCharacter`, there is no step in progress to wait on. `createItem` mints the instance's id itself and the instance is stored, so it survives a restart. Each call sends `room:update` to the room, or `inventory:update` to the player, and runs no hook. The insert and the delete go through the write queue (§9.3), which is serial, so an instance created and destroyed in one turn leaves no row behind. The place is checked at runtime, because world files run type-stripped: anything that is not a `{ kind, id }` naming a room or a connected player answers `no-place`.

**A prototype that declares `spawn` comes back.** Seeding runs at every boot for a prototype with no instance anywhere (§9.5), so destroying the last instance of one makes a fresh one appear in its `spawn` rooms at the next boot. A prototype meant to be consumed, or dropped as loot, must not declare `spawn`.

**Item values follow the rules of player values, on an instance.** `getItemValue` and `setItemValue` address an instance by place and id, and answer as `getPlayerValue` and `setPlayerValue` do: `undefined` for a place that cannot be reached, an instance that is not there or a key never set, and the deep-frozen value otherwise; `no-target`, `invalid-key` and `invalid-value` on a set, under the same check and the same 64 KiB ceiling. Both answer as though nothing were there while the engine is not running. The values are stored with the instance and travel with it when it is taken or dropped, they are never sent to a client, and a destroyed instance takes its values with it and is never written again. A world keeps on an instance whatever belongs to that one object, such as the time loot lapses. Storage follows by the autosave (§9.4), coalesced per instance.

**Player values are opaque to the engine.** The world picks the key and the shape; no key means anything to the engine. A value belongs to one player under one key, and the pair is the whole of its address.

| Call | Answers |
|---|---|
| `getPlayerValue` | The value, or `undefined` for a player who is not in the game or a key never set. What it returns is deep-frozen: a world changes a value by setting it again, never by mutating what it read. |
| `setPlayerValue` | `set`; `no-target` for a player who is not in the game; `invalid-key` for a key that is not a string or is blank; `invalid-value` for a value the check below refuses. |

Both apply to players in the game only, a player held for a reconnection included. The value check runs at runtime, because world files run type-stripped and the compiler never saw what was passed. It refuses anything that would not survive a round trip through JSON unchanged — a non-finite number, a function, a symbol, `undefined`, a cycle, an accessor property, a `Proxy`, an object that is not plain — nesting deeper than 64 levels, and any value whose expanded JSON text exceeds 64 KiB. "Expanded" counts an object reached twice as many times as JSON would write it. What the engine keeps is a private frozen copy, so a world holding the object it passed in cannot edit what the engine holds.

A set changes memory at once and storage follows by autosave (§9.4), so a world may set a value on every pulse without writing on every pulse. Values are read from storage once, in `loadWorld()`; a stored value the check refuses is logged and skipped, and the key reads as never set.

**Player stats are the session's, not the store's.** `setPlayerStats` replaces the whole list that player's client holds, and an empty list is valid: it clears it. It answers `set`, `no-target` for a player who is not in the game, and `invalid-stats` for a blank or duplicate `id`, a blank `label`, a non-finite `value` or `max`, or a `max` that is not above zero; a refused list changes nothing. A successful call sends `player:stats` (§6.3). Stats are not stored: a world that wants them to last keeps the numbers in player values and publishes them again from `onPlayerJoin` (§8.1).

**Characters carry runtime state, held in memory and never stored.** Every run of the engine starts each character in the room its definition names, with no values and no stats. The calls address a character by id, which for a definition with a `count` above one is the instance id (§6.1).

| Call | Answers |
|---|---|
| `getCharacterValue` | The value, deep-frozen, or `undefined` for an unknown character or a key never set. |
| `setCharacterValue` | `set`; `no-target` for an unknown character; `invalid-key` and `invalid-value` under the rules player values follow. Memory only: nothing is written to storage. |
| `getCharacterRoomId` | The room the character stands in, or `undefined` for an unknown character and for one out of the world. |
| `removeCharacter` | `removed`; `not-found` for an id no character has; `not-placed` for a character already out of the world. The character leaves `getRoom` and cannot be interacted with, its values and stats are kept, and clients in its room receive the updated room. |
| `placeCharacter` | `placed`; `not-found` for an id no character has; `no-room` for a room this world does not declare. Places a character that was removed, or moves one that stands elsewhere, and each room that changed is sent its updated state. Placing it where it already stands changes nothing and notifies nobody. |
| `setCharacterStats` | `set`; `no-target` for an unknown character; `invalid-stats` under the rules `setPlayerStats` follows. The list replaces what the character shows and an empty list clears it. |

`removeCharacter` and `placeCharacter` take effect immediately, including from inside a hook: a player's move is deferred because a step of it is already in progress, and a character has no such step. Both last for the current run only.

`setCharacterStats` sends `character:stats` to everyone in the character's room (§6.3), and deliberately not a `room:update`: a value that changes on every hit must not resend the whole room. A character out of the world keeps the list and shows it inside the `room:update` that placing it sends, with nothing sent meanwhile.

**Groups are the engine's record of who is with whom.** A player is in at most one group, and a group always has a leader who is one of its members. Every change takes effect at once, including from inside a hook, and sends `group:update` (§6.3) to the members it affects. Calls take ids: a command that resolves a typed name does it with `matchByName` over `getPlayers()`. §8.3 gives what the engine owns and what the world writes.

| Call | Answers |
|---|---|
| `getGroup` | The player's group, members in join order, a member held for reconnection included; `undefined` for a player who is not connected and for one in no group. |
| `createGroup` | `created` with a group of one, the caller leading; `no-player` for a player who is not connected; `already-grouped`. |
| `joinGroup` | `joined` with the group as it now stands, appended last in join order; `no-player`; `no-group` for an id naming no current group; `already-grouped`, which also covers a player naming the group they are already in. |
| `leaveGroup` | `left`; `no-player`; `not-grouped` for a connected player in no group. The leaver is sent `null` and those still in the group are sent it as it now stands. A leader who leaves hands the lead to the longest-standing member left, and a group nobody is left in ceases to exist, its id naming nothing afterwards. |
| `setGroupLeader` | `set` with the group; `no-group` for an id naming no current group; `not-member` for a player who is not in that group. Naming the current leader answers `set`, changes nothing and sends nothing. |
| `broadcastToGroup` | Delivers a `GameOutput` to every member wherever they stand, a member held for reconnection excepted, as for any delivery to a held player (§8.1). An id naming no group reaches nobody. |

### 6.3 WebSocket Events (`events.ts`)

```typescript
import type { IGroupPublic, IItemPublic, IPlayerPublic, IRoomState, IStat } from './entities.js';

// ── Payloads ────────────────────────────────────────

// Bumped only when a change to these maps breaks compatibility. A client
// whose bundle predates a deploy is rejected rather than left to fail on
// fields that are quietly absent.
export const PROTOCOL_VERSION = 1;

export interface WelcomePayload {
  room: IRoomState;
  playerId: string;              // stored player id, stable across sessions
  protocol: number;
  message: string;
}

export type OutputType = 'narrative' | 'error' | 'system' | 'dialogue' | 'info' | 'combat';

export interface GameOutput {
  type: OutputType;
  content: string;
  from?: string;
}

export interface ChatMessage {
  from: string;
  message: string;
  timestamp: number;
}

// The full public player, and origin/destination as the room's display name.
export interface PlayerNotification {
  player: IPlayerPublic;
  origin?: string;
  destination?: string;
}

// Sent to everyone in the character's room. The list replaces what the client
// holds for that character, and an empty list clears it.
export interface CharacterStatsPayload {
  characterId: string;
  stats: IStat[];
}

// Why a join did not happen. A union rather than a message, so the client can
// act on the case as well as print it.
export type JoinRejection =
  | { reason: 'name-taken' }
  | { reason: 'invalid-name'; detail: string }
  | { reason: 'stale-client'; expected: number }
  | { reason: 'not-ready' }                        // the world has not finished loading
  | { reason: 'full' };                            // the game holds as many players as it was built to (§6.6)

// ── Event Maps (socket.io typed events) ─────────────

export interface ServerToClientEvents {
  'game:welcome': (data: WelcomePayload) => void;
  'game:rejected': (data: JoinRejection) => void;
  'game:output': (data: GameOutput) => void;
  'room:chat': (data: ChatMessage) => void;
  'room:update': (data: IRoomState) => void;
  'room:playerJoined': (data: PlayerNotification) => void;
  'room:playerLeft': (data: PlayerNotification) => void;
  // No payload: @mudloom/shared declares it as a signature that takes
  // nothing, so a client is never told to expect a field under it. Sent
  // ahead of the close that follows it (§7.2, §8.1).
  'game:ended': () => void;
  'inventory:update': (data: IItemPublic[]) => void;
  'player:stats': (data: IStat[]) => void;
  'character:stats': (data: CharacterStatsPayload) => void;
  'group:update': (data: IGroupPublic | null) => void;
}

export interface ClientToServerEvents {
  'player:join': (data: { username: string; protocol: number }) => void;
  'player:command': (data: { input: string }) => void;
}
```

**`ServerToClientEvents` and `ClientToServerEvents` are socket.io's own typed event maps**, the shape its generics want — which is why they stay here, beside the payloads, rather than joining `ServerMessage` and `ClientMessage` in `packages/server/src/net/transport.ts`. That second pair is the closed union every transport switches over; these two type only the one transport built on socket.io itself (§7.2).

**`game:ended` announces that a session is over, and carries nothing beyond that.** A closed connection on its own does not say whether the server ended it or a network dropped it; this event is the difference, and a client reads it rather than guessing. A transport sends it and then closes, in that order by obligation (§7.1); a server *stopping* sends nothing, since every connection is simply cut, so a client dropped that way sends its name again the next time it connects, exactly as one that lost its network would.

**`protocol` is a handshake, not a version banner.** The event maps are shared at build time, so in development the two ends always agree and this field does nothing. In production they can disagree: a browser holding a cached bundle stays connected across a deploy, and without the check the mismatch surfaces as `undefined` fields and silent failures a player reports as "it doesn't work". `stale-client` carries the version the server expects so the client can say what to do about it. The web transport checks it, before a join ever reaches the session (§7.2); a transport with no cached bundle to go stale checks nothing.

**A join for a name that is still connected is refused, whoever sends it.** socket.io reconnects on its own, which is listed as a feature in §4, and a reconnecting player can arrive before their previous connection has been seen to die; the join is then answered `name-taken` until it has. The engine does not try to tell that player apart from anybody else who typed the name: a username is the whole of a player's identity (§9.6), the player id every room shares (`IPlayerPublic.id`) is no secret, and no field a client sends could prove more. So a connected session is never displaced. A world that needs a credential puts accounts in front of `player:join` (§13.5).

**A dropped connection can be held, and a held session is reclaimed by name.** With `reconnectGracePulses` above zero (§6.6) a connection that drops leaves its session in the world for that many pulses (§8.1). The session has no connection left to collide with, so a join for its name reclaims it — a **takeover**, which `ConnectionHandler` carries out against `IPlayerConnection` rather than against anything socket.io-specific: the new connection inherits the `Player`, none of `onLeave`, `onEnter` or `onPlayerJoin` runs, the room is told nothing — no `room:playerLeft`, no `room:playerJoined` — and the new client receives `game:welcome`, `inventory:update`, `player:stats` and `group:update`. That grants nothing a plain join would not: typing a name already claims that player whenever they are offline, which is what a held player is about to be.

**`player:stats` carries the whole list, authoritative and replacing what the client holds** — the rule `inventory:update` and `room:update` already follow. It goes to the one player it concerns. The engine sends it after `inventory:update` on every join and every takeover, even when the list is empty, so a client that stayed open across a departure drops the previous session's numbers; a world's own `setPlayerStats` calls send it again afterwards. The React client draws a stat with `max` as a bar and one without as a label and a number; the telnet transport prints one compact line, and only when its text differs from the last one printed on that connection.

**`character:stats` carries one character's whole list**, replacing what the client holds for it, and goes to everyone in the character's room: what a world publishes about a character is public there, where `player:stats` is private to one player. It is its own message rather than a `room:update` because a value that changes on every hit must not resend the whole room. A client that receives one for a character it does not hold ignores it; the list also arrives inside `room:update` on `INPCPublic.stats` and `IEnemyPublic.stats`, which is how a character placed in a room, or a client joining one, receives it. The telnet transport deliberately prints nothing for it (§7.3).

**`group:update` carries the whole group, or `null` for none**, replacing what the client holds. It goes to each member a change affects, one by one and never to a room, since a group is spread over whatever rooms its members stand in. A player who leaves through `leaveGroup` is sent `null`; members still in the group are sent it as it now stands. The engine also sends it after `player:stats` on every join and every takeover, `null` when the player is in no group, so a client that stayed open across a departure drops the previous session's group, and a reclaimed held session gets its group back. A member whose session ends is not sent `null`, since there is nothing left to correct. The React client draws it as the group panel; the telnet transport prints one line (§7.3). Groups themselves are §8.3.

**`GameOutput.content` is plain text, and that is a decision rather than an omission.** MUDs want colour and emphasis, and the reachable-looking way to get them is markup in the string, rendered with `dangerouslySetInnerHTML` — which turns every player-supplied username and message into an injection site. Formatting, when it arrives, travels as structured fields beside the text and the client renders them; the string itself is never interpreted. Deciding it now costs a paragraph, and deciding it after the first world ships costs a migration of the contract.

`'combat'` is kept apart from `narrative` so a player scanning a busy log can spot the moment something turned on them without reading the words. Nothing in the engine ever sends one: the type exists for the world (§6.5). The engine carries the distinction, the client colours it.

**Usernames are unique**, compared case-folded — across *stored* players, not only connected ones (§9.6). That is what lets `ChatMessage.from` and `GameOutput.from` stay plain usernames.

`PlayerNotification` carries the full `IPlayerPublic` rather than a bare username, because the client has to insert an entry into `IRoomState.players`. `WelcomePayload.playerId` and `IPlayerPublic.id` are the stored player id, which is stable across sessions; the username is the name the player typed, and nothing changes it. `origin` and `destination` are the room's display name, not its id — they exist to be printed.

**Two paths maintain the client's occupant list**: the mover receives the destination's whole `IRoomState`, everyone else patches their existing list from a notification. `room:update` is authoritative — a client receiving one **replaces** its list rather than merging.

Both notification events fire on every move the engine performs — `movePlayer`, `movePlayerTo`, and a move a hook scheduled once it is carried out on the next pulse — not only on joining or leaving the world:

| Event | Sent to | Carries |
|---|---|---|
| `room:playerLeft` | everyone left behind in the room being vacated | `destination` — the room being entered |
| `room:playerJoined` | everyone already in the room being entered | `origin` — the room just vacated |

Both exclude the mover, whose view of the change is the `room:update` sent directly to them. `origin` is absent exactly when a player spawns into the world at login rather than walking in from another room; `destination` is absent exactly when a player disconnects rather than walking out. The field is missing because there is no room to name.

### 6.4 Commands (`commands.ts`)

```typescript
import type { IEngineAPI } from './engine.js';

export interface ICommandDef {
  name: string;
  aliases?: string[];               // 'n' for north
  description: string;
  usage: string;
  category?: string;                // the heading `help` lists it under; orientation only
  execute: (playerId: string, args: string[], engine: IEngineAPI) => void;
}
```

**No prefix.** A player types `look`, `north`, `say hello`. There is no `/` and no chat fallback: input matching no command is an error — `Unknown command 'lok'. Type help to see what you can do.` — never something the player accidentally said out loud. Speech carries the verb: `say hello`.

**`CommandParser.parse()` answers one of three outcomes, not a nullable.**

```typescript
export type ParseResult =
  | { status: 'ok'; command: ICommandDef; args: string[] }
  | { status: 'unknown'; word: string }
  | { status: 'empty' };
```

A nullable would collapse two outcomes that are owed different answers: `unknown` is input naming no registered command — a mistake the player can fix, and the `Unknown command '…'` line above is what shows them the word — while `empty` is a player pressing Enter, and is owed no output at all. `execute()` returns from `empty` in silence and produces the unknown-command error only from `unknown`.

**Commands are synchronous.** `execute` returns `void` and `runCommand` never awaits what it hands back, so an `async` execute — which typechecks, `void` being bivariant as a return type — has its output arrive after that of every command issued behind it, reversing what the player reads as cause and effect. The rejection handler `runCommand` attaches to the returned promise (§8.1) is containment, not support: it keeps an unhandled rejection from taking the process down.

**Where each command lives.** A command belongs to the engine when its subject is the engine, and to the world when its subject is the world.

| Origin | Commands | Location |
|---|---|---|
| Engine | `help`, `who`, `quit` | `packages/server/src/commands/session/` |
| World | `look`, `consider`, `say`, `tell`, `shout`, `emote`, `go`, the eight compass directions, `interact`, `take`, `drop`, `inventory`, `score`, `dance`, `attack`, `flee`, `equip`, `remove`, `use`, `list`, `buy`, `sell`, `quest`, `invite`, `accept`, `decline`, `leave`, `promote`, `gsay`, `follow`, `assist` | `game/commands/` |

All thirty-eight are written: `say`, `look`, `consider`, `dance`, `go` and the eight compass commands, alongside `interact`, `take`, `drop`, `inventory`, `score`, `attack`, `flee`, `equip`, `remove`, `use`, `list`, `buy`, `sell` and `quest`, the eight party commands of §8.3, and the three speech commands below — the whole of the world row this template ships. `tell <name> <message>` resolves its first word with `matchByName` over `getPlayers()` (exact, then prefix, then substring) and speaks privately as dialogue, `You tell X: …` to the speaker and `X tells you: …` to the recipient. `shout <words>` reaches every player online through `sendTo`. `emote <action>` sends `<Name> <action>` to the whole room, the actor included, through `broadcastToRoom`. All three are world code over the existing engine calls; none needed a new primitive. `score` prints the player's name, health, level, gold and wielded weapon, read from the player values the world's join hook, its rewards and `equip` store (§6.5, §8.1); a value it cannot read is said to have no readable record rather than shown as a made-up number.

None of the three engine commands touches world state or assumes what kind of world this is. `look` presumes rooms read as prose, `go` presumes a compass, `take` presumes items — each is a design decision belonging to whoever designs the game.

`help` is the one whose *correctness* depends on knowing the complete set, so only the engine can promise it lists everything. It lists both origins in one output, under one grammar.

**`help` prints a text table with one section per category.** It uses only spaces and line breaks, so it reads the same in a monospace log and over telnet.

| Order | Section | Holds |
|---|---|---|
| 1 | `SESSION` | The engine's own commands, always. |
| 2 | Each world category | The world commands that declare that `category`, sections in the order each category first appears in the registry, rows in registration order. Categories are grouped as written, so `Combat` and `combat` are two sections. |
| 3 | `OTHER` | World commands that declare no `category`. |

Each section is its heading in capitals, a rule of box-drawing characters as wide as the widest line, and its rows; a closing line points to `help <command>`. Every row is the command's `usage` and its `description` in two aligned columns, with one usage column shared by every section. No row is wrapped. A section is never printed empty. Provenance decides the first section and a declared category decides the rest, so a world category named `Session` is still a separate world section. `help <command>` prints the command's name and description, its usage and its aliases, resolving an alias as it resolves a command.

**`ICommandDef.category` is orientation only and changes nothing about how a command resolves or runs.** `CommandLoader` refuses a `category` that is present and is not a non-empty, non-blank string, naming the file and the command. Leaving it out is valid. The demo's categories are World & movement, Social, Party, Combat & items and Character & trade.

**Replacement, not reservation.** The engine registers its three first; the loader registers the world's afterwards, and **a world command with the same name replaces the engine's**. Two *world* commands claiming one name throw at load. The two paths are separate methods on the registry — `registerDefaults()` and `register()` — so provenance is registry bookkeeping rather than something `ICommandDef` declares about itself.

**Registration and loading.** `loadWorld()` reads `game/commands/` through the same `content-files.ts` helper as every other `game/` subdirectory: dotfiles and `.d.ts` declarations are skipped, `.ts` and `.js` are accepted, and names come back sorted, so load order never depends on the filesystem. `game/rooms/` and `game/commands/` are the two directories whose absence is a startup failure — a world with no rooms cannot be entered, and a world whose only verbs are `help`, `who` and `quit` cannot be played. `game/npcs/`, `game/enemies/` and `game/items/` are optional.

An absent directory and a broken placement inside one fail differently, because they are not the same mistake. `game/npcs/` or `game/enemies/` missing entirely places nothing and reports nothing wrong — a world with no characters made no error. A character whose own definition names a room no file under `game/rooms/` declares is a startup failure instead, naming the file, the character's id and the room it named, because that is a contradiction rather than an absence: either the room was renamed or the reference was mistyped, and only the creator knows which.

**Navigation and abbreviation.** `movePlayer` is the engine primitive; which words reach it is the world's business. The template ships `go <direction>` plus the eight compass points — `north`, `south`, `east`, `west` and the four diagonals `northeast`, `northwest`, `southeast` and `southwest` — as nine files. Each is a few lines around one call to the world's `step()` helper, which makes the `movePlayer` call, and each declares its abbreviation: `n`, `s`, `e`, `w`, `ne`, `nw`, `se`, `sw`. `go` declares no alias. `step()` and what a failed step tells the player are written once, in `game/behaviour/movement.ts`, and shared by all nine rather than copied into each, and kept outside `game/commands/` because the loader requires every file there to default-export one `ICommandDef`.

**Eight commands do not oblige a world to eight exits.** `IRoomDef.exits` is a map the room fills in, so a world laid out on four directions never names `northeast` and the command answers `no-exit` with the exits that room actually has — the same answer a player walking into a wall has always had. The diagonals cost such a world four files it never reaches; they save a world that wants them from discovering, one room at a time, that the template only ships half a compass. The client already draws all eight: `Minimap.tsx` walks every direction and every abbreviation into a coordinate, so a diagonal exit maps as a diagonal step with nothing further to add.

Direction *resolution* is engine-side, as part of validating the exit: the direction asked for is matched against the room's own exit names first, and the abbreviations are only a fallback, so a world that genuinely names an exit `n` keeps it.

`aliases` are **declared, never derived by prefix matching**. Commands load in sorted order so that load order never depends on the filesystem, which leaves `s` ambiguous between `say` and `south` under prefix matching. `north.ts` declares `aliases: ['n']` and `northeast.ts` declares `['ne']`; an alias claimed twice fails at load.

The diagonals are the second argument for that rule, and a stronger one than `s`. Under prefix matching `n` is ambiguous between three commands rather than two, and no rule about shortest match or first registered resolves it in a way a player would predict — the abbreviation for `north` would depend on which other directions the world happened to ship. Declared aliases make `n` and `ne` two unrelated words that a file claims outright, so adding `northeast.ts` to a world takes nothing away from `north`.

**A command name or alias containing whitespace is refused at load, naming the file.** The parser reads the first word of a line as the verb, so `sit down` as a name would register and print in `help`, and never match anything a player can type — the vocabulary would advertise a command that cannot run.

### 6.5 Authoring Examples

```typescript
// Minimal room — only required fields
const cell: IRoomDef = { id: 'cell', name: 'Cell', exits: {} };

// Minimal NPC
const guard: INPCDef = { id: 'gate-guard', name: 'Guard', room: 'town-gate' };

// Two creatures from one definition: ids 'cave-rat' and 'cave-rat#2'
const caveRat: IEnemyDef = {
  id: 'cave-rat',
  name: 'Cave Rat',
  room: 'forest-path',
  count: 2,
  health: 8,
  damage: 2,
};

// Full NPC
const merchant: INPCDef = {
  id: 'old-merchant',
  name: 'Old Merchant',
  description: 'An old man with a grey beard.',
  image: '/assets/npcs/merchant.png',
  room: 'town-square',
  dialogue: { greeting: 'Welcome, traveler!' },
  onInteract(playerId, engine) { ... },
};

// Item prototype — one definition, any number of swords
const rustySword: IItemDef = {
  id: 'rusty-sword',
  name: 'Rusty Sword',
  description: 'More rust than sword.',
  spawn: ['dark-cave'],            // one instance, while none exists yet
  verb: 'equip',                   // the button a client may draw on a carried one
};

// A fixed feature of a room: nameable, describable, not carryable
const fountain: IItemDef = {
  id: 'fountain',
  name: 'Stone Fountain',
  portable: false,
  spawn: ['town-square'],
};

// Something meant to be used up or dropped as loot: no spawn, so destroying the
// last one does not bring it back at the next boot (§9.5)
const healingDraught: IItemDef = {
  id: 'healing-draught',
  name: 'Healing Draught',
};
```

Every field beyond `id` and `name` is read by something: `description` and `image` reach the client, `detail` is printed by the world's `look`, `room` places a character, `exits` is walked by `movePlayer`, `dialogue.greeting` is spoken by `interact`, `spawn` seeds the database at load, `portable` is checked by `takeItem` and sent to the client as a hint when it is `false`, `verb` is passed to the client and given no meaning, `count` is how many characters the loader places, and the lifecycle hooks fire at the moments §8.1 defines. `health` and `damage` are validated at load and read by the demo world (below), and by the engine not at all. `IEnemyDef` declares no `onDefeat` and no `loot`; the demo's `loot`, `experience`, `gold`, `returnPulses`, `fallLine` and `returnLine` are fields its world adds to its own enemy definitions and reads itself, as `prices` on a merchant and `questLines` on a quest giver are (§6.5).

**What the world composes on top.** The contract carries no game mechanics. A world that wants one writes it, out of primitives that already exist and with no engine surface added — a goblin in a cave that sometimes answers what a player just did to it. The two files below are abridged from `game/behaviour/provoke.ts` and `game/enemies/goblin.ts`:

```typescript
// game/behaviour/provoke.ts — world source the loader never reads
import type { IEnemyDef, IEngineAPI } from '@mudloom/shared';

import goblin from '../enemies/goblin.ts';

export interface IReactive extends IEnemyDef {
  react: (playerId: string, engine: IEngineAPI, action: string) => void;
}

const enemies: readonly IEnemyDef[] = [goblin];  // the real file lists the cave rat too
const reactions = new Map<string, IReactive>(
  enemies.filter(reacts).map((enemy): [string, IReactive] => [enemy.id, enemy]),
);

function reacts(enemy: IEnemyDef): enemy is IReactive {
  return typeof (enemy as Partial<IReactive>).react === 'function';
}

export function provoke(playerId: string, engine: IEngineAPI, action: string): void {
  const roomId = engine.getPlayerRoomId(playerId);
  const room = roomId === undefined ? undefined : engine.getRoom(roomId);
  if (room === undefined) return;
  for (const present of room.enemies) reactions.get(present.protoId)?.react(playerId, engine, action);
}
```

```typescript
// game/enemies/goblin.ts — the world extends the contract with what it needs
import type { IReactive } from '../behaviour/provoke.ts';

const PROVOCATION: Record<string, number> = { look: 0.15, dance: 0.35, take: 0.45, interact: 0.6 };

const goblin: IReactive = {
  id: 'goblin',
  name: 'Goblin',
  room: 'dark-cave',
  health: 20,
  react(playerId, engine, action) {
    if (Math.random() < (PROVOCATION[action] ?? 0)) {
      engine.sendTo(playerId, { type: 'combat', content: 'The shape comes off the wall, fast, and is gone again.' });
    }
  },
};

export default goblin;
```

```typescript
// game/commands/interact.ts
const result = engine.interactWith(playerId, target);
report(playerId, target, result, engine);
provoke(playerId, engine, 'interact');
```

Three things already in the contract make that work:

| | |
|---|---|
| `getRoom` returns the room as data | including `enemies`, so the world sees who is standing there |
| A `*Def` may be extended | `IReactive extends IEnemyDef`, the same move as `Weapon extends IItemDef` |
| `game/` may hold directories the loader ignores | it walks `rooms/`, `npcs/`, `enemies/`, `items/` and `commands/` by name, so `game/behaviour/` is ordinary source the world imports itself |

The cost is that every command the world wants provocative has to call `provoke` itself; the engine guarantees nothing here, as it does for `movePlayer`. `look`, `consider`, `dance`, `take`, `interact`, `equip`, `list`, `buy` and `sell` each do, after their own output (the goblin's table gives `consider`, `equip`, `list`, `buy` and `sell` no odds, so those provoke nothing today) — a command that forgets simply never provokes anything, silently. `game/behaviour/provoke.ts` also names the enemies it reacts to by importing them directly, so deleting `game/enemies/goblin.ts` breaks that import and fails the build with an error naming the chain: a coupling the world carries, not the engine, and a world with no `game/enemies/` directory at all is unaffected by it.

**Combat is written the same way: in `game/`, out of primitives, with nothing added to the engine.** `game/behaviour/combat.ts` holds the rules and `game/behaviour/respawn.ts` the timetable of returns; `attack` (alias `kill`) and `flee` are ordinary commands over them, and `game/world.ts` runs the rest from its hooks.

| Rule | How the demo world does it | Primitives it uses |
|---|---|---|
| A fight | `attack <name>` picks one enemy in the room; a player fights one at a time and `attack` on another switches. `flee` takes a random exit and ends the fight. | `getRoom`, `matchByName` |
| A round | One every 8 pulses, from the world's `onPulse`. Each fighting player strikes first, in the order fights began, for 4 to 8; then each creature still standing hits one of the players fighting it, for half its `damage` rounded up to its `damage`. | `onPulse`, `sendTo` |
| A creature's health | Starts at its definition's `health` and lives in a character value, published as a `Health` stat, so everyone in the room sees the bar move. | `setCharacterValue`, `setCharacterStats` |
| A player's defeat | The fight ends, health is set to half the maximum, and the player is moved to the town square. The move lands on the next pulse, and `attack` is refused for that one pulse. If the player quits or the engine stops in that pulse, a stored `recovering` player value makes their next join finish the move. | `movePlayerTo`, `setPlayerValue` |
| A creature's defeat | It is taken out of the world and queued; 240 pulses later, or the number its definition gives as `returnPulses`, it is placed back in its starting room at full health. A return that fails is retried a whole return period later, at the cost of one log line each time. A queue left from an earlier run is discarded when the pulse count goes backwards. | `removeCharacter`, `placeCharacter`, `getCharacterRoomId` |
| A leaving player | Their fight ends when their session does. A held, link-dead player stays in the fight and keeps being hit, since the hold ends only when it expires. | `onPlayerLeave` |

Several creatures from one definition fight independently: the world keys every health, stat and return by instance id and reads the definition through `protoId`. Fight and return state live in the world's own memory per engine and, like the character state they act on, are not stored, apart from the `recovering` value above: a restart puts every creature back at full health.

**Equipment, consumables, loot and restocking are written the same way**, in `game/behaviour/equipment.ts`, `consumables.ts`, `loot.ts` and `item-respawn.ts`, over the item lifecycle calls of §6.2 and the player and item values.

| Rule | How the demo world does it | Primitives it uses |
|---|---|---|
| Wielding | The three weapons declare `verb: 'equip'` and the Healing Draught `verb: 'use'`, which is what gives an inventory row its button. `equip <item>` (alias `wield`) takes up a carried weapon, and `remove [item]` (alias `unwield`) puts it away; the weapon stays in the pack. The rusty sword strikes for 6 to 10 where bare hands strike for 4 to 8. `score` shows the weapon, and `drop` lowers a wielded weapon first. | `getInventory`, `setPlayerValue` |
| Using | `use <item>` spends a carried consumable. The Healing Draught heals 25, up to the maximum, and the instance is destroyed; at full health the item is kept. It declares no `spawn`. | `destroyItem`, `setPlayerValue`, `setPlayerStats` |
| Loot | When a creature is defeated, each entry in its `loot` table is rolled on its own: the goblin leaves a Healing Draught half the time, each Cave Rat one time in six, each Blind Crawler one in four, the Ghoul one in three, and the Ogre always leaves a Thighbone Club. The drop is created on the floor with an `expiresAt` item value five minutes ahead, in epoch milliseconds. | `createItem`, `setItemValue` |
| Restock | The Rusty Sword declares `respawnPulses: 480`, a field the world adds to its own item definition as `returnPulses` is added to an enemy's. On every pulse, for each prototype in a hand-kept list in `game/behaviour/item-respawn.ts`, each room its `spawn` names is checked: a floor with none of that prototype starts a countdown, a floor that has one again cancels it, and a countdown that ends on a bare floor creates one there and tells the room `The Rusty Sword lies here once more.` Only the floor counts: a sword in a pack or in another room does not keep it away. The restocked item carries no expiry, so the loot sweep leaves it alone. A `respawnPulses` that is not a positive whole number becomes 1200 pulses. A failed create starts the countdown again from that pulse. Countdowns are held in the world's memory per engine and are discarded when the pulse count goes backwards. The engine's `spawn` still seeds at boot only (§9.5). | `getRoom`, `createItem`, `broadcastToRoom`, `onPulse` |
| Expiry | On the world's slow tick, a sweep destroys every floor item whose `expiresAt` has passed, and gives a loot item found on a floor with no readable expiry a fresh one. A carried item is never swept, and an item set down again keeps the expiry it was dropped with. | `getItemValue`, `destroyItem`, `onPulse` |

**The engine has no combat rules, and these tables are the world's.** Damage ranges, round length, who a creature chooses to hit, where a defeated player wakes, how long a creature stays down, what a draught heals and how long loot lies are all constants and functions in `game/`, and another world would write them differently.

**Progression, gold, the shop, the deep zone and the quest are written the same way**, in `game/behaviour/progression.ts`, `purse.ts`, `economy.ts` and `quests.ts`, with no engine change. The demo is playable from the first login to a boss on the engine's public calls alone.

| Rule | How the demo world does it | Primitives it uses |
|---|---|---|
| Experience | A player value `experience`, a whole number from 0, checked on every read. A defeated creature's worth is the `experience` field on its definition, read once at load. | `getPlayerValue`, `setPlayerValue` |
| Levels | Ten, at cumulative experience 0, 50, 150, 300, 500, 750, 1050, 1400, 1800 and 2250. The level is derived from the experience and never stored. | none: a pure function |
| Health ceiling | A body's maximum is 100 plus 10 for each level above the first. A level-up adds the same amount to the maximum and to current health, so it does not refill a wounded player. A body made fresh is made at the level the experience says. | `setPlayerValue` |
| The stat list | One function builds the whole list, in the order Health, Level, Experience, Gold, from the stored values; every change to any of them publishes through it. Experience carries the next level's threshold as `max`, and none at the last level; Gold carries none. A value that cannot be read leaves its stats out. | `setPlayerStats` |
| Gold | A player value `gold`, a whole number never below zero. Every change goes through one function that refuses a change that would take the purse below zero, so a kill, a purchase and a sale hold the rule in one place. A creature's purse is the `gold` field on its definition. | `getPlayerValue`, `setPlayerValue`, `setPlayerStats` |
| Sharing a kill | On a kill the recipients are the killer and every member of the killer's group standing in the creature's room. Experience and gold are each divided on their own: every recipient gets the whole-number floor of an equal part, and the remainder goes to the killer. A part of zero is left off. A player outside the group is owed nothing. | `getGroup`, `getPlayerRoomId` |
| The shop | The Old Merchant's `prices` field lists items, a price and whether he sells each. `list`, `buy` and `sell` work only while he stands in the player's room, asked of the engine on every call. `buy` charges first and then makes the item in the player's pack, refunding the charge if that fails. `sell` destroys the item first and then pays half the price, rounded down, putting a fresh copy back if that fails. The weapon in hand is refused, and an item with no entry is not bought. Stock is unlimited. A Healing Draught costs 12 and an Iron Sword 60; he pays 6 and 30 for them, and 5 for a Rusty Sword, which he does not sell. | `getCharacterRoomId`, `getInventory`, `createItem`, `destroyItem` |
| The zone | Three rooms past the Dark Cave: the Still Pool, the Bone Passage and the Great Hollow, each defined as any room is. The Still Pool holds two Blind Crawlers from one definition, the Bone Passage a Ghoul, the Great Hollow the Ogre. | `count` on a definition |
| The boss | The Ogre has 220 health and a `damage` of 24, so it hits for 12 to 24. It is worth 300 experience and 100 gold, always drops a Thighbone Club, and returns 1200 pulses after it falls. Its `fallLine` is sent to the whole room when it falls, after the plain line the killing blow already printed, and its `returnLine` to the Great Hollow when it returns, in place of the plain `The Ogre is back.` Nothing makes a group stronger: a creature still strikes once a round at one of its attackers, so a party shares the blows. | `removeCharacter`, `placeCharacter`, `createItem`, `broadcastToRoom` |
| The quest | "The Thing in the Hollow" is one player value, `quest:hollow`, holding the stage `accepted`, `slain` or `rewarded`; no value means not started. `interact` with the Tavern Keeper takes it up. When the Ogre falls, every recipient of the kill at `accepted` moves to `slain`; one who had not taken it up gets no credit. Speaking to her at `slain` writes `rewarded` first and only then pays 200 experience and 150 gold, so a second claim, in the same session or after a reconnect or restart, finds `rewarded`. `quest` shows the stage from anywhere. A stored value that cannot be read is left as it is and reported, never overwritten. | `setPlayerValue`, `getPlayerValue`, an `onInteract` hook on the character, `sendTo` |

**Experience and gold are settled on join.** A newcomer, and a player saved before the world counted either, reads as 0 with nothing written. A stored value that fails its check is replaced with 0 at the join and nowhere else, and the engine's hook containment logs it, because progress lost does not come back by itself the way a wound does.

**The world extends the contract with fields the engine ignores.** The loader takes the fields `INPCDef`, `IEnemyDef` and `IItemDef` declare and leaves the rest of the object whole, so a definition carries what is true of that creature, merchant or weapon in its own file. `onInteract` is not among them: `INPCDef` declares it and the engine calls it (§8.1).

| Field | On | Read by |
|---|---|---|
| `experience`, `gold` | an enemy definition | combat, once at load, because a defeated creature is out of every room's list by the time it is paid |
| `loot` | an enemy definition | loot |
| `returnPulses`, `fallLine`, `returnLine` | an enemy definition | combat and the return queue |
| `react` | an enemy definition | provocation (above) |
| `prices` | the merchant | the trade functions |
| `questLines` | the quest giver | the quest functions, which are handed the giver rather than importing it |
| `minDamage`, `maxDamage` | a weapon prototype | equipment |
| `heals` | a consumable prototype | consumables |
| `respawnPulses` | an item prototype | restocking |

Each is checked rather than believed when read: the files run type-stripped, so a malformed field costs that creature its reward or that merchant a line of his list, and never a kill or a sale.

**The import graph runs one way.** `purse.ts` imports nothing of the world's; `progression.ts` reads it and builds the stat list; `economy.ts` changes gold and publishes through `progression.ts`; `quests.ts` sits below `combat.ts`, which calls it when a creature falls. Two files that import each other would not load, so a reader that two layers need goes in the lower file.

**Nothing here is stored beyond player values and item instances.** Experience, gold and the quest stage are player values and follow the autosave rules of §13.4; a bought sword or a dropped club is an item instance. Fights, returns and the party are the world's memory and start empty after a restart. Where the engine forgets players on leave (§6.6), the player values and carried items go with the session as well.

### 6.6 Creator Entry Point (`app/main.ts`)

`app/main.ts` is the creator's file rather than the engine's. The sketch below is its core, abridged, in its default mode, which stores players in a file: the real file also reads `MUD_NAME`, `PORT`, `MUD_DB_PATH` and `MUD_MAX_PLAYERS` from the environment, switches the three lines marked below when `MUD_DB_PATH` is `:memory:`, and installs the shutdown handlers described below.

```typescript
import { join } from 'node:path';

import { clientPath } from '@mudloom/client';
import { consoleLogger, GameEngine } from '@mudloom/server';
import { makeSqliteStores } from '@mudloom/storage-sqlite';
import { SocketIOTransport } from '@mudloom/transport-socketio';

// One logger for the process, handed to the engine and to the stores.
const logger = consoleLogger;

// Anchored to this module rather than to the working directory, which differs
// between launch modes. This file runs as authored in every mode (§10), so
// its own location never moves.
const root = join(import.meta.dirname, '..');

const engine = new GameEngine({
  name: 'Mudloom',
  gamePath: join(root, 'game'),
  logger,
  transports: [
    new SocketIOTransport({
      port: 3000,
      clientPath, // from @mudloom/client: the prebuilt page, dist/web/ in that package
    }),
  ],
  stores: makeSqliteStores({ dbPath: join(root, 'data', 'mudloom.db'), logger }), // MUD_DB_PATH=:memory: opens ':memory:'
  reconnectGracePulses: 120, // MUD_DB_PATH=:memory: 0
  forgetPlayersOnLeave: false, // MUD_DB_PATH=:memory: true
  commandLimit: { commands: 20, perPulses: 8 },
  maxPlayers: 100, // MUD_MAX_PLAYERS
});

await engine.loadWorld();
await engine.start();
```

| Option | Default | Meaning |
|---|---|---|
| `name` | — | The MUD's name. |
| `gamePath` | — | Absolute path to the world content directory. |
| `transports` | — | The transports the engine is reachable through (§7). |
| `stores` | — | The storage implementation, built by the caller (§9.3). |
| `logger` | console | Where the engine's own output goes (§9.8). |
| `pulseMs` | `250` | How often the engine beats, in milliseconds (§8.2). From 1 up to the largest delay a Node timer takes; a value outside that range, below 1 included, throws at construction. |
| `valueFlushMs` | `5000` | How often unsaved player values are written, in milliseconds, from 1 up to the largest delay a Node timer takes (§9.4). A value outside that range throws at construction. |
| `reconnectGracePulses` | `0` | How many pulses a session is held after its connection drops, before it is ended (§8.1). `0` holds nothing: a dropped connection ends its session at once. A whole number from 0 up; anything else throws at construction. |
| `forgetPlayersOnLeave` | `false` | Whether a player exists only as long as their session. When `true`, a session's end — `quit`, a drop with no hold, a hold running out — runs `onLeave` and `onPlayerLeave` as usual, then destroys every item the player carries, drops their values from memory and deletes their stored row and values; the next join under that name is a new player with a new id, in the start room, carrying nothing (§9.6). A value that is not a boolean throws at construction. |
| `commandLimit` | none | The most command lines one session may send, as `{ commands, perPulses }` (§13.3). Absent means no limit. Both fields are whole numbers from 1 up; anything else throws at construction. The `CommandLimit` type is exported from `@mudloom/server`. |
| `maxPlayers` | none | The most players the game holds at once (§9.6). Absent means no limit. A safe whole number from 1 up; anything else throws at construction. A join over it is answered `game:rejected` with `full` (§6.3). |

**Configuration comes from the environment, paths from the module.** `MUD_NAME`, `PORT`, `MUD_DB_PATH` and `MUD_MAX_PLAYERS` are read from `process.env`, falling back to `Mudloom`, `3000`, `data/mudloom.db` and `100`; an empty variable counts as absent, a `PORT` that is not a number from 0 to 65535 is reported and replaced by the fallback, and so is a `MUD_MAX_PLAYERS` that is not a whole number of at least 1. `PORT` is handed to `SocketIOTransport`, the same way it would be handed to whichever transport a creator chose instead. `PORT` keeps the unprefixed name every PaaS already sets; what belongs to this project rather than to convention takes `MUD_`. The paths stay anchored to `import.meta.dirname`: they describe the repository's shape, not its configuration.

**Shutdown is the creator's to wire, and the template wires it.** `main.ts` handles `SIGTERM` and `SIGINT` by calling `engine.stop()` and exiting — once, so a second signal does not start a second teardown, and behind a grace timer after which it exits anyway. The process in production is stopped by a signal from Docker, systemd or an orchestrator; without a handler a deploy kills the queued writes §9.3 promises to drain and leaves the WAL unclosed.

**There is no `dbPath` here.** The engine never opens a database, so a path to one is not its option to take; it belongs to `makeSqliteStores`, which is the only code in the repository that knows SQLite exists. A creator who swaps `@mudloom/storage-sqlite` for a store for Postgres passes a connection string to their own factory and this table does not change.

**There is no `port` or `clientPath` here either, and for the same reason.** A port belongs to whoever opens one, and `gamePath` aside, the engine opens none: both are construction options of `SocketIOTransport` (§7.2), the transport that has a port and serves a client build. A transport with neither — `MemoryTransport` — takes no such options at all, and one with its own, unrelated pair — `TelnetTransport`'s `port` and `maxLineBytes` — takes those instead. The engine holds a list of `ITransport` and never asks any of them what they were built with.

**`stores` and `transports` share the one rule: neither has a default.** A default for either would mean this file — or, worse, the engine itself — importing an implementation and choosing one on the creator's behalf, which is the whole of what declaring each as a seam exists to prevent. Requiring them costs the lines above and buys an engine that cannot know what it is storing to or reachable through. An empty `transports` list is legal and starts an engine nobody can reach, which is ordinary state rather than a failure (§7).

**`pulseMs` sets the engine's own heartbeat**, not a rate anything else in the world is measured in: a room that wants a longer period counts it off the pulse instead of asking the engine for a second clock (§8.2).

**`valueFlushMs` is the creator's trade between disk traffic and progress at risk.** It is the interval at which the engine writes player values that changed since the last write; it is independent of `pulseMs` and the two never share a timer (§9.4).

**`MUD_DB_PATH` picks between two modes, and the template stores players by default.** Unset or empty, `app/main.ts` opens the file `data/mudloom.db`, anchored to the module, which the store creates on first boot; `forgetPlayersOnLeave` is off and `reconnectGracePulses` is `120`: players are stored and resume across reconnections and restarts. Set to another path, the stores open that path and behave the same way; the path is read as given, so a relative one is relative to the working directory. Set to `:memory:`, `app/main.ts` opens `':memory:'`, builds the engine with `forgetPlayersOnLeave: true` and `reconnectGracePulses: 0`: a dropped connection or a `quit` ends that character for good, a restart wipes everything and no file is created. Forgetting is what makes the `:memory:` mode fit a public demo: the store does not grow with every name ever typed, and no offline character is left for someone else to claim by typing its name, since identity is the username alone (§9.6).

**`reconnectGracePulses` is counted in pulses, so it scales with `pulseMs`.** The template passes `120` from `app/main.ts` unless `MUD_DB_PATH` is `:memory:` — thirty seconds at the default rate — and `0` in that mode, since a game that forgets its players has nothing to hold. The engine's own default is `0`, which holds nothing.

**`commandLimit` is counted in pulses too, so it scales with `pulseMs`.** The template passes `{ commands: 20, perPulses: 8 }` from `app/main.ts` — two seconds at the default rate, ten commands a second sustained. The engine's own default is no limit.

**`maxPlayers` counts the players seated plus the joins still waiting on the store**, so joins arriving in the same turn cannot all slip under the cap. A player held for reconnection still counts. The template passes `100` from `app/main.ts`; the engine's own default is no limit.

**`gamePath` is expected to be absolute**; a relative value resolves against the process working directory, which is not the same under every launch mode. Anchoring to `import.meta.dirname` is what keeps one expression correct in development and in production: `app/main.ts` runs as authored in every mode (§10), so the module's own location never moves. The default `dbPath`, `data/mudloom.db`, is anchored the same way, and only a path given in `MUD_DB_PATH` is taken verbatim. The `clientPath` passed to `SocketIOTransport` is not anchored here at all: `@mudloom/client` exports it, resolved from its own module to its `dist/web/`, so it is correct wherever the package is installed.

`SocketIOTransport`'s own `clientPath` may legitimately be absent in development, where Vite serves the client on 5173 and proxies `/socket.io` to the port this transport binds; static requests to the transport itself simply 404. A `clientPath` whose `dist/web/` has not been built serves nothing: `npm run build` has to have run.

`loadWorld()` reads `game/` — including the optional `world.ts` or `world.js` at its root (§8.1) — reads the stores it was given, reconciles stored rows against the world it just read (§9.2), seeds any item prototype that has no instances (§9.5) and reads every stored player value once (§9.3). Opening the database and applying migrations happen inside the store implementation, before it is handed over — by the time the engine has one, it is usable, which is why `loadWorld()` can read it. `start()` is `async`: it calls `open()` on the stores, which does nothing on stores that are already open and reopens ones a `stop()` closed, then starts each transport in turn and resolves once every one is accepting connections, each transport's own `start()` guaranteeing that in turn; an engine given no transports resolves having opened none. `stop()` closes every transport and the stores, and leaves the engine startable again. A transport that has a port — `SocketIOTransport`, `TelnetTransport` — exposes its own `getPort()`, which is how the test suite avoids collisions between parallel test files; the engine itself has no such method, since it may hold several transports or none.

---

## 7. The Transport Seam

`@mudloom/server` holds no socket and opens no port. It declares what it needs from a transport in `packages/server/src/net/transport.ts`, and is handed an implementation at construction — a list, under `GameEngineConfig.transports` (§6.6) — exactly as it is handed its stores (§9.3). Whoever constructs the engine chooses the protocol; the engine never learns which one was chosen.

### 7.1 The Contract

Five pieces, all in `transport.ts`:

| Piece | What it is |
|---|---|
| `ServerMessage` | Everything the engine can say, as one closed union keyed on `type`, carrying each payload whole under `data` in the shape `@mudloom/shared` already declares. |
| `ClientMessage` | Everything a client can say, once a transport has read it off the wire and parsed it: `player:join` and `player:command`. |
| `IPlayerConnection` | One live connection as the engine sees it — an id for log lines, `send()`, and `close()` — indexed by the object itself rather than by the id, so two transports numbering their own connections from 1 can never collide. |
| `IHealthSnapshot` | The three numbers a health route reports: `ready`, `players`, `rooms`. Read per request rather than held, because readiness flips when the world finishes loading. |
| `ITransport` | The implementation the engine is handed: `start(host)` and `stop()`, neither taking a port — a port belongs to whoever has one. |

**The host.** `start(host: ITransportHost)` is where the inversion resolves: a transport is constructed outside the engine, so the handlers it dispatches to, the logger it writes through, and the numbers a health route answers with are not its own — they arrive at the moment the engine starts it. `ITransportHost` carries `received()` and `disconnected()`, the engine's own `logger`, and a `health()` provider a transport with nowhere to publish it never has to call.

**Six obligations, written on the methods that bind them. The conformance suite every implementation runs — `tests/transport-contract.ts`, driven against all three transports by `tests/transport-conformance.test.ts` — exercises five of them; obligation 2 is skipped on purpose, since it is a promise the host makes about itself and a battery driven against a transport has nothing on that side of the seam to test:**

1. `disconnected()` always arrives. Every connection that dies reaches it exactly once, whatever ended it — the client dropped, the transport stopped, or the engine called `close()`.
2. A connection the host never heard of is ordinary there, not an error. An open-then-silent connection and a reconnection's dropped socket both produce one.
3. `close()` flushes before it cuts. Whatever was handed to `send()` reaches the wire before the connection ends.
4. `send()` never throws, and after `close()` it does nothing. A delivery that fails costs that one connection, never the caller or the broadcast it was halfway through.
5. Order is preserved per connection. Nothing is promised about order between two different connections.
6. `close()` is idempotent. A second call does nothing, and in particular produces no second `disconnected()`.

**Two axes, transport and storage, and one pattern between them.** `transports` and `stores` (§9.3) are both required with no default, both a pair of interfaces the engine declares and never implements, and both handed to it already built by whoever constructs it — a default on either would mean the engine importing an implementation and choosing one for every caller, which is the whole of what declaring each as a seam exists to prevent. Where the two differ is shape rather than rule: `transports` is a list, and an empty one is not a broken engine but ordinary state a test that drives the engine directly passes through every time; `stores` is a single required object, since a running game needs exactly one place its state lives, never zero and never several at once.

### 7.2 The Web Transport (`SocketIOTransport`)

`SocketIOTransport`, in `packages/transport-socketio/src/SocketIOTransport.ts`, is the transport `app/main.ts` runs on. It uses `node:http` directly, with a custom static file middleware, and attaches socket.io to the same server — so the game and the page it is played on share a port and an origin, which is what lets it skip a CORS entry entirely:

```typescript
// SocketIOTransport.serveStatic, abridged
const decoded = decodeURIComponent(pathname);              // a malformed escape answers 404
const filePath = join(root, decoded === '/' ? '/index.html' : decoded);

if (!filePath.startsWith(root + sep)) {                    // containment, checked after the join
  notFound(res);
  return;
}

try {
  const data = await readFile(filePath);
  const mime = MIME[extname(filePath).toLowerCase()] ?? 'application/octet-stream';
  send(res, 200, mime, data);                              // always with a Content-Length
} catch {
  notFound(res);                                           // every read failure is the same 404
}
```

`root` is `clientPath` resolved once at construction, and `pathname` is the request URL with its query string removed, so a cache-busting `?v=2` never becomes part of a filename. `MIME` covers `.html`, `.js`, `.css`, `.json`, `.svg` and `.png`; any other extension is served as `application/octet-stream`. There is no single-page fallback and no directory listing.

The URL is attacker-controlled. `join()` normalises `/../../etc/passwd` into a valid location outside `root`, so containment is verified **after** the join, and percent-encoding is decoded **before** that check — otherwise `%2e%2e%2f` slips past. The comparison is against the root plus a path separator, not a bare prefix: a sibling directory whose name merely starts with the root's would pass a bare `startsWith`.

One route is answered before the static handler: `/healthz` answers a JSON body carrying a `status` (`ok` or `loading`, from the snapshot's `ready`), an `uptime` in whole seconds, and the `players` and `rooms` counts — 200 once the world has loaded, 503 before that, which is the distinction a readiness probe exists to make. The route matches on the path alone and answers any request method, so a file named `healthz` in a client build can never impersonate it. The player count is every session in the world, held sessions included. Status, uptime and counts, nothing else — no names, no paths, no configuration — and unauthenticated, because an orchestrator has to reach it before anything else is up (§13.3).

**The protocol gate lives here, not in the session.** `player:join` carries a `protocol` number, and this transport checks it against `PROTOCOL_VERSION` before the fields around it are trusted at all, answering `game:rejected` with `stale-client` and never calling `ConnectionHandler` when the two disagree (§6.3). It belongs here because what it answers for is a fact about how this page is delivered — a cached browser bundle outliving the deploy that changed the contract — not about a session. A transport with no bundle to go stale, telnet among them, checks nothing and has no `protocol` field to check.

**One message is capped at 16 KiB.** The transport passes `maxHttpBufferSize` to socket.io, in place of its 1 MB default, so a frame no command could fill never reaches the parser. The command length limit itself is not here: it is in the session and holds for every transport (§13.3), and the cap is sized from it so that every line the session allows still arrives to be run or refused there. Over a websocket an oversized frame closes the connection, which reaches the engine as `disconnected()` like any drop; over long-polling the POST is answered 413.

**A session ends the same way regardless of who is watching.** `quit` sends a goodbye, then `game:ended`, then closes the connection (§8.1); `game:ended` is a `ServerMessage` with no `data`, sent ahead of the close so obligation (3) is what gets it read rather than a race with the connection closing under it. Every other `ServerMessage`, `character:stats` and `group:update` included, is emitted under its own name with its payload unchanged. This transport turns `game:ended` into a bare `emit('game:ended')`, which is what lets the client tell a server-ordered ending apart from a dropped network — the two arrive as the same bare `disconnect` event otherwise. `send()` writes nothing once the socket has left the namespace, even while the wire is still open. A server *stopping* does not send it — `stop()` closes every connection without a word — so a client dropped that way still sends its name again the next time it connects, exactly as one that lost its network would.

### 7.3 Other Transports, and an Open Question

`MemoryTransport` (`@mudloom/transport-memory`) shares nothing with the socket.io transport beside the interface: no port, no wire, no library underneath. A `send()` is an array append and a client message is a direct call, so a test built on it that fails found a bug in the engine rather than in a network. It is what the seam's own conformance suite runs against, and what most of the test suite drives the engine through.

`TelnetTransport` (`@mudloom/transport-telnet`) speaks a stream of text over `node:net`, written for a bare client (`nc localhost <port>`) rather than for a terminal's own telnet, whose option negotiation it discards rather than parses. It exists to demonstrate that the seam holds for a protocol with no framing, no handshake and no rooms of its own — not to be a good way to play, and its own header says so.

**It ends a connection whose line never finishes.** When more than `maxLineBytes` bytes — 4096 unless `TelnetTransport` is built with another value, counted in UTF-8 bytes — are buffered without a line break, it writes `That line is too long. Closing.` and closes the connection. The session's own limit (§13.3) still holds on this transport, but it counts UTF-16 code units, so telnet can stop a line sooner: a line of three-byte characters reaches 4096 bytes at about 1365 characters, short of the 2048 the session allows. A line that arrives whole, line break included, in one read is passed on whatever its size and is answered by the session.

**It strips control characters from everything it writes**, text players type, such as chat, included: C0 controls except TAB and line breaks, DEL, the C1 range, and any CR that is not part of a CR LF. The printable remainder of an escape sequence stays visible.

**It prints nothing for `character:stats`, on purpose.** The event can fire on every hit, and a stream of text can only append, so printing it would flood the terminal with what the world's own combat lines already narrate. `player:stats` is printed, as one line and only when it changes.

**It prints `group:update` as one line, and only when the group changes.** `Group: Ada (leader), Ben` lists the members in the order the engine sends them, the leader marked in place. A group that becomes empty prints `You are not in a group.` once, and only after a line that named a group, so the `null` that follows every welcome prints nothing. `MemoryTransport` stores the message whole, like any other.

**What it gives up is a renderer, and that is the open question.** A `ServerMessage` carries state — `IRoomState`, `GameOutput` — because the client that receives it resolves no business logic and needs the state itself rather than a sentence about it; the React client is what turns that state into prose, a layout and colour. A terminal wants the sentence already made, so a decent telnet client needs something that decides what a room reads like, what is worth repeating after a move, how a shopkeeper reads apart from a threat — a renderer `TelnetTransport` does not have and does not pretend to. Whether such a renderer belongs in this repository, and where, is not decided here.

---

## 8. Entity System (Server)

The diagram below lists the fields each server class holds, by role rather than by exact declaration.

`Room`, `Player`, `NPC` and `Item` each stand on their own: nothing mirrors `IEntityBase` with an abstract base class. The one inheritance is `Enemy extends NPC`, matching `IEnemyDef extends INPCDef` — an enemy has a name, a room, dialogue and an `onInteract` before anything about it is different.

```
    Room                        Player                      NPC
    id, name, description?      id, username                id, protoId, name
    detail?, image?, start      connection (replaceable)    description?, image?
    exits                       currentRoomId               authoredRoomId, roomId
    onEnter?, onLeave?          inventory: Item[]           dialogue?, onInteract?
    onPulse?                    stats: IStat[]              values, stats
    players, npcs, enemies                                     │
    items: Item[]                                              Enemy
                                                               health?, damage?

    Item
    id, protoId, name, description?, image?, portable, verb?, values
```

Server classes are **internal** (not exported to the client). The client only sees the `*Public` and `*State` interfaces from `@mudloom/shared`. All optional properties in the interfaces are reflected as optional in the classes.

The shape is flat, and stays flat: a deeper hierarchy — an abstract `Entity`, a `Living` carrying health and an inventory — would only serve rules the engine does not have.

**A character is not fixed.** Its definition fields never change while the game runs, but each `NPC` also holds runtime state: the room it stands in now (absent while it is out of the world), the values the world keeps on it, and the stats it shows. That state lives in memory only. Each run of the engine restores every character to its authored room with no values and no stats, so nothing about a character is stored, and the definition stays the single source of truth for where it starts. `removeCharacter` and `placeCharacter` (§6.2) change the placement; `Room` keeps its occupant lists in step, and an instance made by `count` is a separate `NPC` with its own state.

`Room` places a character with **`addCharacter`, one entry point**, not an `addNPC` beside an `addEnemy`: since `Enemy extends NPC` both would accept an enemy, and sorting on `instanceof Enemy` makes a misfile unreachable. `getNPCs()` and `getEnemies()` return the categories apart for `toState()`; `getCharacters()` returns both together, which is what `interact` searches — a player typed a name, not a category.

`Room` holds items with `addItem` / `removeItem`, and `Player` an `inventory` with the same pair. Both mirror `item_instances` in memory: loaded with the world, written through on every change of holder, creation and destruction, while an instance's values are saved by autosave (§9.4). An `Item` also holds the values the world keeps on that instance.

`NPC.toPublic()` builds `INPCPublic`, with `kind: 'npc'` — but is declared to return `INPCPublic | IEnemyPublic`, not `INPCPublic` alone. That is a consequence of §6.1 rather than a loose signature: `IEnemyPublic` is a sibling of `INPCPublic`, not an extension of it, so a reference typed `NPC` may be holding an `Enemy`, and an override narrowing to `IEnemyPublic` only typechecks against a base declaration wide enough to contain it. `Enemy` overrides `toPublic()` rather than inheriting it, and its own signature narrows to `IEnemyPublic` alone, building `kind: 'enemy'` instead. Either projection carries the base entity fields, `kind`, `protoId` (the definition's id) and `stats` when the world has published any; dialogue, hooks, spawn room, values, health and damage stay server-side.

### 8.1 Entity Lifecycle Hooks

`onEnter`, `onLeave` and `onPulse` on `Room`, `onInteract` on `NPC`, and `onPlayerJoin`, `onPlayerLeave` and `onPulse` on the world definition share one containment: `runHook`, beside the `runCommand` that lives in the same file, `packages/server/src/entities/entity-hooks.ts`. Neither `GameEngine.movePlayer`, `ConnectionHandler` nor `GameEngine.interactWith` invokes a definition's hook directly; the first two call `room.runEnterHook` / `room.runLeaveHook`, the engine's own pulse loop calls `room.runPulseHook` and `WorldManager.runPulseHook` the same way, `interactWith` calls `character.interact()`, which is `NPC`'s own route to `runHook` for `onInteract`, and a join calls `WorldManager.runJoinHook` — one shared function, so no call site, present or future, can forget to contain world-authored code.

**Each hook fires at the point that leaves it looking at a settled world.**

| Hook | Fires |
|---|---|
| `onLeave` | Before any part of the move happens — the player is still in the origin room's occupant list and still indexed by the session. Also when a session ends (below), before removal from the room or from any of the session indexes. |
| `onEnter` | After every part of the move — both occupant lists updated, the player's current room changed, the mover's own `room:update` already sent. Also at login, on the room the player joins in — the start room for a name nobody has claimed, and `players.room_id` for a returning one, which is what a move writes at this same point and what a returning login reads instead of the start room (§9.4). |
| `onPlayerJoin` | Each time a player enters the game, new or returning — after they are placed, welcomed and sent `inventory:update` and `player:stats`, and after `room:playerJoined` and the join's log line, and immediately before the arrival room's `onEnter`, so that `onEnter` reads whatever state this hook set up. Never on a session takeover: that player never left. Handed the player id and the engine API, like a room hook; it is declared on the world definition (below), not on a room. |
| `onPlayerLeave` | Once when a player's session ends, after the `onLeave` of the room they stood in and before they are removed from it, so the engine still answers about them. Only for a session whose `onPlayerJoin` ran: a join that failed before reaching it produces no leave. Not while a dropped connection is held, but when the hold expires. Never on a takeover, since that player never left. Declared on the world definition. |
| `onPulse` (room) | On every pulse once `loadWorld()` has finished, never after a load that failed, for every room that declares it, whether or not anyone is standing there. Runs after the pulse has carried out whatever moves the previous one deferred, expired the sessions whose hold ran out, and run the world's own `onPulse` (below), and is handed the pulse count rather than a player id (§8.2). |
| `onPulse` (world) | On every pulse once `loadWorld()` has finished, never after a load that failed; once per pulse, whether or not anyone is connected. Runs after the deferred moves and the expired holds and before any room's `onPulse`, so whatever it changes is already true when a room's hook reads it. Handed the pulse count and the engine API (§8.2). |
| `onInteract` | The instant a player addresses the character, inside `NPC.interact()` — and only when the character's own definition declares one; failing that, `interact()` moves on to its other two tiers instead of calling `runHook` at all (below). |

A hook that calls back into the engine therefore never catches a move half-done, with the player belonging to neither room or to both. `onEnter` runs after `game:welcome` at login because a hook speaks to the player through `game:output`, and a client without the welcome has nowhere to print it.

**The world definition is an optional file at the root of `game/`.** `world.ts` or `world.js` default-exports one plain `IWorldDef` object (§6.1); its absence is the ordinary world, not an incomplete one. Both files present, no default export, a default export that is not a plain object, or an `onPlayerJoin`, `onPlayerLeave` or `onPulse` that is not a function fails `loadWorld()` with an error naming the file. If `onPlayerJoin` ends the session — it can reach `quit` through `getCommands()` — the arrival room's `onEnter` is skipped, since the player is no longer in the room.

**A hook that moves the player defers the move to the next pulse rather than nesting it.** `movePlayer` called by a hook — on its stack, past an `await`, or from a timer it created, since what counts as a hook follows the code through all three — answers `{ status: 'scheduled' }` at once (§6.2) and queues the request instead of carrying it out; the queue is drained at the start of the following pulse, before that pulse's own `onPulse` hooks run, in the order the requests were made. `stop()` and `start()` each empty it, so nothing queued in one run is carried into the next. A trapdoor dropping a player into a room with its own trapdoor is exactly this, and it is meant to keep working: each drop lands one pulse later than the one before it, rather than all at once on the same call stack. What is bounded is not a stack depth — nothing can make one grow now that a queued move waits for a whole beat — but how many moves in a row the world may carry one player through without that player taking a step themselves: past a fixed count, the next queued move for them is refused and logged rather than carried out, naming the player, the room they are standing in, the direction, and the limit. The count clears on a step the player took themselves — a move that actually relocated them, from their own command or from a direct call outside any command — and when a pulse passes with no world move requested for them, since the chain has ended. A failed move, a `movePlayerTo` to the room they already stand in and another player's command clear nothing. Anything descending from a hook counts as the world, an in-process command dispatched from one included; a command arriving from a client's wire is the player. So the limit bounds a chain the world keeps extending, not a total for the session, and a world that orders a move less often than every pulse is not stopped by it, and cannot starve the server.

**`NPC.interact()` answers in three tiers**, in order: an `onInteract` hook wins outright; failing that, `dialogue.greeting` is sent as the character speaking; with neither, the player is still told something, because they typed a command at somebody. `Enemy` inherits all three.

**A hook can fail two ways, and `runHook` catches both.** A synchronous throw is caught around the call. A rejecting promise is caught too: the signature declares `void`, but `void` is bivariant as a return type, so an `async` hook typechecks against it and hands back a promise anyway — and an unhandled rejection terminates the Node process. Either failure is logged as structured fields rather than a composed sentence — `entity=Room id=dark-cave hook=onEnter` — so a caller with a log aggregator can filter on `entity=Room`, which prose would not let it do; `NPC` and `Enemy` pass their own `entity` the same way, and `Enemy` overrides it so a failure is blamed on it rather than on the `NPC` class it extends. The move, join or interaction then carries on as if the hook had returned normally.

**Commands are contained the same way, by `runCommand`.** `ICommandDef.execute` is world-authored too — it lives in `game/commands/`, the creator wrote it, and it fails the same two ways a hook does, the bivariant `void` included. It is also by far the larger surface: seven hooks against every verb the world has. Uncontained, a typo in `take.ts` does not break `take`, it takes the process down with every player inside it. `CommandParser.execute` therefore routes through `runCommand`, which catches both failures, logs the command name and the input that produced it, and answers the player rather than leaving them without a reply.

**One teardown, several triggers.** A session ends one way, `ConnectionHandler`'s `finishSession`: `onLeave`, the world's `onPlayerLeave`, removal from the room, the `room:playerLeft` broadcast, the flush of that player's unsaved values, the `last_seen_at` write and clearing all three session indexes (by connection, by player id and by folded name) live there and nowhere else. Teardown in two places would run `onLeave` twice and broadcast `room:playerLeft` twice. When `forgetPlayersOnLeave` is set (§6.6), the unsaved-values flush and the `last_seen_at` write give way to the forget: after both leave hooks, the room broadcast and the indexes, the engine destroys the player's items, drops their values and deletes their row (§9.4). Four things reach it:

| Trigger | How it reaches `finishSession` |
|---|---|
| The connection drops, and `reconnectGracePulses` is `0` | The transport host's `disconnected()` (§7.1) ends the session on the spot. |
| The connection drops, and `reconnectGracePulses` is above `0` | The session is held (below). When the hold runs out, the pulse ends it (§8.2). |
| `quit`, or the client's Disconnect button, which emits the `quit` command | `quit` sends a goodbye, then `game:ended`, then closes the connection; the player is marked as leaving, so the `disconnected()` that close produces ends the session rather than holding it. A player already held when `quit` runs is finished directly, since no connection is left to close. |
| `stop()` | It finishes every held session before it closes the transports, so each one runs its `onLeave` and its writes while the write queue can still take them. |

A join whose own answer could not be delivered is marked as leaving the same way and is never held. When closing that connection throws, the error is logged and contained, and a session already seated behind it is ended anyway. A join whose store answer lands after the engine began stopping is abandoned: it seats nobody, and when it lands before the join's first write it creates no row. `onPlayerJoin` does not run for a session that already ended inside its own welcome send.

**A held session is a player the world still has.** With `reconnectGracePulses` above `0`, a connection that drops leaves its player where they were for that many pulses: still in the room's occupant list and in the indexes by id and by name, keeping their inventory and values, listed by `who`, by `getPlayers()` and in the `/healthz` player count, and still reachable by the world — a hook may read their values, set them, publish their stats or move them. Nothing is announced and no hook runs when the hold begins, and anything addressed to them, including what a hook sends, is dropped silently. The hold lasts until the pulse count reaches the one it was given at the drop; it is counted in pulses, so a stalled process does not expire a player for time the world never lived through. It ends one of two ways: the player is reclaimed (§6.3), and nothing has happened; or it expires, and `finishSession` runs once — `onLeave` once, `room:playerLeft` once, values flushed, `last_seen_at` written.

**Three moments run no join or room hook, on purpose.** A session takeover — reclaiming a held session by name — runs none of `onLeave`, `onEnter`, `onPlayerJoin` and `onPlayerLeave`: from the room's side nothing happened, so nothing is told, the same rule that already withholds `room:playerLeft` and `room:playerJoined` (§6.3). The start of a hold runs none either, for the same reason: the player has not left yet. `ConnectionHandler.clear()`, called when the engine stops, removes every remaining player from their room without running `onLeave` or `onPlayerLeave` either: `stop()` has already finished the held sessions and the transports have already disconnected every client by the time it runs, so whoever was in the world has already left through the ordinary path, hook included — what `clear()` finds is the residue of a server stopping, not a player walking out of a room. When a transport's `stop()` fails or does not report a connection, a session is left behind; `clear()` still runs no hook for it, and queues `players.touch` so its `last_seen_at` is recorded before the stores close (§9.3) — or, when the engine forgets players, forgets it instead, and discards its record of pending forgets.

### 8.2 The Pulse

The engine keeps one heartbeat, a fixed interval set by `pulseMs` (§6.6; `250` unless configured otherwise) and counted from `1` in a number every pulse carries. That count is not part of `IEngineAPI`: `GameEngine` exposes it directly through `getPulseCount()`, but a room reads it only as the argument its own `onPulse` receives, never by asking the engine for one on demand. It starts over at `0` on every `start()` and is not carried across a `stop()` — a server left down for a night should not claim that night as one of its own beats. The count runs from `start()` whether or not the world has loaded, so the first `onPulse` a world sees carries the running count, not necessarily `1`.

**The engine ships a pulse, and nothing longer.** A tick, in the sense a MUD traditionally means one, is a period counted in pulses — thirty seconds of regeneration, a combat round, a season turning — and a given game needs more than one shape of it, each a decision belonging to that game rather than to every game built on this engine. So the engine hands out a count and stops there; `game/behaviour/rhythm.ts` is where a world turns that count into its own named periods. Two rooms counting the same period stay in step with each other without either one knowing the other exists, because the count they are both dividing is the same one, and it never resets under them mid-run.

**Every pulse runs four steps, in this order:**

| Step | What happens | Why it sits there |
|---|---|---|
| 1 | The moves hooks scheduled on the previous pulse are carried out. | A move a hook asks for during this pulse has to wait for the next one, so the drain comes before any hook can add to the queue. |
| 2 | Held sessions whose hold has run out are ended (§8.1). | After step 1, so a move already owed to a held player lands before their `onLeave` reads where they are; before steps 3 and 4, so no hook on this beat acts on a session whose time ran out on it. |
| 3 | The world's `onPulse` runs, if `game/world.ts` declares one, and only once `loadWorld()` has finished. | Before the rooms, so anything the world changes is already true when a room's hook reads it. A throw costs the world this beat only; the rooms still pulse. |
| 4 | Each room's `onPulse` runs, for the rooms that declared one, in the order they loaded. | Held back with step 3: a hook would otherwise see half a world, and after a load that failed the pulse never runs one. |

**Only a room that declares `onPulse` costs anything on a beat.** The rooms that do are collected once, when the world loads, and it is that list — not every room in the world — the engine walks on each one; a room with no `onPulse` costs nothing whether the world holds four rooms or four thousand. Every room the engine does visit is handed the pulse count and nothing about who, if anyone, is standing in it: a room may act on its own — a candle burning down, water dripping — whether or not there is somebody there to hear it.

**A pulse runs synchronously and never overlaps the next one.** The engine does not await what a pulse does, so a hook still running when the timer fires again would otherwise share the interval with the pulse behind it, each reading state the other is still writing; kept synchronous instead, a slow pulse only delays the one after it. The interval itself is allowed to drift — nothing here reads a pulse number as a clock time, only as a count other pulses are measured against — so what has to hold is that pulses stay equal to each other and close to the configured rate, not that a given one lands on an exact millisecond.

**A move a hook orders during a pulse is carried out on the next one (§8.1, §6.2).** The queue of such moves is drained before that next pulse's own `onPulse` hooks run, the world's and the rooms' alike, so a room reacting to an arrival on its own beat sees a world already settled by whatever the previous beat set in motion. A chain the world keeps extending this way is bounded at forty moves for one player with no step of their own in between and no pulse that asked nothing for them — any request drained for that player keeps the chain alive that pulse, one that moves nobody or is refused included — long enough that no ordinary trapdoor or current runs into it, and short enough that two rooms handing a player back and forth exhaust it in about ten seconds at the engine's default rate.

### 8.3 Groups

A group is a set of connected players with one leader. The engine keeps the set and delivers to it; every rule about what a group is for is the world's.

| Owner | What it holds |
|---|---|
| Engine | Membership: a player is in at most one group, members keep join order, and the leader is always a member. |
| Engine | Leadership succession: a leader who leaves hands the lead to the longest-standing member left. A group nobody is left in ceases to exist, and its id is never reused (`randomUUID`). |
| Engine | Delivery: `group:update` to the members a change affects, `broadcastToGroup` to every member wherever they stand (§6.2, §6.3). |
| Engine | Consistency across sessions: a session that ends leaves its group, a held session stays in it, and every welcome is followed by the player's current group. |
| Engine | Lifetime: memory only. |
| World | Size limits, invitations and their lifetime, who may invite, lead or promote, following, assisting, and anything a group does together. |

**`GroupManager` (`packages/server/src/world/GroupManager.ts`) is bookkeeping by id.** It sees no connection, name or room: membership is also indexed by player, so finding a player's group is a single lookup. What it hands out is a frozen snapshot of ids; `GameEngine` turns that into the `IGroupPublic` a client sees, and checks that a player is connected before calling in.

**Changes are immediate.** The group calls take effect at once, including from inside a hook, run no hook and queue nothing, because a group is never written to storage and no step is in progress for a change to land in the middle of.

**A session's life and its group (`ConnectionHandler`).**

| Moment | What happens to the group |
|---|---|
| A join or a takeover | `group:update` follows `player:stats`: the player's current group, or `null`. |
| A connection drops and the session is held | The player stays a member; delivery to them is dropped silently, as for any held player (§8.1). |
| A session ends (`finishSession`) | The player leaves their group after the world's `onPlayerLeave`, so that hook can still read it. The members left are sent the group as it now stands. |
| `stop()` | Every group is cleared, after every session has been finished. Nothing is sent. |

**Groups live in memory.** A group survives a reconnection within the grace period, since a held member never left it, and does not survive a server restart. Nothing about a group is stored, so no player comes back from a restart grouped with people who may not be there.

**The demo's party.** `game/behaviour/party.ts` and eight commands in `game/commands/` write the rules this table lists over the calls above.

| Rule | How the demo world does it | Primitives it uses |
|---|---|---|
| Size | A party holds at most 4, its leader included. | `getGroup` |
| Forming | `invite <name>` records an invitation in the world's own memory, kept per engine; inviting forms nothing. Only the leader of an existing party may invite. `accept [name]` forms the party if the inviter has none, then joins, and `decline [name]` refuses. An invitation lapses after 240 pulses, swept on the combat round's rhythm. | `getPlayers`, `matchByName`, `createGroup`, `joinGroup` |
| Leaving and leading | `leave` leaves the party. `promote <name>` hands the lead to another member, and only the leader may. | `leaveGroup`, `setGroupLeader` |
| Speaking | `gsay <words>`, alias `gtell`, speaks to the whole party wherever it stands. | `broadcastToGroup` |
| Following | `follow` toggles. When the leader takes a step, each following member standing in the room the leader left takes the same one, unless they are fighting or recovering. Only the leader's own step brings anyone, so followers never chain. | `movePlayer`, `getGroup` |
| Assisting | `assist [name]` joins the fight of a party member standing in the same room, striking that member's current target; with no name it means the leader. | `getGroup`, `getPlayerRoomId` |
| Fighting together | Several players may fight one enemy and each strikes every round. The enemy hits one of its current attackers, chosen at random, and a kill ends every attacker's fight. | `onPulse`, `sendTo` |

Invitations and follow flags are the world's memory and, like the groups they belong to, are not stored.

---

## 9. Persistence (SQLite)

The engine keeps mutable state in whatever it is handed. `@mudloom/storage-sqlite` is what this template hands it: a single SQLite file, opened through the built-in `node:sqlite` module. World *definitions* stay in `game/` as TypeScript; storage holds only what changes while the game runs.

Everything in this section below §9.1 describes `@mudloom/storage-sqlite`, not `@mudloom/server`. The engine's side of it is two interfaces and a rule about when it writes — §9.3 and §9.4 — and the rest is one implementation of them, in a package of its own that a creator can replace.

| Authored in `game/` | Stored in SQLite |
|---|---|
| Rooms, exits, room hooks | Player identity and current room |
| NPC and enemy definitions | Item instances and their holder |
| Item prototypes (`IItemDef`) | Player values, under keys the world chooses |
| Commands | Item values, under keys the world chooses |

Editing a room file changes the world on the next boot. Deleting the database resets progress without touching the world.

### 9.1 Driver

**`node:sqlite`** is the driver: `DatabaseSync`, synchronous and single-connection, shipped with the Node.js this project already requires (≥ 26, §1). It costs zero packages, and with them zero native-module overhead — no prebuilt binary to match the platform and ABI, no toolchain fallback, no Node upgrade held hostage by a binding that has not caught up. It is stable from Node 26, which is one of the two reasons the version floor sits there (§1).

**There is no ORM over it, and that is a decision rather than an economy.** The seam this design swaps databases at is not a query builder: it is the pair of store interfaces the engine declares (§9.3) plus the executable contract any implementation must pass (§9.9). A move to Postgres is a new storage package implementing the store interfaces — fourteen store methods and the pair's `open()` and `close()` — against an asynchronous driver — and it was always going to be that, because SQLite's schema does not port across dialects anyway. An ORM inside a package whose whole purpose is to be replaced wholesale is a seam inside a seam, and the queries it would abstract are a dozen prepared statements over three tables.

**Should `node:sqlite` ever prove insufficient, `better-sqlite3` is the fallback**: the same synchronous, single-connection model behind the same store interfaces, so adopting it is a change inside `@mudloom/storage-sqlite` that the engine never sees.

**Nothing here is a dependency of `@mudloom/server`.** `@mudloom/storage-sqlite` depends on the engine, as a peer, and not the other way round, which is what leaves the creator free to replace it. The engine depends on `@mudloom/shared` and on nothing that knows what a protocol is or what a database is (§7).

**The stores are written `async` over a synchronous driver, deliberately.** Under `DatabaseSync` the promise is already resolved when it is handed back, so nothing waits; the signature exists so that the day the driver is asynchronous — Postgres, MySQL, anything with a network in the middle — the interface is unchanged. §9.3 is where that lands, and it is the whole reason `IEngineAPI` can stay synchronous through a change of database engine.

### 9.2 Schema

The schema is declared as SQL in `packages/storage-sqlite/src/migrations.ts` (§9.5), in a single initial entry that creates `players`, `item_instances` with its `data` column and its index, and `player_values`. What follows reproduces it, because the SQL is what a reader needs to understand the storage model.

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE players (
  id              TEXT    PRIMARY KEY,      -- uuid, stable across sessions
  username        TEXT    NOT NULL,         -- as typed, for display
  username_folded TEXT    NOT NULL UNIQUE,  -- lowercased, for uniqueness
  room_id         TEXT    NOT NULL,         -- where this player last stood
  created_at      INTEGER NOT NULL,
  last_seen_at    INTEGER NOT NULL
);

CREATE TABLE item_instances (
  id          TEXT PRIMARY KEY,             -- uuid, this particular object
  proto_id    TEXT NOT NULL,                -- the IItemDef it was made from
  holder_kind TEXT NOT NULL CHECK (holder_kind IN ('room', 'player')),
  holder_id   TEXT NOT NULL,                -- roomId, or players.id
  data        TEXT NOT NULL DEFAULT '{}'    -- JSON object of the world's values on this instance
);

CREATE INDEX item_instances_by_holder ON item_instances (holder_kind, holder_id);

CREATE TABLE player_values (
  player_id TEXT NOT NULL,                    -- players.id, with no foreign key
  key       TEXT NOT NULL,                    -- chosen by the world
  value     TEXT NOT NULL,                    -- JSON, never read by the database
  PRIMARY KEY (player_id, key)
) WITHOUT ROWID;
```

Four things behave unlike the rest:

- **`item_instances.data` is the instance's whole value bag in one column.** Its default gives an instance inserted without it an empty object. An instance is only ever written by id and as a whole, so the bag is a JSON object on its own row rather than a table keyed like `player_values`, and a delete takes the values with the instance. The database never looks inside it; `ItemStore` serializes it on the way in and checks it on the way out.
- **`proto_id` references a file, not a table.** Prototypes live in `game/items/` and are never stored, so the database holds no copy of a name or description that could drift from the world.
- **`holder_kind` / `holder_id` is a pair with no foreign key.** A holder is a room (which exists only in `game/`) or a player (which exists in `players`), and no single FK points at both. The `CHECK` constrains the pair; the ids are reconciled at load.
- **`player_values.player_id` names a row in `players` and declares no foreign key.** Foreign keys are enforced and every migration runs inside a transaction, where `PRAGMA foreign_keys` cannot be switched off, so a table rebuild of `players` drops every row implicitly: a plain reference would make the rebuild fail, and `ON DELETE CASCADE` would let it succeed with every stored value gone. The primary key is the pair, because that is the only way the table is reached, and `WITHOUT ROWID` makes it the table itself. `value` is JSON text in a column the database never looks inside; the store serializes it on the way in and checks it on the way out.

`UNIQUE` applies to `username_folded`, so `User1`, `user1` and `USER1` are one player. `username` keeps the casing the person typed, which is what appears in the log.

**A stored row can outlive what it points at**, since `game/` is edited by hand between boots. Half of every reference in this schema lives outside the database, so the engine reconciles at load rather than trusting or failing:

| Stored value | When the world no longer has it | Engine's answer |
|---|---|---|
| `players.room_id` | Room deleted or renamed | The player resumes in the start room. |
| `item_instances.proto_id` | Item file deleted or renamed | The instance is deleted. |
| `item_instances.holder_id` with `holder_kind = 'room'` | Room deleted or renamed | The instance is deleted. |
| `item_instances.holder_id` with `holder_kind = 'player'` | Never — the row is in `players` | — |

Each reconciliation is logged with a count at boot. Reconciliation is **not** `broken-world`: an edited world is normal operation, while `broken-world` means the world as loaded contradicts itself — an exit naming a room that does not exist, which the load does not check and a move discovers — and is reported as the mistake it is. A character naming a room that does not exist is not that case: it fails `loadWorld()` (§6.4).

### 9.3 Stores

**The engine's side is two interfaces**, declared in `packages/server/src/persistence/stores.ts` and exported from the package:

| Interface | Methods |
|---|---|
| `IPlayerStore` | `listAll`, `findByUsername`, `create`, `setRoom`, `touch`, `listValues`, `setValue`, `delete` |
| `IItemStore` | `listAll`, `create`, `insert`, `setHolder`, `setData`, `delete` |
| `IStores` | `players`, `items`, and `open()` and `close()` for the pair |

They are the whole contract. `GameEngineConfig.stores` takes an `IStores`, `GameEngine` calls the two stores, opens the pair in `start()` and closes it on `stop()`, and nothing in the engine imports a driver, a query builder or a dialect. `open()` does nothing on stores that are already usable, which is the ordinary case since an implementation hands them over ready; it is what reopens them when a stopped engine starts again. `close()` is safe on stores the engine never opened and safe called twice. Swapping SQLite for anything else is implementing fourteen store methods — eight on `IPlayerStore`, six on `IItemStore` — and those two.

Both `listAll`s exist for `loadWorld()`: every player row is read to reconcile `room_id` against the rooms that still exist (§9.2), and every instance row to reconcile, to answer whether a prototype has instances yet (§9.5), and to build the in-memory state commands read (§13.4). Item `create` takes an instance without an id and answers the row with the id the store minted, which is what seeding at load uses. `insert` takes an instance whose id the engine has already minted and answers nothing: `createItem` is synchronous and has to hand the item back at once, so the engine mints the id and the store only records the row. `delete` is how reconciliation removes an orphaned instance, and the write behind `destroyItem`; the instance's values go with the row. `setData` replaces the whole of an instance's value bag and updates nothing for an id that matches no row, so a write that lands after a destroy makes no row. `listValues` answers every value of every player in one call, also for `loadWorld()`, so a store with a network in the middle pays one round trip rather than one per player; `setValue` makes the given value the one under that key whether or not the key held one, and answers nothing. Player `delete` removes the row and every value stored for it, values first, and removes nothing for an id that matches no row; it is the write behind forgetting a player (§9.4), and the items the player carried are deleted by the engine one by one through `IItemStore.delete`. After load, the running engine reads memory and touches the store only to write.

`WriteQueue` sits on the engine's side too, beside the interfaces. It has to: it is the engine that knows which calls happen inside a synchronous `IEngineAPI` method, and putting the queue in the implementation would make every store author rebuild it and would make the interface lie — an `async` method that returns before its write has been attempted. So an implementation writes fourteen honest store methods, and the engine decides which of them it waits for.

`enqueue` returns a `Promise<void>` that settles once that write has had its turn — succeeded, failed or dropped by a stopped queue — and never rejects. Almost every caller ignores it; the forget path waits on its last write, so that a join under the same name does not find the old row (§9.6).

**The implementation's side is `packages/storage-sqlite/src/`:**

| File | Responsibility |
|---|---|
| `index.ts` | `makeSqliteStores({ dbPath, logger })` — opens, migrates, returns both stores with the `open()` and `close()` that bracket a run. |
| `Database.ts` | Opens the file, applies the pragmas, runs pending migrations, exposes `open()` and `close()`. |
| `migrations.ts` | The append-only migration list. The single declaration of every table (§9.2, §9.5). |
| `PlayerStore.ts` / `ItemStore.ts` | The fourteen methods, each a prepared statement. |

**No SQL is built by string concatenation**: every statement is prepared once with placeholders, and a name a player typed is always a bound parameter. With no query builder to enforce it, the rule is held by review and exercised by the store contract (§9.9), which feeds every method names that would break an interpolated string.

`IEngineAPI` exposes no store, so world-authored code cannot reach storage at all — it could not name the interfaces even if it wanted to. `Room`, `Player`, `Item` and the characters (`NPC`, `Enemy`) hold in-memory state — a character's is where it stands, its values and its stats, none of it stored (§8); the engine reads storage at load and at join, writes at the points in §9.4, and **commands read memory only**.

**Every store method is `async`.** Under `node:sqlite` the promise is already resolved when it is handed back, so nothing actually waits; the signature exists so that the day the driver is asynchronous, the interface is unchanged (§9.1), and an `async` method over a synchronous driver is what makes that real rather than aspirational.

That leaves one question, and it has a narrow answer. Six of the fourteen store methods are only ever called from asynchronous contexts and always awaited — `findByUsername`, player `create` at join in `ConnectionHandler`, and both `listAll`s, `listValues` and item `create` inside `loadWorld()`. The other eight are each handed to the queue from at least one place, and whether a given call is awaited or queued follows the call site rather than the method: `setRoom` is awaited during reconciliation at load and, in `ConnectionHandler`, when a returning player's stored room no longer exists — and queued from `movePlayer`; `setHolder` has no awaited call anywhere, and is queued from both `takeItem` and `dropItem`; `touch` is awaited at join, for a player found already stored, and queued from the end of a session — reached from `disconnected()` when nothing holds the connection, or from the pulse when a hold runs out — and from `ConnectionHandler.clear()`; `setValue` has no awaited call anywhere, and is queued by the autosave (§9.4); item `delete` is awaited during reconciliation at load and queued from `destroyItem` and from the forget; player `delete` has no awaited call anywhere and is queued from the forget; `insert` and `setData` have no awaited call anywhere, `insert` being queued from `createItem` and `setData` by the autosave.

**Eleven call sites enqueue onto `WriteQueue`, naming eight store operations.** Five sit inside a synchronous `IEngineAPI` method that has already returned its result and has nothing left to wait on: `players.setRoom` from `movePlayer`, `items.setHolder` from each of `takeItem` and `dropItem`, `items.insert` from `createItem` and `items.delete` from `destroyItem`. The sixth sits where there was never a promise to wait on in the first place: a session ends from `ITransportHost.disconnected()`, which returns `void` by contract (§7.1), or from the pulse when a hold expires (§8.1), so `players.touch` is handed to the queue from the end of the session rather than awaited. The seventh and eighth are the autosave's: `players.setValue` and `items.setData` are queued from the engine's own interval and from `stop()`, and `players.setValue` also from a player's departure, none of which has a caller to hand a promise to; `setPlayerValue` and `setItemValue` themselves write nothing. The ninth is `ConnectionHandler.clear()`: a session still standing when it runs is one a transport failed to report, so it queues `players.touch` for each before `stop()` drains the queue and the stores close. The tenth and eleventh belong to the forget (§9.4), in `GameEngine`: `items.delete` for each item a forgotten player carried, and `players.delete` for the player, whose promise the engine keeps. In every case the engine mutates memory, hands the write to the queue and returns — a `MoveResult`, a `TakeResult`, a `CreateItemResult`, or nothing at all — in the same turn; the queue drains in order, one write at a time. `IEngineAPI` stays synchronous, `game/commands/` stays free of `async`, a transport's disconnect callback stays `void`, and the database engine underneath is free to be whatever it is.

**What that costs is durability at the boundary.** A queued write can fail after the command has already told the player it succeeded, and memory and storage then disagree until the next restart, when storage wins. `WriteQueue` therefore logs a failure with the operation and its arguments rather than swallowing it, and `stop()` drains before closing so an orderly shutdown loses nothing. The exposure is a crash between a command and its flush — one move, one item, and for player and item values up to one `valueFlushMs` interval of changes (§9.4) — which is the price of the seam, and is stated here so it is a known bound rather than a surprise. A synchronous write-through has no such window; this design trades that away for a synchronous `IEngineAPI` over any store.

### 9.4 When the engine writes

| Moment | Write | How |
|---|---|---|
| `player:join`, username not stored | Insert a `players` row: new uuid, start room, timestamps. | awaited |
| `player:join`, username stored | Update `last_seen_at`. The player resumes in `players.room_id`. | awaited |
| `movePlayer` or `movePlayerTo` returns `moved`, or a scheduled move lands | Update `players.room_id`. | **queued** |
| A session ends — a drop with no hold, a hold running out, `quit`; `stop()`, for a session a transport never reported | Update `last_seen_at`. | **queued** |
| `takeItem` / `dropItem` succeeds | Update `item_instances.holder_kind` and `holder_id`. | **queued** |
| `createItem` returns `created` | Insert an `item_instances` row: engine-minted uuid, prototype, holder, empty `data`. | **queued** |
| `destroyItem` returns `destroyed` | Delete the `item_instances` row, values included. | **queued** |
| A session ends, with `forgetPlayersOnLeave` | Delete the `item_instances` row of each item the player carried, then the `players` row and every `player_values` row for it. The player's values are dropped from memory, so nothing is flushed. | **queued**; the last delete is waited on by a join for the same name |
| Autosave interval (`valueFlushMs`), a player's departure, `stop()` | Upsert each `player_values` row whose value changed since its last write. | **queued** |
| Autosave interval (`valueFlushMs`), `stop()` | Replace `item_instances.data` for each instance whose values changed since its last write. | **queued** |
| Load, reconciliation (§9.2) | Delete orphaned `item_instances`; point lost players at the start room. | awaited |
| Load, for a prototype with no instances | Insert one row per roomId in `IItemDef.spawn` (§9.5). | awaited |

Writes happen at events, and the pulse writes nothing on its own account. Two things that run on it can cause one: a hold that expires ends a session (§8.1), and a world's own `onPulse` may call the engine calls above. A world where nobody moves, nothing changes hands and nothing is made or destroyed does not touch the disk. An instance's existence is an event; the values on it are saved like a player's.

**Autosave is the one write whose event is a timer, and the timer is not the pulse.** `setPlayerValue` changes memory at once and marks the (player, key) pair dirty; it writes nothing. `setItemValue` does the same with the instance as the unit: it marks the instance dirty, and the write replaces its whole bag, coalesced to one waiting write per instance. Instance values are flushed by the interval and by `stop()`, not by a player's departure, since an instance has no owner who leaves; an instance destroyed while its write waits or is in flight is never written again, and a failed write marks the instance dirty again unless it has been destroyed. The engine runs its own interval of `valueFlushMs` beside the pulse (default 5000, §6.6), and each tick hands every dirty pair to the write queue and clears the marks. A pair is also flushed when its player leaves, after that player's `onLeave` so whatever the hook set goes out with the rest, and every pair still dirty is flushed in `stop()`, after the transports close and before the queue drains. The interval does nothing a pulse does: it runs no world code and never changes state, and with nothing dirty it hands over nothing, so an idle world still does not touch the disk. A world that sets a value on every pulse writes it at most once per interval.

The queue holds at most one write waiting per (player, key). The write reads the value as it is when it runs, not as it was when queued, so a set that lands while an earlier one waits is carried by that write rather than queueing a second. A set landing while the write itself is in flight marks the pair dirty again for the next flush. A session takeover flushes nothing: the player never left.

**Failure and the crash window.** A failed value write is logged by `WriteQueue` with the player and key, as every queued failure is, and marks the pair dirty again, so the next autosave retries it: once per interval per key for as long as the store keeps failing. `stop()` makes one last attempt and does not wait on a failing store. Memory stays authoritative until the process ends and storage wins at the next start. A crash loses the changes made since each key's last write, which is up to one `valueFlushMs` interval — five seconds by default — and a creator who cannot accept that lowers the interval, at the cost of more writes while values are changing.

The last column is the §9.3 split, and it falls out of where each write is called from rather than from how important it is. Join and load sit in asynchronous code that has something to hand a write's promise back to, so they await the store and the player is only told the join succeeded once it has. The queued writes have no such promise to return to: `movePlayer`, `movePlayerTo`, `takeItem`, `dropItem`, `createItem` and `destroyItem` are synchronous `IEngineAPI` methods that have already answered their caller, `disconnected()` returns `void` by the transport contract (§7.1), and the pulse that expires a hold has nothing to hand a promise to — in every case the write is queued because there is nothing left running that could wait on it.

### 9.5 Seeding and migrations

**Seeding.** At load, a prototype that declares `spawn` and has **no instances anywhere** gets one instance in each roomId listed, with an empty value bag. One whose instances exist — on a floor, in an inventory — is left alone. So a sword somebody picked up is not duplicated on the next boot, and an item file added to a live world is seeded on the next start.

**Seeding applies to a prototype whose last instance was destroyed.** The rule is a question about instances, not history: destroying the final instance of a prototype that declares `spawn` puts a fresh one in each of its `spawn` rooms at the next boot. A prototype meant to be consumed, or dropped as loot, must not declare `spawn`.

Seeding happens at boot only. A floor that is emptied while the engine runs stays empty unless the world refills it, as the demo does for the Rusty Sword (§6.5).

Seeding is the engine's: it happens during `loadWorld()`, against whatever store it was given, because whether a prototype has instances is a question about the world rather than about SQLite.

**Migrations belong to the implementation.** `packages/storage-sqlite/src/migrations.ts` exports an ordered, append-only array of SQL strings; `PRAGMA user_version` records how many have been applied, and `Database.ts` runs the tail inside a transaction on open, then bumps the version. The engine never sees any of it — it receives stores that are already migrated, which is why `makeSqliteStores` does the opening rather than the caller. An array in source rather than `.sql` files on disk because the migrations then travel with the code that applies them: nothing to locate at runtime, nothing a deploy can leave behind.

Migrations stay **append-only**: a schema change is a new entry, never an edit to a shipped one — an edited entry would leave `user_version` counting statements that existing databases never ran.

**The schema starts from one migration.** It grew over four entries while the engine was built — `players`, `item_instances`, `player_values`, then the `item_instances.data` column — and they were folded into a single initial migration before the project was first published, while every database that had run them still lived in this repository or in a throwaway test directory. A database written by that earlier chain records a `user_version` above what this build knows and is refused on open rather than read; it is deleted and recreated. From the first publication on, the append-only rule above holds without exception: the next change to the schema is a second entry.

**A migration is written by hand, and reviewed like the code it is.** SQLite's `ALTER TABLE` is limited, so many changes are a table rebuild — create the new shape, copy the rows, drop the old, rename — and the copy step is where a column silently loses its data. Nothing in this schema declares a foreign key (§9.2), which is what keeps those rebuilds simple here. The one cost of having no generator: each table's shape exists twice, once in the SQL and once as the row type its store declares, and the store contract (§9.9) is what catches the two drifting apart.

### 9.6 Identity

A username is scoped to who is stored, not to who is connected.

| | Rule |
|---|---|
| Player id | `players.id`, a uuid, stable across sessions |
| Username uniqueness | Among stored players, `UNIQUE` on `username_folded` |
| Name freed on disconnect | No — unless `forgetPlayersOnLeave` is set (§6.6), where the player is deleted when the session ends and the name is free again |
| Room on login | `players.room_id` — where they left; the start room for a new player |

The join flow follows from that:

| `player:join` with a username that… | Result |
|---|---|
| is not stored | A new player is created in the start room. |
| is stored, and its owner is not in the game | The player resumes: same id, same room, same inventory. |
| was forgotten when its session ended (`forgetPlayersOnLeave`) | A new player: new id, start room, nothing carried. A join arriving while the delete is still queued waits for it, so the old row is never found. |
| is stored, and its owner's session is held after a dropped connection (§8.1) | Reclaim: the held session is taken over by name alone — no hook runs and the room is told nothing (§6.3). |
| is stored, and its owner is connected | `game:rejected` with `name-taken`, whatever else the join carries — one session per player, and a live one is never displaced (§6.3). |
| fails validation | `game:rejected` with `invalid-name` (§13.3). |
| arrives from a client on the wrong protocol | `game:rejected` with `stale-client` (§6.3). |
| arrives before `loadWorld()` has finished | `game:rejected` with `not-ready`, before the name is judged; the same join sent once the load is over is seated. The transports may already be listening, since `start()` before `loadWorld()` is a supported order, and a player seated into a half-loaded world could have their values cleared by the load still running. The flag is the one `/healthz` reports as its status: `ok` while it is set, `loading` while it is not. |
| arrives when the game already holds `maxPlayers` players (§6.6) | `game:rejected` with `full`. The check runs after the name has been judged and after a held session has been taken over, so an invalid name is still `invalid-name`, a name in use is still `name-taken`, and returning to a held session is never refused as full. Nothing about the join was wrong: the same one is seated once somebody has left. |

`name-taken` means *that player is already playing*, not *that name is in use by somebody connected right now*.

**Registration is the username, and nothing else.** A player claims a name the first time they type it and resumes it by typing it again. There is no password and the `players` table has no column for one: this is the identity model for this version, not an unfinished half of a bigger one. A name is claimed by whoever types it first, and afterwards by whoever types it at all. An engine built with `forgetPlayersOnLeave` leaves no stored character to type a name into: the claim lasts only as long as the session. Authentication adds the credential, together with the account row that lets one person own several characters (§13.5).

### 9.7 In-memory databases

`makeSqliteStores({ dbPath: ':memory:', logger })` opens a database that lives as long as the connection. Most of the test suite uses it — isolation with no file on disk, no shared state between files and no cleanup step, the same way `port: 0` gets an isolated port.

It cannot serve every test: an in-memory database dies with the connection that opened it, so a test that stops one engine and starts another — the only way to prove a player resumes — would meet an empty database. Those take a file in a temporary directory and remove it afterwards. Neither form ever touches the project's own `data/`.

### 9.8 The logger

`GameEngineConfig.logger` takes `debug`, `info`, `warn` and `error`, each `(message: string, data?: Record<string, unknown>) => void`, and defaults to console so the template runs unconfigured. Nothing in `packages/server/` calls `console` directly: the room count at boot, the reconciliation totals of §9.2, and the failures caught by `runHook` and `runCommand` all go through it.

It is here for the reason `stores` is. A library that writes to stdout takes the decision away from whoever uses it — no levels, no structured output an aggregator can read, no way to silence it under test — and where the engine's output goes is no more the engine's business than where its data goes. Same shape, same argument: an interface inside, an implementation outside, a default that costs nothing to anyone who just wants to play.

### 9.9 The store contract is executable

`tests/store-contract.ts` exports a function that takes a store factory and declares the whole battery against it; `persistence.test.ts` calls it with `makeSqliteStores`. It names no dialect, no driver and no `dbPath` — a factory is all it receives.

Making the seam swappable and leaving the contract unwritten would mean "implement the store interfaces" is verified by the first replacement, in production. A parameterised suite is what turns it into something a second implementation runs before a game is ever pointed at it.

---

## 10. Development: npm Commands

From the monorepo root:

| Command | What it does |
|---|---|
| `npm run dev` | `tsc --build` once (so `node_modules` resolves fresh `dist/`), then `tsc --build --watch` alongside game (`node --watch app/main.ts`) and client (vite dev), all three exiting together. The watch build is what keeps `packages/server`'s `dist/` current while the session runs; without it, editing the engine has no effect until the next `tsc --build`. |
| `npm run build` | `tsc --build` over the solution, then the client's own `build` script: `tsc --build` of its `tsconfig.json` and `tsconfig.lib.json`, then `vite build`, which writes the page to `packages/client/dist/web/`. |
| `npm run start` | Runs `node app/main.ts` (serves the client build as static files). Builds nothing itself — `npm run build` has to have run first, or the packages `app/main.ts` imports have no `dist/` to resolve `main` to. |
| `npm test` | Runs `vitest run --passWithNoTests`. The suite lives in `tests/`, outside the root solution, and resolves `@mudloom/shared` to source rather than to a build (§10). The flag keeps an empty run from failing a chained command; with a suite present it has nothing to forgive. |
| `npm run typecheck` | `tsc --build` across every project in the root solution, then `tsc -p` for `app/`, for `scripts/` and for `tests/`. Solution projects are `composite: true` and declare `references` to their workspace dependencies, so the build respects the `shared → server → storage and transports` order and is incremental. `app/`, `scripts/` and `tests/` each get an invocation of their own, for the reason given below. |
| `npm run test:pack` | `node scripts/pack-check.ts`. Packs every package under `packages/` with `npm pack`, `prepack` included, installs the tarballs into an empty project in the system's temporary directory, and fails when a package ships no `LICENSE`, `README.md`, `dist/index.js` or `dist/index.d.ts`, ships a `tsconfig.json`, `tests` or `node_modules`, or installs at another version than its source. It also fails when installing the packages pulls in `react`, `react-dom`, `vite` or `socket.io-client`. It then typechecks the world in `scripts/pack-fixture/` against the declarations that shipped, and boots it from the installed packages over the memory, socket.io and telnet transports; a warning or an error logged by any package fails the run. It needs the network once, for `socket.io`. `MUDLOOM_PACK_KEEP=1` leaves the temporary project in place. |

In development, Vite runs on its own port (5173) and proxies `/socket.io` requests to `http://localhost:3000`, the port `app/main.ts`'s `SocketIOTransport` binds by default. The target is written into `packages/client/vite.config.ts` and does not follow `PORT`. In production, that same transport serves the Vite build as static files.

> **Every new project must be added to `references` in the root `tsconfig.json` — or to the `typecheck` script if it lives outside the solution.** `tsc --build` only visits what is listed there, so a missing entry makes `npm run typecheck` exit 0 without checking it. The solution holds ten: `packages/shared`, `packages/server`, `packages/storage-sqlite`, `packages/transport-memory`, `packages/transport-socketio`, `packages/transport-telnet`, `packages/client`, `packages/client/tsconfig.node.json`, `packages/client/tsconfig.lib.json` and `game`. `app/`, `scripts/` and `tests/` are each checked by their own `tsc -p` invocation, run by the same script.

**`prepare` runs on every `npm install`, and is guarded against running outside a git checkout.** `git config core.hooksPath .githooks` exits 128 when there is no `.git` — a Docker build that copies source and the lockfile but not history, a source tarball, a CI cache that drops `.git` — and an unguarded call would take the whole install down with it. The script checks for a git directory first and falls back to a no-op when there is none, so `npm install` still succeeds in a checkout that has no hooks to wire.

**The dependency direction is what the injection buys.** `app/` imports `@mudloom/client`, `@mudloom/storage-sqlite` and `@mudloom/transport-socketio` by package name; the last two import `@mudloom/server` through `node_modules` exactly as a creator outside this repository would, and `server` references only `shared`. Nothing points back down: the transports depend on the engine's transport interfaces without the engine depending on socket.io, `@mudloom/storage-sqlite` depends on the engine's store interfaces without the engine depending on a database, and nothing in `@mudloom/shared` or `@mudloom/server` imports `app/` or a package that depends on them. Inside the solution the direction is compiler-enforced, since project references reject a cycle rather than merely discouraging one.

**`tests/`, `scripts/` and `app/` sit outside the solution, each deliberately.** `tests/` sets `noEmit`, declares `types: ["node"]`, and maps `@mudloom/shared` to source through `paths`: under project references TypeScript would redirect an import of `packages/*/src/**` to the matching `dist/*.d.ts`, so the tests would fail to check before the first build (`TS6305`) and check stale declarations after one. `scripts/` and `app/` run as authored under type stripping, so their relative imports carry `.ts` extensions — which requires `allowImportingTsExtensions`, which requires `noEmit`, which a project referenced by another may not set (`TS6310`): they could not be referenced from inside the solution. All three are ordinary `tsc -p` invocations instead, run after `tsc --build` so they check against fresh declarations.

**That mapping has to be made twice, because it is two resolvers.** `paths` is what `tsc` reads and has no effect at runtime, where Vitest resolves `@mudloom/shared` through `node_modules` and lands on `dist/index.js`. A `resolve.alias` in the root `vitest.config.ts` points the runner at the same source:

```typescript
import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@mudloom/shared': resolve(import.meta.dirname, 'packages/shared/src/index.ts'),
    },
  },
  test: { include: ['tests/**/*.test.ts'] },
});
```

Without it the suite typechecks against source and runs against the last build — silently, since a stale `dist/` passes.

**Who emits, and who only typechecks.** A project that other projects reference must emit: disabling it fails with `TS6310: Referenced project may not disable emit`. Leaf projects — the ones nobody references — set `noEmit: true`. Being listed in the root solution file does not count as being referenced. `composite` and `declaration` come from `tsconfig.base.json`, so the leaves inside the solution (`packages/client`, its `tsconfig.node.json`, `game/`) stay composite while emitting nothing, and each leaf outside it (`app/`, `scripts/`, `tests/`) turns `composite`, `declaration` and `declarationMap` off.

| Project | Emit | Why |
|---|---|---|
| `packages/shared` | `dist/` (JS + `.d.ts`) | Server, client and `game/` all import it. |
| `packages/server` | `dist/` (JS + `.d.ts`) | The storage and transport packages and `app/` import it through `node_modules`, which resolves to `dist/`. |
| `packages/storage-sqlite`, `packages/transport-memory`, `packages/transport-socketio`, `packages/transport-telnet` | `dist/` (JS + `.d.ts`) | What a game runs and what npm would ship: each package's `exports` point at `dist/`. |
| `packages/client` (`tsconfig.json`) | nothing | Vite compiles the app into `dist/web/`; tsc only typechecks it. |
| `packages/client` (`tsconfig.lib.json`) | `dist/` (JS + `.d.ts`) | The package's Node entry, `node/index.ts`, which exports `clientPath`. Vite writes the page to `dist/web/`, a directory of its own, because it empties its output directory before every build. |
| `game/`, `app/`, `scripts/` | nothing | The creator's side is authored TypeScript, run as it stands: Node strips the types at runtime, so it is never compiled. The projects exist so a malformed `IRoomDef` fails the build, and so that `app/` and `scripts/` typecheck against the packages' fresh declarations. |
| `tests/` | nothing | Checked against source rather than declarations, run as a separate `tsc` invocation. |

**A project declares exactly the ambient types its own code needs.** Nothing here relies on the compiler sweeping in every package under `node_modules/@types` on its own, so a project that names no typings gets none: `packages/server`, the storage and transport packages, `packages/client/tsconfig.lib.json`, `app/`, `scripts/` and `tests/` declare `node`; omitting it fails on the import of the first `node:` module, and on `import.meta.dirname`, which those typings are what supply. `packages/shared` and `game/` declare nothing, because neither touches a Node API.

`packages/client` splits into three projects. `tsconfig.lib.json`, covering `node/` alone, is the Node entry and declares `node` as any Node code does. `tsconfig.json`, covering `src/`, declares `vite/client` — the ambient types for CSS side-effect imports and `import.meta.env`; without it a CSS import fails to typecheck (`TS2882`) and the env object is unavailable. `tsconfig.node.json`, covering `vite.config.ts` alone, declares `node`, because Vite's own type declarations carry a `/// <reference types="node" />` that pulls Node's globals in. The three live apart rather than in one project because a config file that runs in Node and application code that runs in a browser are different programs: merged into one `include`, `Buffer` and `process` would typecheck inside browser code that has neither at runtime.

> **What a type-stripped file may not use** — and `game/`, `app/` and `scripts/` all run stripped. Node *erases* types, it does not transform them, so anything needing generated code is out: `enum`, `namespace`, parameter properties (`constructor(private x: T)`) and decorators. Everything that only describes shapes — annotations, `interface`, `type`, `satisfies`, `import type` — is fine. Nor does Node rewrite import specifiers: a relative import between these files names the `.ts` extension the file actually has (`'../enemies/goblin.ts'`), which `allowImportingTsExtensions` admits at typecheck. Use a `const` object with `as const` instead of an `enum`.
>
> `tsconfig.base.json` enforces this restriction rather than merely stating it: `erasableSyntaxOnly` rejects `enum`, `namespace`, parameter properties and decorators at the point they are written (`TS1294`), and `verbatimModuleSyntax` rejects a type-only import that does not say `import type` (`TS1484`) — the case that would otherwise leave stripping to erase only the annotation and hand Node an import of a name that was never a value. A green `npm run typecheck` is what it looks like: `tsc` refuses an `enum` in a room file before the server ever gets a chance to import it.
>
> Both options sit in `tsconfig.base.json`, which every project extends, so the restriction is repo-wide rather than confined to the files that run stripped. Every package under `packages/` compiles to `dist/` and never runs under Node's type stripping, and the same syntax is rejected there too — which is why `@mudloom/shared`'s contract is written in literal unions rather than `enum` (§6).

---

## 11. Git Strategy

```
main     ─────────────────────●─────────────────────●──────▶
                              ▲                     ▲
                              │ release PR          │ release PR
develop  ──────┬─────────┴────┴─────────────────────┴──────▶
               │         ▲
               │         │ PR into develop
               └─ feat/x ┘

Each feature branch is cut from develop and merged back into develop by pull
request. develop is merged into main by a release pull request.
```

Commit convention: **Conventional Commits**, header only.

### 11.1 Commits

```
<type>: <description>
```

One line. Nothing else.

| Part | Rule |
|---|---|
| Header | `type: description`. Imperative, description in lowercase, no trailing period. 72 characters, type prefix included — a hard limit, not a target. |
| Type | One of `build`, `chore`, `ci`, `docs`, `feat`, `fix`, `perf`, `refactor`, `revert`, `style`, `test` — the set `@commitlint/config-conventional` defines, and nothing outside it. |
| Scope | None. `feat:`, never `feat(server):`. |
| Body | None. Not a short one, not a single line, not just this once. |
| Footers and trailers | None: no `Closes #123`, no `BREAKING CHANGE:`, no `Co-Authored-By:`, no `Signed-off-by:`. |
| Breaking-change marker | None. The `!` arrives with the versioning that would read it. |

Two types get misused. `style` is formatting and whitespace only, never behaviour; `refactor` is a change with no observable behavioural difference, so if behaviour moves it is a `feat` or a `fix`.

**What the commit does not carry, the pull request does.** Rationale, metrics, tradeoffs, the decision behind a change and the issue it closes all live in the PR description — and nothing reaches `develop` or `main` without a PR, so that description is always there. A message with no room for any of it has not lost something; it has stopped duplicating what a document beside it states better and keeps maintained, which is the same reason a design argument belongs in a code comment or in `docs/` rather than in a body nobody re-reads once the decision behind it changes. What is left reads as a list rather than as prose: `git log --oneline` gives one line per change at a fixed width, and a reader who wants the why follows the merge commit to the PR.

72 characters is where a forge truncates a title in a commit list, and the width at which `git log --oneline` — abbreviated hash, then subject — still reads as a scannable column in a standard terminal. It is a hard limit because there is no overflow valve: with no body underneath, a header that does not fit has nowhere to spill.

And a header that does not fit is not a header problem. A change that cannot be summarised in one line is doing more than one thing, so the fix is to split the commit — never to abbreviate into unreadability, to drop the type to buy characters, or to reach for a vague umbrella subject covering unrelated work. Two commits that each fit are also two commits a reviewer can read.

**No scope.** Conventional Commits allows one and nothing here reads it: no changelog is generated from the log, and no package is released on its own. A hand-written scope would carry inverted information besides. A change confined to one package would be labelled `feat(server):`, while the widest-reaching commit of a feature — the one extending the contract, implementing it in the engine and adding the world verb that calls it, and the one a reader most wants a hint about — would have to be labelled `feat:` or acquire a scope naming three areas at once. Where a change landed is a question the file list already answers: `git log --oneline -- packages/server` derives it from the diff rather than from a label maintained by hand.

**No breaking-change marker yet.** Conventional Commits carries a `!` and a `BREAKING CHANGE:` footer so tooling can derive the next version from the log. Nothing derives one here: the version is set by hand in the package manifests (§11.3), packages depend on each other at `^0.1.0`, and a breaking change to the contract is answered by editing the world files in the same commit. The marker arrives with the versioning that reads it, by the same rule that keeps an unread field out of the contract (§2).

**No attribution.** Neither commits nor PRs carry a `Co-Authored-By:` trailer or an agent byline. `.claude/settings.json` sets the attribution fields to empty and is versioned for exactly that reason: this is project policy rather than anybody's preference, and outside the repository the rule would depend on every machine reconfiguring it.

### 11.2 Pull Requests

Every change reaches `develop` through a pull request, and `develop` reaches `main` the same way. The two are different documents, written by different agents (§12.1).

**A feature branch into `develop`** is a review request, and its source is the diff rather than the commit list. Title: a plain descriptive sentence, 72 characters, with no type prefix and no scope. Body: `## What` as concrete bullets, `## Why` as two to four lines of motivation with a number in it when one exists, `## Testing` as steps somebody else can repeat, and `## Related` only when a real issue exists — an empty section is noise, and `Closes #` with no number is worse. 40 lines for the whole body; a PR whose description does not fit is a PR to split.

**`develop` into `main`** is a changelog for the deployment record. It aggregates every develop PR merged since the last time, so the merged PR descriptions are its source: the commits are header-only and give subjects, not reasons. Sections: `## Features`, `## Bug Fixes`, `## Performance` — every bullet there carrying a measurement, since one without a number is not worth a line — then `## Testing`, and `## Notes` for anything operational: migrations, downtime, rollback, flags. Each is omitted when it has nothing in it, except `## Testing`. 50 lines.

**No version number anywhere in a release PR**, and no Breaking Changes section. Nothing has been published, so nothing downstream can break. The version is the maintainer's decision, made in the package manifests and in the tag (§11.3), and a release PR proposing a number would be making that decision rather than recording it.

Neither PR is ever approved or merged from code. The user reviews, approves and merges on the forge.

### 11.3 Checks and Releases

Two workflows in `.github/workflows/` run on the forge.

| Workflow | Runs when | What it does |
|---|---|---|
| `ci.yml` | A pull request into `develop` or `main`, and a push to either | `npm ci`, `npm audit`, `npm run typecheck`, `npm test`, `npm run build`, `npm run test:pack`, on Node 26. A newer push to the same pull request or branch cancels the older run. |
| `publish.yml` | A tag matching `v*` is pushed | Checks that the tagged commit is an ancestor of `origin/main` and that the tag, read as `v<version>`, equals the `version` of every package under `packages/`; runs the same steps as `ci.yml`; then publishes `@mudloom/shared`, `@mudloom/server`, `@mudloom/storage-sqlite`, `@mudloom/transport-memory`, `@mudloom/transport-socketio`, `@mudloom/transport-telnet` and `@mudloom/client`, in that order, with `--provenance --access public`. A version already on the registry is skipped, so a release that failed partway is finished by re-running the job. |

**A release is a tag, and the tag is the maintainer's.** The maintainer sets the same version in every package manifest, merges that onto `main`, and pushes a `v<version>` tag on it; nothing in the repository creates a tag. All seven packages share one version, and the root `package.json` stays private. `publish.yml` runs in a GitHub environment named `npm`, where an approval can be required, and authenticates through npm trusted publishing (OIDC) alone: each package has the workflow and that environment configured as its trusted publisher on the registry, and no npm token is stored. npm can only trust a package that already exists, so a new package's first version is a placeholder the maintainer publishes by hand with their 2FA and withdraws once the workflow has published the real one. Provenance needs a public repository.

---

## 12. Agent Team (Claude Code)

Development is assisted by a team of specialized agents in `.claude/agents/`. Each agent has a bounded scope, restricted tools, and a model chosen according to its task's complexity.

### 12.1 The Agents

| Agent | Scope | Model | Tools | Model Rationale |
|---|---|---|---|---|
| **types** | `packages/shared/src/` | `sonnet` | Read, Write, Edit, Grep, Glob | Interface work, well-structured and predictable. |
| **server** | `packages/server/src/`, `packages/storage-sqlite/`, `game/`, `app/` | `inherit` | Read, Write, Edit, Bash, Grep, Glob | Complex logic: engine, session handling, persistence, dynamic loading. Requires the most capable model. |
| **transport** | `packages/transport-*/` | `inherit` | Read, Write, Edit, Bash, Grep, Glob | Wire protocols: HTTP and static files, websockets, `node:net`, framing, and the six obligations of the transport contract (§7.1). Reads `packages/server` and never writes there. |
| **client** | `packages/client/src/` | `sonnet` | Read, Write, Edit, Bash, Grep, Glob | Established React patterns. Doesn't need complex reasoning. |
| **test** | `tests/` | `sonnet` | Read, Write, Edit, Bash, Grep, Glob | Test writing follows repetitive, formulaic patterns. |
| **docs** | `docs/`, `README.md` | `sonnet` | Read, Write, Edit, Grep, Glob | Prose, constrained by an explicit rule set. No Bash: it documents code, it does not run it. |
| **commit-writer** | Commit messages | `sonnet` | Bash, Read, Grep, Glob | Reads the staged diff and writes one line from it — from the code, not from what it was told the change was. No Write or Edit (doesn't touch files). |
| **pr-develop-writer** | PRs into `develop` | `sonnet` | Bash, Read, Grep, Glob | Turns a branch diff into a review request. Prose under an explicit rule set, like `docs`. |
| **pr-release-writer** | PRs into `main` | `sonnet` | Bash, Read, Grep, Glob | Aggregates the merged develop PRs into a changelog. The same prose task over a wider input. |
| **lore-reviewer** | Any diff with world-facing text | `inherit` | Bash, Read, Grep, Glob | Recognition is the whole job: a borrowed name it fails to recognize is a borrowed name that ships. No Write or Edit (reports, never fixes). |

Three agents rather than one because they write three different documents (§11), from three different inputs, under three different rule sets — and the release PR in particular has a rule the other two do not: it never proposes a version number. Splitting them is what keeps each rule set short enough to be followed exactly.

One agent reviews rather than writes. `lore-reviewer` reads a diff — the staged one by default, a branch against `develop` on request — and flags any name borrowed from an existing fictional universe, franchise or trademark: characters, kingdoms, lands, named creatures, named artifacts, and near-names that still point at their source. Generic genre vocabulary passes, and public-domain mythology is reported as a judgment call rather than blocked. Everything the diff touches is in scope — world content, client strings, documentation, identifiers, commit subjects. It edits nothing: findings go back to whoever wrote the content.

None of the three integrates anything. `commit-writer` commits without asking, because a local commit is amended if it is wrong. Publishing is the other case: a push does not come back — it is visible to anyone with access, and a branch published early is not recalled — so it happens only when the user asks for that operation by name, and asking for a PR does not carry it. The PR agents never push at all, and open the PR only when asked; presenting the text is the default. Outside all three in every case: pushing `main` or `develop`, force-pushing in any form, `--no-verify`, amending or rebasing existing commits unasked, creating tags, and merging or approving anything. Merging a PR is the user's, always.

Beside the agents sits one skill, `verify-build`: the gate before any commit touching source. It checks four things in order — the solution typechecks, the suite passes, the engine boots and answers over the wire, the client bundles and is served — with the server gate skipped when the commit leaves `packages/server/`, `packages/storage-sqlite/`, `packages/transport-*/`, `game/` and `app/` untouched and the client gate skipped when it leaves `packages/client/` untouched. It is a skill rather than an agent because it is a procedure anybody follows, not a role somebody holds.

The convention in §11.1 is enforced mechanically at write time by `.githooks/commit-msg`, which rejects a header that breaks its shape before the commit is made. The single-line check is what turns "no body, no footers, no trailers" into a property of the repository rather than a rule someone remembers; imperative mood and whether the description is worth reading stay review's to judge.

Commits are signed, and `.githooks/pre-push` refuses to publish one that is not. It checks that the signature header is present rather than verifying it: verification shells out to `gpg` or `ssh-keygen`, which report failure when the tool is merely absent. Whether a signature is *trusted* is the forge's job.

### 12.2 Living Team

The orchestrator (Claude Code) evaluates whether the team covers a new task and, on finding a gap, creates a new agent or skill:

- A new `.md` file in `.claude/agents/` is detected within seconds, with no restart.
- The same applies to skills: a repeating pattern can be crystallized into a reusable one.
- New agents follow the same conventions: YAML frontmatter with name, description, tools, model, and color; system prompt in Markdown.

The criterion for creating a new agent is that a task repeats with the same instructions and constraints at least twice. If it only happens once, the orchestrator handles it directly.

---

## 13. Technical Considerations

### 13.1 TypeScript Strict
- `strict: true` in `tsconfig.base.json` (includes `noImplicitAny`, `strictNullChecks`, `strictFunctionTypes`, etc.).
- `noUncheckedIndexedAccess: true` for extra safety on indexed access.
- `exactOptionalPropertyTypes: true` to distinguish `undefined` from "not present".

### 13.2 Language
- **Code** (variables, functions, classes, file names): English.
- **Code comments**: English.
- **Engine-to-client messages** (errors, notifications, command feedback): English. Examples: `"Unknown command 'lok'. Type help to see what you can do."` and `"That command is too long. A command is at most 2048 characters."` from the engine, and `"You cannot go north from here. Exits: east, south."` from the template world.
- **Commits**: English (Conventional Commits).
- **Project documentation** (`README.md`, `ARCHITECTURE.md`): English only. There are no translated versions.
- **Tooling files** (`CLAUDE.md`, `.claude/agents/*.md`): English. They are instructions for Claude Code, not project documentation. `CLAUDE.md` lives in the root because that is where Claude Code looks for it — the one exception to "documentation lives in `docs/`, and the only markdown in the root is `README.md`".
- **World content** (room names, descriptions, NPC dialogue, item names): decided by the game creator. The template's examples are in English for consistency. The template's content is also invented for this project: no name borrowed from existing fiction or from a trademark, which is what `lore-reviewer` reviews for.
- The user can interact with the agents in any language; all output (code, messages, docs) is in English.

### 13.3 Security
- **Input validation on the server** (never trust the client): usernames are validated on join — trimmed, rejected when empty, over 20 characters, not a string to begin with, or containing anything but the ASCII letters and digits. The rule lists what is allowed rather than what is not, because the dangerous characters are the ones nobody thinks to list: a zero-width space, a right-to-left override, or a Cyrillic letter drawn exactly like a Latin one each lets one name pass for another on every screen. It also keeps a name to one word, which is how every command that takes a name reads one. The cost is that a player cannot write their name with an accent; a world that needs other scripts changes the rule in `ConnectionHandler`. Every rejection is answered with `game:rejected` rather than a silent drop: the client is still on the login screen with no log to print an error into, so a join that fails without saying so is indistinguishable from one that hung.
- **Static file path traversal guarded**: the web transport's static server decodes and resolves each request path before checking it against the static root, so a path that would escape it (via `../` or its percent-encoded form) is refused with a 404 (§7.2).
- **SQL is never concatenated**: every store statement is prepared with bound parameters, so player-supplied text is data and never syntax (§9.3).
- **The database file is not served**: `data/` sits outside the `clientPath` given to `SocketIOTransport`, and the containment check in §7.2 refuses any path that resolves outside it.
- **Identity is a username and nothing more** (§9.6). `player:join` resumes a stored player on the name alone, so anyone who types a name gets that player. That is the chosen model for this version, not an oversight, and it bounds where the engine belongs: trusted or local play. A public server needs the credential that authentication brings (§13.5), or an engine that stores no player at all (`forgetPlayersOnLeave`, §6.6), which is how the demo runs when `MUD_DB_PATH` is `:memory:`.
- **World-authored code is contained at both entry points**: `runHook` for the seven lifecycle hooks and `runCommand` for every `ICommandDef.execute` (§8.1). Both catch a synchronous throw and a rejected promise, so a creator's mistake costs one command rather than the process.
- **Output is plain text** (§6.3). `GameOutput.content` is never interpreted as markup, which is what keeps a username out of an injection site; formatting arrives as structured fields, not as tags inside the string.
- **The web transport refuses a stale client before a join ever reaches the session** (§6.3, §7.2), so a cached bundle from before a deploy fails loudly at join instead of quietly at every field it does not know about.
- **Command input is bounded in size and in rate, per session, and stripped of direction controls.** All of it lives in `ConnectionHandler`, so they hold for every transport.
  - **Length.** A line from a joined session over `MAX_COMMAND_LENGTH` — 2048 UTF-16 code units — is refused, not truncated, and nothing runs: the player is sent a `game:output` error, `That command is too long. A command is at most 2048 characters.`, and the parser and every world-authored command are never handed a longer line. The session is the one place this holds for every transport, and a transport may stop a line sooner: `TelnetTransport` closes a connection whose unfinished line passes 4096 bytes (§7.3), which a line of multi-byte characters reaches before 2048 code units.
  - **Rate.** `GameEngineConfig.commandLimit` (§6.6) is `{ commands, perPulses }`, validated at construction, with no limit when absent. The window is fixed and counted in pulses, with no second clock: one opens on the first line after the previous one ran out and lets the first `commands` lines through. The line that goes over is dropped and answered with one error, `You are sending commands too fast. What you send is ignored for a moment.`; every further line in that window is dropped silently, and one `warn` is logged per window that went over. The check runs before the length check, and every line counts, blank and over-long ones included. The state is kept per `Player`, so a takeover within the reconnect grace does not reset it and one player's flood never spends another's allowance. In-process commands a world dispatches are not counted.
  - **Frame size.** `SocketIOTransport` passes `maxHttpBufferSize` of 16 KiB to socket.io, whose default is 1 MB. Over a websocket an oversized frame makes `ws` close the connection with 1009 before the payload is buffered or parsed, and the engine sees an ordinary drop, held like any other when `reconnectGracePulses` is above `0`. Over long-polling the POST is answered 413. The size leaves room for the largest command the session allows: 2048 code units each JSON-escaped as six bytes is about 12 KiB, plus the event envelope.
  - **Direction controls.** Before a line is parsed, the Unicode direction controls are removed from it: the embeddings and overrides U+202A to U+202E and the isolates U+2066 to U+2069. They are removed rather than refused because they are invisible, and without it one player's chat could reorder how a line reads for another, in a browser as on a terminal. The direction marks (U+200E, U+200F, U+061C) and right-to-left letters are left alone. The length limit is measured on the line as it arrived, before the removal. C0 and C1 control characters are not touched here; only `TelnetTransport` neutralises them, on the way out (§7.3).
  - **Players.** `GameEngineConfig.maxPlayers` (§6.6) caps the players in the game; a join over it is answered `full` (§9.6). Left out, there is no cap.
  - **Not covered.** The limit is per session, so nothing bounds join attempts or the number of connections from one address; that is left to whatever proxy stands in front of the server. It caps what each session costs, not what a room costs: with every one of *n* players in a room at the limit, `broadcastToRoom` is still O(n) per command and the room's traffic O(n²).
- **`/healthz` carries counts and uptime, nothing else** (§7.2): no names, no paths, no configuration. It is unauthenticated because an orchestrator has to reach it before anything else is up.

### 13.4 Performance
- Broadcast reaches a room's occupants through `ConnectionHandler`'s own index — one `send()` per connection — rather than a transport's native room feature, which is what lets the same fan-out run over any transport, including one with no concept of a room at all.
- The heartbeat visits only the rooms that declared a pulse hook, never the whole world: a room with none costs nothing on a beat it takes no part in (§8.2).
- Database writes happen at events, and the pulse writes nothing on its own account (§9.4). WAL journaling keeps a write from blocking concurrent reads, and every statement is prepared once and reused.
- Item and player state is held in memory and written through, so a command reads memory and never queries.
- Player values are the exception to write-through: a set changes memory and marks the pair dirty, and the engine writes dirty pairs every `valueFlushMs` (default 5000), when the player leaves and when the engine stops, through the write queue, with at most one write waiting per (player, key). Item values follow the same interval and `stop()`, with one waiting write per instance. With nothing dirty the interval writes nothing, so an idle world does not touch the disk, and a world that sets a value on every pulse writes it once per interval. The accepted cost is a crash window: up to one interval of value changes can be lost, and a failed value write is logged and retried by the next autosave (§9.4). Value writes serialize on the event loop, which is what the 64 KiB ceiling on a value bounds (§6.2).
- The static server uses `readFile` (could be cached in memory if needed).

**Two ceilings, named rather than solved.**

**One process, by construction.** `ConnectionHandler` holds every connection and every room's occupants in the memory of the process that built it, so two Node processes are two worlds that cannot see each other, whichever transport carries the traffic. Scaling out needs a session index shared across processes, and nothing here builds one; socket.io's own Redis adapter answers a different problem — a transport's own broadcast — not the engine's in-memory session state. This is worth reading together with the database swap in §13.5: moving to Postgres lifts the storage ceiling and leaves this one exactly where it was — the bottleneck moves rather than disappearing, and a deployment that scales its database without scaling its game server has bought nothing.

**The number of item instances is the world's to bound.** `loadWorld()` reads every instance into memory, and the engine itself removes none: no archival, no expiry and no lazy loading. An instance can be destroyed (`destroyItem`, §6.2), but what a world makes with `createItem` and never destroys adds to boot time and resident memory without limit, on a server that has been up for months. The demo bounds the one source it has: loot carries an `expiresAt` item value, and a sweep on the world's slow tick destroys expired floor items (§6.5). Loot a player picks up leaves the sweep's reach and lasts as long as they keep it, and items from `spawn` are one per prototype and room, so they do not grow with play. Any other world that creates items in volume has to bound them the same way, which is a thing to measure before it is a thing to fix.

### 13.5 Future Work
Everything in this list is intent and none of it is built, except where an item says what the code already does.

- **Combat stays out of the engine.** The demo's rounds, defeat and return are world code in `game/` (§6.5); the engine ships the primitives they stand on — character values, stats, removal and placement, `movePlayerTo` and the pulse — and no combat rules. A **threat table** — which player an enemy already fighting chooses to attack, where healing draws attention and taking hits draws more — would be a world concern for the same reason: it is a rule about how one game works. Today the demo's creature picks at random among the players fighting it.
- A wandering NPC — a periodic behaviour the pulse (§8.2) and `placeCharacter` make possible, written in a world rather than carried by the engine. The demo has none.
- Authentication: a credential on the `players` table, an `accounts` row above it for several characters per person, and a login handshake ahead of `player:join`. Today a username is the whole of a player's identity (§9.6).
- Running more than one process: a session index shared across processes, which nothing builds today (§13.4). One process is one world.
- Containers — a third `holder_kind`, for a world that wants a place to keep things other than a room or a pack. The demo's shop does not need one (§6.5).
- **A different database engine.** This is the one future item the code is already shaped for rather than merely waiting on: it is a new storage package implementing the store interfaces of §9.3, passing the contract suite of §9.9, and `app/main.ts` calling a different factory. Nothing in `GameEngine`, `IEngineAPI`, `game/` or the dependency list of `@mudloom/server` changes. Neither queries nor schema carry across — dialects differ on types SQLite lacks natively (boolean, timestamp, uuid) — which is precisely why no ORM was spent trying (§9.1).
- **Publication to npm is prepared and not done.** The seven packages carry the metadata, `exports`, `files` and version `0.1.0` that npm needs; `npm run test:pack` checks that what they ship installs and boots; `publish.yml` publishes them when the maintainer pushes a `v0.1.0` tag on `main` (§11.3). No tag has been pushed and nothing has been published, so a creator today works from a checkout of this repository. Publishing is the maintainer's action.
- A scaffolding CLI, which would create a world and an entry point outside this repository. Nothing of it exists.
- Plugin system via EventBus.

---

## 14. What Exists Today

| Area | Built |
|---|---|
| Workspace | npm workspaces with seven packages — `@mudloom/shared`, `@mudloom/server`, `@mudloom/storage-sqlite`, `@mudloom/transport-memory`, `@mudloom/transport-socketio`, `@mudloom/transport-telnet` and `@mudloom/client` — each compiled, or for the client prebuilt, and at version `0.1.0`; the creator's side (`game/`, `app/`) and `scripts/` run as authored under type stripping |
| Engine | World loading with its consistency checks; the command parser, registry and loader, with `help`, `who` and `quit` built in; `movePlayer` and `movePlayerTo`; room and world lifecycle hooks behind one containment; the pulse, with moves a hook orders deferred to the next beat |
| Sessions | Username validation, case-folded uniqueness, the protocol handshake, the `not-ready` refusal of a join before the world has loaded, takeover, the reconnect hold, forgetting a player when their session ends (`forgetPlayersOnLeave`), per-session command length and rate limits, the stripping of direction controls, the cap on players (`maxPlayers`, refused as `full`) |
| Characters | NPCs and enemies, `count`, runtime values, stats, removal and placement, `interactWith` |
| Items | Prototypes and instances, `takeItem`, `dropItem`, `createItem`, `destroyItem`, item values |
| Players | Stored identity, room and inventory; player values saved by autosave; player stats |
| Groups | Membership, leadership and delivery, in memory |
| Transports | `SocketIOTransport` (HTTP, static files, `/healthz`), `MemoryTransport`, `TelnetTransport`, each its own package, and the conformance suite they pass |
| Storage | `makeSqliteStores` over `node:sqlite`, in `@mudloom/storage-sqlite`, and the store contract suite |
| Client | The full-viewport React client of §5, shipped prebuilt with `clientPath` |
| Packaging | Per-package manifests, licence and README; `npm run test:pack`, which installs the packed tarballs into an empty project and boots a world on them; `ci.yml` and `publish.yml` (§11.3) |
| Demo world | Seven rooms, two characters, five enemy definitions, five item prototypes, and the world rules of §6.5 and §8.3: combat, creatures returning after a defeat, equipment, consumables, loot, item restocking, health regeneration, experience and levels, gold, a shop, a party, a boss and a quest |

Authentication, a scaffolding CLI and running more than one process are not built, and nothing has been published to npm; §13.5 states each.
