import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

declare const __OSMAT_BUNDLED_VERSION__: string | undefined;

export const SERVER_VERSION: string = (() => {
  if (typeof __OSMAT_BUNDLED_VERSION__ === 'string' && __OSMAT_BUNDLED_VERSION__.trim()) {
    return __OSMAT_BUNDLED_VERSION__.trim();
  }
  try {
    const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
})();
