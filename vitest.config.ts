import { resolve } from 'node:path';

import { defineConfig } from 'vitest/config';

// @mudloom/shared resolves through node_modules to dist/index.js at runtime,
// same as it would for any consumer outside this repository. This alias is
// the runtime half of the source mapping tests/tsconfig.json sets up for
// tsc: without it the suite would typecheck against source and run against
// whatever dist/ a previous build left behind — silently, since a stale
// dist/ still resolves.
export default defineConfig({
  resolve: {
    alias: {
      '@mudloom/shared': resolve(import.meta.dirname, 'packages/shared/src/index.ts'),
    },
  },
  test: {
    include: ['tests/**/*.test.ts'],
  },
});
