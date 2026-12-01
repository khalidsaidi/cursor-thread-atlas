import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/hooks/**/*.test.ts', 'src/state/**/*.test.ts', 'src/sources/**/*.test.ts'],
  },
});
