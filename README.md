# Mudloom

Mudloom is an engine and toolkit for building MUD-style (Multi-User Dungeon) games in strict TypeScript. You write the world as typed files in `game/`; the engine loads and runs it.

The design is documented in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Quick start

Requires **Node.js >= 26**.

```sh
npm install
npm run build
npm start
```

Open http://localhost:3000.

For development, `npm run dev` rebuilds on change and serves the client with hot reload on http://localhost:5173 (it proxies the socket to the game server on port 3000).

## Configuration

`app/main.ts` reads these environment variables. All are optional.

| Variable | Default | Meaning |
|---|---|---|
| `MUD_NAME` | `Mudloom` | The game's name. |
| `PORT` | `3000` | Port the web server and socket listen on. |
| `MUD_DB_PATH` | `data/mudloom.db` | SQLite file where players and items are kept. |
| `MUD_MAX_PLAYERS` | `100` | Players the game holds at once; further joins are told the game is full. |

Set `MUD_DB_PATH=:memory:` to keep nothing: no file is created and each player is forgotten when they leave.

## Repository layout

| Directory | Holds |
|---|---|
| `packages/shared/` | Types shared by the server and the client. |
| `packages/server/` | The engine, as a library. |
| `packages/client/` | The React client, prebuilt, and the path a transport serves it from. |
| `packages/storage-sqlite/` | The SQLite implementation of the engine's stores. |
| `packages/transport-socketio/` | The web transport: socket.io, and the client's static files. |
| `packages/transport-telnet/` | The telnet transport. |
| `packages/transport-memory/` | The in-memory transport, for tests. |
| `game/` | The world: rooms, characters, items, commands. |
| `app/` | The entry point that wires the world to the engine. |
| `scripts/` | The repository's own scripts, such as the pack check. |
| `tests/` | The test suite. |
| `docs/` | Documentation. |

Everything a game needs to run is a package under `packages/`, laid out to be published to npm as `@mudloom/*` at one shared version; none has been published yet. A creator writes only a world (`game/`) and an entry point (`app/main.ts`).

## Writing a world

Every file in `game/` is plain TypeScript, run as authored with no build step, as are `app/` and `scripts/`. Relative imports there carry the `.ts` extension.

| Path | Holds |
|---|---|
| `game/rooms/` | One file per room. |
| `game/npcs/` | Non-player characters. |
| `game/enemies/` | Hostile creatures. |
| `game/items/` | Items. |
| `game/commands/` | One file per command. |
| `game/behaviour/` | Shared logic the world's commands and hooks call. |
| `game/world.ts` | World-wide hooks: `onPlayerJoin`, `onPlayerLeave`, `onPulse`. |

A room, from `game/rooms/tavern.ts`:

```ts
import type { IRoomDef } from '@mudloom/shared';

const tavern: IRoomDef = {
  id: 'tavern',
  name: 'Tavern',
  description: 'A low-beamed room where a bank of coals keeps the dark off.',
  detail: 'Benches crowd around tables scarred by decades of set-down tankards.',
  exits: { south: 'town-square' },
};

export default tavern;
```

A command, abridged from `game/commands/dance.ts`:

```ts
import type { ICommandDef } from '@mudloom/shared';

const dance: ICommandDef = {
  name: 'dance',
  description: 'Dance where you stand, for whoever is watching.',
  usage: 'dance',
  category: 'Social',
  execute(playerId, _args, engine) {
    engine.sendTo(playerId, {
      type: 'narrative',
      content: 'You turn twice on the spot, arms wide, and finish with a low bow.',
    });
  },
};

export default dance;
```

## The demo

The world in `game/` is a small demo: seven rooms, characters, enemies, a shop and a party system. `help` lists the commands by category; `quit` leaves the game.

| Category | Commands |
|---|---|
| World & movement | `look`, `go`, `north`, `south`, `east`, `west`, `northeast`, `northwest`, `southeast`, `southwest`, `consider` |
| Social | `say`, `shout`, `tell`, `emote`, `dance`, `interact` |
| Party | `invite`, `accept`, `decline`, `leave`, `promote`, `follow`, `assist`, `gsay` |
| Combat & items | `attack`, `flee`, `take`, `drop`, `use`, `equip`, `remove` |
| Character & trade | `score`, `inventory`, `quest`, `list`, `buy`, `sell` |

## Transports and storage

The engine is handed the transports it listens on and the stores it writes to. `app/main.ts` imports `@mudloom/storage-sqlite` and `@mudloom/transport-socketio` by package name, and takes the client's location from `@mudloom/client`. It uses:

```ts
stores: makeSqliteStores({ dbPath, logger }),
transports: [new SocketIOTransport({ port, clientPath })],
```

| Transport | Use |
|---|---|
| `SocketIOTransport` | The web client. |
| `TelnetTransport` | Raw TCP clients. |
| `MemoryTransport` | Tests. |

To also accept telnet, `import { TelnetTransport } from '@mudloom/transport-telnet'` in `app/main.ts` and add `new TelnetTransport({ port: 4000 })` to the `transports` list. Then connect with `nc localhost 4000`.

## Scripts

Run from the root.

| Command | Does |
|---|---|
| `npm run dev` | Builds, then runs the game server in watch mode and the client dev server. |
| `npm run build` | Compiles the packages and bundles the client. |
| `npm start` | Runs the game server and serves the client build. Run `npm run build` first. |
| `npm test` | Runs the test suite. |
| `npm run typecheck` | Typechecks every project. |
| `npm run test:pack` | Packs every package, installs the tarballs into an empty project and boots a world on them over the memory, socket.io and telnet transports. Needs the network once, for `socket.io`. |

`npm install` also enables the repository's git hooks.

## Contributing

Mudloom is built by its author for their own games. Pull requests are not accepted, but bug reports are welcome as issues, and you are free to fork it under the license below. See [CONTRIBUTING.md](CONTRIBUTING.md), and [SECURITY.md](SECURITY.md) for reporting a vulnerability.

## License

[MIT](LICENSE)
