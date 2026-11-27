# @mudloom/storage-sqlite

The SQLite stores for the [Mudloom](https://github.com/egobiian/mudloom) engine: players, their values and
item instances, in one database file. It runs on Node's built-in
`node:sqlite`, so it installs no database driver. Requires Node.js 26 or later.

```sh
npm install @mudloom/storage-sqlite
```

```ts
import { consoleLogger, GameEngine } from '@mudloom/server';
import { makeSqliteStores } from '@mudloom/storage-sqlite';

const stores = makeSqliteStores({ dbPath: 'data/world.db', logger: consoleLogger });
// new GameEngine({ ..., stores, logger: consoleLogger })
```

The database is created, with its directory, on first open, and migrated
forward on every open. `dbPath: ':memory:'` keeps nothing on disk; with the
engine's `forgetPlayersOnLeave`, a game keeps nobody's progress.

A peer of [`@mudloom/server`](https://github.com/egobiian/mudloom/tree/main/packages/server), whose readme
shows a whole world.

## License

MIT
