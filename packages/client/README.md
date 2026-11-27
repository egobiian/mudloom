# @mudloom/client

The web client for [Mudloom](https://github.com/egobiian/mudloom) games, already built. A game installs it to
serve it and needs neither React nor a bundler for that: the package exports
the path of its built page, which a transport serves as static files.

```sh
npm install @mudloom/client
```

```ts
import { clientPath } from '@mudloom/client';
import { SocketIOTransport } from '@mudloom/transport-socketio';

const transport = new SocketIOTransport({ port: 3000, clientPath });
```

The client renders what the engine sends — rooms, chat, stats, inventory and
group — and resolves no game logic of its own, so the same build serves any
world.

## License

MIT
