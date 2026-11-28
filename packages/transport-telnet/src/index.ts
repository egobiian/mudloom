// The entry point of this transport. Whoever wires one up imports from here, so
// the file layout inside the package stays this transport's own business.
export { TelnetTransport } from './TelnetTransport.js';
// The options type as well: a caller building one has to be able to declare
// what it takes.
export type { TelnetTransportOptions } from './TelnetTransport.js';
