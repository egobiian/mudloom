// The entry point of this transport. Whoever wires one up imports from here, so
// the file layout inside the directory stays this transport's own business.
//
// The .ts extension is the real one, because Node runs this side of the
// repository as authored — it erases the types and never rewrites a specifier.
export { TelnetTransport } from './TelnetTransport.ts';
// The options type as well: a caller building one has to be able to declare
// what it takes.
export type { TelnetTransportOptions } from './TelnetTransport.ts';
