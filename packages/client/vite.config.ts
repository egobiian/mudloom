import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  // The page goes into a directory of its own under dist/, beside the package's
  // compiled Node entry (dist/index.js, from tsconfig.lib.json). Vite empties
  // its output directory before every build, and one shared with that entry
  // would delete it. node/index.ts names this path; the two move together.
  build: {
    outDir: 'dist/web',
  },
  server: {
    proxy: {
      '/socket.io': {
        target: 'http://localhost:3000',
        ws: true,
      },
    },
  },
});
