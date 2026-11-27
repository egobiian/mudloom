import { fileURLToPath } from 'node:url';

// The Node side of this package, and all of it: where the built page is. The
// package ships the client already bundled, so a game that serves it hands this
// path to a transport that serves static files — @mudloom/transport-socketio
// takes it as `clientPath` — and installs neither React nor Vite to do so.
//
// Resolved from this module rather than the working directory, which differs
// between launch modes. `../dist/web` names the same directory from both places
// this file runs: compiled, as dist/index.js, and as source, as node/index.ts,
// which is how the test suite imports it. Both sit one level below the package
// root, and the page is always at dist/web/ beside the compiled entry, where
// `vite build` writes it — into a directory of its own, so that emptying it
// before each build never deletes this file's output.
export const clientPath: string = fileURLToPath(new URL('../dist/web', import.meta.url));
