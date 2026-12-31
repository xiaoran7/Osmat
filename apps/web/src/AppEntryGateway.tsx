import { useEffect, useState } from 'react';
import './styles/platform-gateway.css';
import { BootSkeleton, PlatformGatewayShell } from './components/PlatformGatewayShell';
import { ensureCoreLocaleMessages } from './i18n/messageCatalogStore';
import { readStoredLocale } from './utils/useDocumentMetadata';

type AppChunk = typeof import('./App');
let appChunkPromise: Promise<AppChunk> | null = null;

export function preloadGatewayApp(): Promise<AppChunk> {
  if (!appChunkPromise) {
    appChunkPromise = Promise.all([import('./App'), ensureCoreLocaleMessages(readStoredLocale())])
      .then(([mod]) => mod);
    void appChunkPromise.catch(() => { appChunkPromise = null; });
  }
  return appChunkPromise;
}

function GatewayWorkbench() {
  const [chunk, setChunk] = useState<AppChunk | { error: unknown }>();
  useEffect(() => {
    let active = true;
    void preloadGatewayApp().then(
      mod => { if (active) setChunk(mod); },
      error => { if (active) setChunk({ error }); },
    );
    return () => { active = false; };
  }, []);
  if (!chunk) return <BootSkeleton locale={readStoredLocale()} />;
  if ('error' in chunk) throw chunk.error;
  return <chunk.App />;
}

export function AppEntry() {
  return (
    <PlatformGatewayShell onBootPreload={preloadGatewayApp}>
      <GatewayWorkbench />
    </PlatformGatewayShell>
  );
}
