# @mudloom/server

The Mudloom engine: it loads a world written as TypeScript files and runs it for
many players at once. It is a library and starts nothing on its own; your entry
point builds it, hands it the stores and transports you choose, and starts it.

Requires Node.js 26 or later.

## Install

```sh
npm install @mudloom/server @mudloom/shared @mudloom/storage-sqlite @mudloom/transport-socketio @mudloom/client
```

## A world in three files

```
my-world/
├── main.ts
└── game/
    ├── rooms/hall.ts
    └── commands/say.ts
```

`game/rooms/hall.ts` — a world needs at least one room, and exactly one marked
`start: true`:

```ts
import type { IRoomDef } from '@mudloom/shared';

const hall: IRoomDef = {
  id: 'hall',
  name: 'Hall',
  description: 'A bare stone hall. Everyone starts here.',
  exits: {},
  start: true,
};

export default hall;
```

`game/commands/say.ts`:

```ts
import type { ICommandDef } from '@mudloom/shared';

const say: ICommandDef = {
  name: 'say',
  description: 'Speak to everyone in the room.',
  usage: 'say <words>',
  execute(playerId, args, engine) {
    const player = engine.getPlayer(playerId);
    const roomId = engine.getPlayerRoomId(playerId);
    if (player === undefined || roomId === undefined) return;
    engine.broadcastChat(roomId, { from: player.username, message: args.join(' '), timestamp: Date.now() });
  },
};

export default say;
```

`main.ts`:

```ts
import { join } from 'node:path';

import { clientPath } from '@mudloom/client';
import { consoleLogger, GameEngine } from '@mudloom/server';
import { makeSqliteStores } from '@mudloom/storage-sqlite';
import { SocketIOTransport } from '@mudloom/transport-socketio';

const engine = new GameEngine({
  name: 'My World',
  gamePath: join(import.meta.dirname, 'game'),
  logger: consoleLogger,
  stores: makeSqliteStores({
    dbPath: join(import.meta.dirname, 'data', 'world.db'),
    logger: consoleLogger,
  }),
  transports: [new SocketIOTransport({ port: 3000, clientPath })],
});

await engine.loadWorld();
await engine.start();

process.on('SIGINT', () => void engine.stop().then(() => process.exit(0)));
process.on('SIGTERM', () => void engine.stop().then(() => process.exit(0)));
```

Run it with `node main.ts` and open http://localhost:3000. Node strips the
types as it loads each file, so there is no build step; a relative import in
your world names its real `.ts` extension.

`help`, `who` and `quit` come with the engine. Everything else — rooms,
characters, items, commands and the rules between them — is the world's.

## Learn more

The [repository](https://github.com/egobiian/mudloom) holds a complete demo world in `game/`, its entry point
in `app/main.ts`, and the design document,
[`docs/ARCHITECTURE.md`](https://github.com/egobiian/mudloom/blob/main/docs/ARCHITECTURE.md), which covers the
engine API, world hooks and the store and transport seams.

## License

MIT
