import { Suspense, lazy } from 'react';
import './styles/platform-gateway.css';
import { BootSkeleton, PlatformGatewayShell } from './components/PlatformGatewayShell';
import { readStoredLocale } from './utils/useDocumentMetadata';

const LazyApp = lazy(() => import('./App').then((mod) => ({ default: mod.App })));

export function AppEntry() {
  return (
    <PlatformGatewayShell>
      <Suspense fallback={<BootSkeleton locale={readStoredLocale()} />}>
        <LazyApp />
      </Suspense>
    </PlatformGatewayShell>
  );
}
