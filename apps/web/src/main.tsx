import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { OsmatErrorBoundary } from './components/OsmatErrorBoundary';
import { PlatformGatewayShell } from './components/PlatformGatewayShell';
import './styles/cds-tokens.css';
import './styles/remote-shell.css';
import './styles/remote-timeline-composer.css';
import './styles/remote-modals.css';
import './styles/legacy-bridge.css';
import './styles/product-v2.css';
import './styles/markdown.css';
import './styles/context-sidebar.css';
import './styles/product-motion.css';
import './styles/icon-motion.css';
import './styles/acrylic-and-backdrop.css';
import './styles/agenthub-stage.css';
import './styles/agenthub-hub.css';
import './styles/agenthub-v263.css';
import './styles/magpie-plugin.css';
import './styles/magpie-stage.css';
import './styles/live-progress.css';
import './styles/ux-craft.css';
import './styles/shell-settings-v26.css';
import './styles/mchose-glass.css';
import './styles/ux-v264.css';
import './styles/ux-v269.css';
import './styles/platform-gateway.css';

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('Missing #root container for Osmat Workbench');
}

createRoot(rootElement).render(
  <StrictMode>
    <OsmatErrorBoundary scope="root">
      <PlatformGatewayShell>
        <App />
      </PlatformGatewayShell>
    </OsmatErrorBoundary>
  </StrictMode>
);

// Non-blocking progressive webfont enhancement (never blocks FCP on offline / Android / mainland networks)
if (
  typeof window !== 'undefined' &&
  typeof document !== 'undefined' &&
  navigator.onLine !== false &&
  window.location.protocol.startsWith('http') &&
  !(window as unknown as { OsmatAndroidBridge?: unknown }).OsmatAndroidBridge
) {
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
