import { Suspense, lazy } from 'react';
import './styles/platform-gateway.css';
import { BootSkeleton, PlatformGatewayShell } from './components/PlatformGatewayShell';
import { readStoredLocale } from './utils/useDocumentMetadata';

const LazyApp = lazy(async () => {
  const [mod] = await Promise.all([
    import('./App'),
    import('./i18n/messages').then((i18n) => i18n.ensureCoreLocaleMessages(readStoredLocale())),
  ]);
  return { default: mod.App };
});

export function AppEntry() {
  return (
    <PlatformGatewayShell>
      <Suspense fallback={<BootSkeleton locale={readStoredLocale()} />}>
        <LazyApp />
      </Suspense>
    </PlatformGatewayShell>
  );
}
