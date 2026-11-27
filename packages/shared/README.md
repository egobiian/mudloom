# @mudloom/shared

The contract between the [Mudloom](https://github.com/egobiian/mudloom) engine and everything that talks to
it: the types a world is written against (`IRoomDef`, `ICommandDef`,
`IEngineAPI` and the rest), the events that cross the socket, and the few pure
functions both ends must agree on, such as `matchByName`. It has no runtime
dependencies.

```sh
npm install @mudloom/shared
```

```ts
import type { IRoomDef } from '@mudloom/shared';
```

A world needs it beside [`@mudloom/server`](https://github.com/egobiian/mudloom/tree/main/packages/server),
whose readme shows a whole world.

## License

MIT
