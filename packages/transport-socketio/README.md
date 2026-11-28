# @mudloom/transport-socketio

A socket.io transport for the [Mudloom](https://github.com/egobiian/mudloom) engine. It speaks the protocol of
the web client and, given a `clientPath`, serves that client's files from the
same port, along with a `/healthz` route.

```sh
npm install @mudloom/transport-socketio @mudloom/client
```

```ts
import { clientPath } from '@mudloom/client';
import { SocketIOTransport } from '@mudloom/transport-socketio';

const transport = new SocketIOTransport({ port: 3000, clientPath });
// new GameEngine({ ..., transports: [transport] })
```

`port: 0` asks the operating system for a free port; `transport.getPort()`
reads it back once the engine has started. Leave `clientPath` out to serve
only the socket.

A peer of [`@mudloom/server`](https://github.com/egobiian/mudloom/tree/main/packages/server), whose readme
shows a whole world.

## License

MIT
