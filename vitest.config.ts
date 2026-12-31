import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

export default defineConfig({
  resolve: {
    alias: {
      '@osmat/protocol': resolve(__dirname, 'packages/protocol/src/index.ts'),
      '@osmat/harness/memory-and-skills': resolve(__dirname, 'packages/harness/src/memory-and-skills.ts'),
      '@osmat/harness/prefix-hash': resolve(__dirname, 'packages/harness/src/prefix-hash.ts'),
      '@osmat/harness/unified-diff': resolve(__dirname, 'packages/harness/src/unified-diff.ts'),
      '@osmat/harness/entry-tokens': resolve(__dirname, 'packages/harness/src/entry-tokens.ts'),
      '@osmat/harness/session-context-summary': resolve(__dirname, 'packages/harness/src/session-context-summary.ts'),
      '@osmat/harness/slash-commands': resolve(__dirname, 'packages/harness/src/slash-commands.ts'),
      '@osmat/harness/prompt-variables': resolve(__dirname, 'packages/harness/src/prompt-variables.ts'),
      '@osmat/harness/agent-loop-approval': resolve(__dirname, 'packages/harness/src/agent-loop-approval.ts'),
      '@osmat/harness': resolve(__dirname, 'packages/harness/src/index.ts'),
      '@osmat/mobile-bridge': resolve(__dirname, 'packages/mobile-bridge/src/index.ts'),
      '@osmat/plugins/http-resilience': resolve(__dirname, 'packages/plugins/src/http-resilience.ts'),
      '@osmat/plugins/model-catalog': resolve(__dirname, 'packages/plugins/src/model-catalog.ts'),
      '@osmat/plugins/model-discovery-pipeline': resolve(__dirname, 'packages/plugins/src/model-discovery-pipeline.ts'),
      '@osmat/plugins/magpie-plugin': resolve(__dirname, 'packages/plugins/src/magpie-plugin.ts'),
      '@osmat/plugins/magpie-cloud-normalizers': resolve(__dirname, 'packages/plugins/src/magpie-cloud-normalizers.ts'),
      '@osmat/plugins/registry': resolve(__dirname, 'packages/plugins/src/registry.ts'),
      '@osmat/plugins/wire-documents': resolve(__dirname, 'packages/plugins/src/wire-documents.ts'),
      '@osmat/plugins/wire-generation-params': resolve(__dirname, 'packages/plugins/src/wire-generation-params.ts'),
      '@osmat/plugins/wire-protocol-helpers': resolve(__dirname, 'packages/plugins/src/wire-protocol-helpers.ts'),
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
