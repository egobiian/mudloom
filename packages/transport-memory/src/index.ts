// The entry point of this transport. Whoever wires one up imports from here, so
// the file layout inside the package stays this transport's own business.
export { MemoryTransport } from './MemoryTransport.js';
// The handle a caller holds for one connection: it is what connect() hands back,
// so a caller storing one has to be able to declare what it is. There is no
// options type beside it because the transport takes none — it has no port, no
// path and no logger of its own to configure.
export type { IMemoryClient } from './MemoryTransport.js';
