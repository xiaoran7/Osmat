import { App } from './App';
import { ensureCoreLocaleMessages } from './i18n/messages';
import { readStoredLocale } from './utils/useDocumentMetadata';

await ensureCoreLocaleMessages(readStoredLocale());

export function AppEntry() {
  return <App />;
}
