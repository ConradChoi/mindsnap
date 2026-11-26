import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { include: ['test/**/*.test.ts'], fileParallelism: false, globalSetup: ['test/helpers/pg-global-setup.ts'] },
});
