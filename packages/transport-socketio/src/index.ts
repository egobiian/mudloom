// The entry point of this transport. Whoever wires a world to the engine imports
// from here, so the file layout inside the package stays this transport's own
// business: the class could be split tomorrow without touching a single caller.
export { SocketIOTransport } from './SocketIOTransport.js';
// The options type as well: a caller building one has to be able to declare what
// it takes.
export type { SocketIOTransportOptions } from './SocketIOTransport.js';
