import { defineConfig } from 'vitest/config';
// The campus deployment end to end, in Docker. Run with `npm run test:pilot:campus`.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['pilot/campus-e2e/**/*.test.ts'],
    // Building the image takes minutes the first time; starting a server takes seconds.
    hookTimeout: 1_200_000,
    testTimeout: 180_000,
    // Each test continues on the servers the one before it left running.
    bail: 1,
  },
});
