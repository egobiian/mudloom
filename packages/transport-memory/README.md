# @mudloom/transport-memory

A transport with no network under it, for testing a [Mudloom](https://github.com/egobiian/mudloom) world. A
test opens connections by calling `connect()`, sends what a client would, and
reads everything the engine sent back.

```sh
npm install --save-dev @mudloom/transport-memory
```

```ts
import { consoleLogger, GameEngine } from '@mudloom/server';
import { makeSqliteStores } from '@mudloom/storage-sqlite';
import { MemoryTransport } from '@mudloom/transport-memory';

const transport = new MemoryTransport();
const engine = new GameEngine({
  name: 'Test',
  gamePath: 'game',
  stores: makeSqliteStores({ dbPath: ':memory:', logger: consoleLogger }),
  transports: [transport],
});
await engine.loadWorld();
await engine.start();

const client = transport.connect();
client.send({ type: 'player:join', username: 'Tester' });
// The join completes asynchronously: wait for the welcome before playing.
while (!client.received.some((message) => message.type === 'game:welcome')) {
  await new Promise((resolve) => setTimeout(resolve, 10));
}
client.send({ type: 'player:command', input: 'say hello' });
// client.received holds every message the engine sent, in order.

client.close();
await engine.stop();
```

A peer of [`@mudloom/server`](https://github.com/egobiian/mudloom/tree/main/packages/server), whose readme
shows a whole world.

## License

MIT
