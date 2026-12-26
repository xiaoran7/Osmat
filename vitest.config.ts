import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

export default defineConfig({
  resolve: {
    alias: {
      '@osmat/protocol': resolve(__dirname, 'packages/protocol/src/index.ts'),
      '@osmat/harness/prefix-hash': resolve(__dirname, 'packages/harness/src/prefix-hash.ts'),
      '@osmat/harness/unified-diff': resolve(__dirname, 'packages/harness/src/unified-diff.ts'),
      '@osmat/harness': resolve(__dirname, 'packages/harness/src/index.ts'),
      '@osmat/mobile-bridge': resolve(__dirname, 'packages/mobile-bridge/src/index.ts'),
      '@osmat/plugins': resolve(__dirname, 'packages/plugins/src/index.ts')
    }
  },
  test: {
    include: ['packages/**/test/**/*.test.ts', 'apps/**/test/**/*.test.ts'],
    setupFiles: ['apps/web/test/setup-i18n-test-preload.ts'],
    environment: 'node',
    testTimeout: 15_000,
    maxWorkers: 4
  }
});
