import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { basename, resolve } from 'node:path';

/** Drops redundant legacy KaTeX `.ttf`/`.woff` fonts when the exact same family+weight `.woff2` is emitted. */
function pruneRedundantKatexFonts(): Plugin {
  const woff2Re = /^(KaTeX_[A-Za-z0-9]+-[A-Za-z]+)-.+\.woff2$/;
  const legacyRe = /^(KaTeX_[A-Za-z0-9]+-[A-Za-z]+)-.+\.(ttf|woff)$/;
  return {
    name: 'osmat-prune-katex-fonts',
    apply: 'build',
    enforce: 'post',
    generateBundle(_options, bundle) {
      const woff2Faces = new Set<string>();
      for (const fileName of Object.keys(bundle)) {
        const m = woff2Re.exec(basename(fileName));
        if (m) woff2Faces.add(m[1]!);
      }
      const removed = new Set<string>();
      for (const fileName of Object.keys(bundle)) {
        const base = basename(fileName);
        const m = legacyRe.exec(base);
        if (m && woff2Faces.has(m[1]!)) {
          delete bundle[fileName];
          removed.add(base);
        }
      }
      if (removed.size === 0) return;
      for (const [fileName, output] of Object.entries(bundle)) {
        if (output.type !== 'asset' || !/^vendor-katex-.*\.css$/.test(basename(fileName)) || typeof output.source !== 'string') continue;
        output.source = output.source.replace(/src:([^;}]+)/g, (_full, srcList: string) => {
          const kept = srcList.split(',').filter((part) => {
            const urlMatch = /url\((["']?)([^)"']+)\1\)/.exec(part);
            if (!urlMatch) return true;
            const ref = urlMatch[2]!;
            return ref.startsWith('data:') || !removed.has(basename(ref));
          });
          return kept.length > 0 ? `src:${kept.join(',')}` : _full;
        });
      }
    },
  };
}

const isGatewayPlatformBuild = process.env.VITE_OSMAT_PLATFORM_MODE === 'gateway';

function rewriteGatewayPlatformHtml(): Plugin {
  return {
    name: 'osmat-gateway-platform-html',
    apply: 'build',
    transformIndexHtml(html) {
      if (!isGatewayPlatformBuild) return html;
      return html
        .replace('<title>Osmat Agent</title>', '<title>Osmat</title>')
        .replace(/href="\.\/(favicon\.ico|icons\/[^"]+)"/g, 'href="/$1"')
        .replace(
          '<script src="./theme-boot.js">',
          '<link rel="preload" as="fetch" href="/v1/auth/me" crossorigin referrerpolicy="no-referrer" />\n    <script src="/theme-boot.js">',
        )
        .replace(
          '</head>',
          '    <meta name="description" content="Osmat 云端工作台 — 随时接续电脑工作站与多端 Agent 会话。" />\n    <meta name="theme-color" content="#b8591e" />\n    <link rel="manifest" href="/manifest.webmanifest" />\n  </head>',
        );
    },
  };
}

function resolveGatewayAppEntry(): Plugin {
  const gatewayEntry = resolve(__dirname, 'src/AppEntryGateway.tsx');
  return {
    name: 'osmat-gateway-app-entry',
    enforce: 'pre',
    resolveId(source, importer) {
      if (
        isGatewayPlatformBuild &&
        source === './AppEntry' &&
        importer?.replace(/\\/g, '/').endsWith('/apps/web/src/main.tsx')
      ) {
        return gatewayEntry;
      }
      return null;
    },
  };
}

export default defineConfig({
  base: isGatewayPlatformBuild ? '/' : './',
  plugins: [resolveGatewayAppEntry(), react(), pruneRedundantKatexFonts(), rewriteGatewayPlatformHtml()],
  resolve: {
    alias: {
      '@osmat/protocol': resolve(__dirname, '../../packages/protocol/src/index.ts'),
      '@osmat/harness/memory-and-skills': resolve(__dirname, '../../packages/harness/src/memory-and-skills.ts'),
      '@osmat/harness/prefix-hash': resolve(__dirname, '../../packages/harness/src/prefix-hash.ts'),
      '@osmat/harness/unified-diff': resolve(__dirname, '../../packages/harness/src/unified-diff.ts'),
      '@osmat/harness/entry-tokens': resolve(__dirname, '../../packages/harness/src/entry-tokens.ts'),
      '@osmat/harness/session-context-summary': resolve(__dirname, '../../packages/harness/src/session-context-summary.ts'),
      '@osmat/harness/slash-commands': resolve(__dirname, '../../packages/harness/src/slash-commands.ts'),
      '@osmat/harness/prompt-variables': resolve(__dirname, '../../packages/harness/src/prompt-variables.ts'),
      '@osmat/harness/agent-loop-approval': resolve(__dirname, '../../packages/harness/src/agent-loop-approval.ts'),
      '@osmat/harness': resolve(__dirname, '../../packages/harness/src/index.ts'),
      '@osmat/mobile-bridge': resolve(__dirname, '../../packages/mobile-bridge/src/index.ts'),
      '@osmat/plugins/http-resilience': resolve(__dirname, '../../packages/plugins/src/http-resilience.ts'),
      '@osmat/plugins/model-catalog': resolve(__dirname, '../../packages/plugins/src/model-catalog.ts'),
      '@osmat/plugins/model-discovery-pipeline': resolve(__dirname, '../../packages/plugins/src/model-discovery-pipeline.ts'),
      '@osmat/plugins/magpie-plugin': resolve(__dirname, '../../packages/plugins/src/magpie-plugin.ts'),
      '@osmat/plugins/magpie-cloud-normalizers': resolve(__dirname, '../../packages/plugins/src/magpie-cloud-normalizers.ts'),
      '@osmat/plugins/registry': resolve(__dirname, '../../packages/plugins/src/registry.ts'),
      '@osmat/plugins/wire-documents': resolve(__dirname, '../../packages/plugins/src/wire-documents.ts'),
      '@osmat/plugins/wire-generation-params': resolve(__dirname, '../../packages/plugins/src/wire-generation-params.ts'),
      '@osmat/plugins/wire-protocol-helpers': resolve(__dirname, '../../packages/plugins/src/wire-protocol-helpers.ts'),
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
          const locale = normalized.match(/\/src\/i18n\/(?:coreMessages|storeToastMessages)(En|Zh)\.ts$/);
          if (locale) return `coreMessages${locale[1]}`;
          if (
            normalized.includes('/node_modules/react/') ||
            normalized.includes('/node_modules/react-dom/') ||
            normalized.includes('/node_modules/scheduler/') ||
            normalized.includes('vite/preload-helper')
          ) {
            return 'vendor-react';
          }
          if (normalized.includes('/node_modules/katex/')) {
            return 'vendor-katex';
          }
          if (
            normalized.includes('/node_modules/mermaid/') ||
            normalized.includes('/node_modules/@mermaid-js/')
          ) {
            return 'vendor-mermaid';
          }
          if (
            normalized.includes('/vendor/agenthub/packages/remote-core/') ||
            normalized.includes('/node_modules/@xiaoran7/agenthub-remote-core/')
          ) {
            return isGatewayPlatformBuild ? 'gateway-workbench' : 'vendor-remote-core';
          }
          if (normalized.includes('/node_modules/lucide-react/')) {
            return isGatewayPlatformBuild ? 'vendor-react' : 'vendor-lucide';
          }
          if (normalized.includes('/packages/protocol/')) {
            return isGatewayPlatformBuild ? 'vendor-react' : 'osmat-protocol';
          }
          if (normalized.includes('/packages/plugins/')) {
            return isGatewayPlatformBuild ? 'gateway-workbench' : 'osmat-plugins';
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
