// The entry point of this transport. Whoever wires a world to the engine imports
// from here, so the file layout inside the directory stays this transport's own
// business: the class could be split tomorrow without touching a single caller.
//
// The .ts extension is the real one, because Node runs this side of the
// repository as authored — it erases the types and never rewrites a specifier.
export { SocketIOTransport } from './SocketIOTransport.ts';
// The options type as well: a caller building one has to be able to declare what
// it takes.
export type { SocketIOTransportOptions } from './SocketIOTransport.ts';
