import { defineConfig } from 'vitest/config';
// The campus load test, in Docker. Run with `npm run load:campus`. It is not part of CI: it takes
// long, and its numbers are those of the machine it runs on.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['pilot/campus-load/**/*.load.ts'],
    hookTimeout: 1_200_000,
    testTimeout: 3_600_000,
    // One server at a time, or they would slow each other down.
    fileParallelism: false,
  },
});
