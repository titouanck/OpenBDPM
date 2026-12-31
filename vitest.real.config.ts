import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/real/**/*.test.ts'],
    hookTimeout: 120000,
    testTimeout: 120000,
  },
});
