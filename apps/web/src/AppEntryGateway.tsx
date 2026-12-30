import { Suspense, lazy } from 'react';
import './styles/platform-gateway.css';
import { BootSkeleton, PlatformGatewayShell } from './components/PlatformGatewayShell';
import { readStoredLocale } from './utils/useDocumentMetadata';

let appChunkPromise: Promise<{ default: typeof import('./App').App }> | null = null;

export function preloadGatewayApp(): Promise<{ default: typeof import('./App').App }> {
  if (!appChunkPromise) {
    const locale = readStoredLocale();
    appChunkPromise = Promise.all([
      import('./App'),
      import('./i18n/messages')
        .then((i18n) => i18n.ensureCoreLocaleMessages(locale))
        .then(() => import('./i18n/storeToastMessages').then((m) => m.ensureStoreToastMessages(locale))),
    ])
      .then(([mod]) => ({ default: mod.App }))
      .catch((err) => {
        appChunkPromise = null;
        LazyApp = lazy(preloadGatewayApp);
        throw err;
      });
  }
  return appChunkPromise;
}

let LazyApp = lazy(preloadGatewayApp);

export function AppEntry() {
  const CurrentLazyApp = LazyApp;
  return (
    <PlatformGatewayShell onBootPreload={preloadGatewayApp}>
      <Suspense fallback={<BootSkeleton locale={readStoredLocale()} />}>
        <CurrentLazyApp />
      </Suspense>
    </PlatformGatewayShell>
  );
}
