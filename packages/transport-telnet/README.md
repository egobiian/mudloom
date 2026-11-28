# @mudloom/transport-telnet

A telnet transport for the [Mudloom](https://github.com/egobiian/mudloom) engine: players connect with any
telnet or raw TCP client and play in plain text.

```sh
npm install @mudloom/transport-telnet
```

```ts
import { TelnetTransport } from '@mudloom/transport-telnet';

const telnet = new TelnetTransport({ port: 4000 });
// new GameEngine({ ..., transports: [webTransport, telnet] })
```

It runs beside any other transport: players on telnet and on the web share one
world. Then `telnet localhost 4000`.

A peer of [`@mudloom/server`](https://github.com/egobiian/mudloom/tree/main/packages/server), whose readme
shows a whole world.

## License

MIT
