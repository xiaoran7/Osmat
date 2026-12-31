import { Suspense, lazy, type ComponentType } from 'react';
import { ensureCoreLocaleMessages } from './i18n/messageCatalogStore';
import { readStoredLocale } from './utils/useDocumentMetadata';

function createLazyApp() {
  return lazy(async (): Promise<{ default: ComponentType }> => {
    try {
      const [mod] = await Promise.all([
        import('./App'),
        ensureCoreLocaleMessages(readStoredLocale()),
      ]);
      return { default: mod.App };
    } catch (error) {
      LazyApp = createLazyApp();
      throw error;
    }
  });
}

let LazyApp = createLazyApp();

export function AppEntry() {
  const CurrentLazyApp = LazyApp;
  return (
    <Suspense fallback={null}>
      <CurrentLazyApp />
    </Suspense>
  );
}
