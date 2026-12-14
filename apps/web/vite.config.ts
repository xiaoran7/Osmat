import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';

export default defineConfig({
  base: './',
  plugins: [react()],
  resolve: {
    alias: {
      '@osmat/protocol': resolve(__dirname, '../../packages/protocol/src/index.ts'),
      '@osmat/harness': resolve(__dirname, '../../packages/harness/src/index.ts'),
      '@osmat/mobile-bridge': resolve(__dirname, '../../packages/mobile-bridge/src/index.ts'),
      '@osmat/plugins': resolve(__dirname, '../../packages/plugins/src/index.ts')
    }
  },
  build: {
    target: 'esnext',
    outDir: 'dist',
    emptyOutDir: true,
    cssCodeSplit: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalized = id.replace(/\\/g, '/');
          if (
            normalized.includes('/node_modules/react/') ||
            normalized.includes('/node_modules/react-dom/') ||
            normalized.includes('/node_modules/scheduler/')
          ) {
            return 'vendor-react';
          }
          if (normalized.includes('/node_modules/katex/')) {
            return 'vendor-katex';
          }
          if (normalized.includes('/packages/harness/')) {
            return 'osmat-harness';
          }
          if (normalized.includes('/packages/plugins/')) {
            return 'osmat-plugins';
          }
          return undefined;
        }
      }
    }
  },
  server: {
    port: 5190,
    proxy: {
      '/v1': 'http://127.0.0.1:4390',
      '/v3': 'http://127.0.0.1:4390'
    }
  },
  preview: {
    port: 4173,
    proxy: {
      '/v1': 'http://127.0.0.1:4390',
      '/v3': 'http://127.0.0.1:4390'
    }
  }
});
