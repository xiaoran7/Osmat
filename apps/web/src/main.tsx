import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { AppEntry } from './AppEntry';
import { OsmatErrorBoundary } from './components/OsmatErrorBoundary';
import { shouldLoadRemoteWebFonts } from './lib/platformGateway';
import './styles/cds-tokens.css';

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('Missing #root container for Osmat Workbench');
}

if (typeof window.__TAURI_INTERNALS__?.invoke === 'function') document.documentElement.dataset.desktopHost = 'true';

createRoot(rootElement).render(
  <StrictMode>
    <OsmatErrorBoundary scope="root">
      <AppEntry />
    </OsmatErrorBoundary>
  </StrictMode>
);

// Non-blocking progressive webfont enhancement (disabled in gateway builds by default; system-first stack)
if (shouldLoadRemoteWebFonts()) {
  window.addEventListener(
    'load',
    () => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href =
        'https://fonts.googleapis.com/css2?family=Inter:opsz,wght@14..32,400;14..32,500;14..32,600&family=JetBrains+Mono:wght@400;500&display=swap';
      document.head.appendChild(link);
    },
    { once: true },
  );
}
