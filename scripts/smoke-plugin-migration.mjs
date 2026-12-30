/**
 * Osmat Real-Browser CDP Plugin Lifecycle Continuity Smoke (`scripts/smoke-plugin-migration.mjs`).
 * Zero external dependencies — launches an isolated local read-only `:3425`-style mock Magpie
 * HTTP server plus the real built `@osmat/server` + `@osmat/web/dist` and drives Headless
 * Chrome/Edge over native Node 22+ CDP WebSocket to verify the O4 Web plugin lifecycle:
 *   1. Cold startup with Magpie `not_installed`: zero uncaught page/console errors, zero
 *      horizontal overflow, `GET /v1/plugins/magpie/lifecycle` reports `not_installed`,
 *      Local Chat composer reachable, Magpie stage and header trigger absent.
 *   2. Install, enable & configure Magpie via live Settings UI (`MagpiePluginLifecycleCard`
 *      -> `MagpiePluginSheet`) pointing at the isolated read-only mock server, open the Magpie
 *      telemetry stage, assert real rendered quota cards and model catalog data appear, and
 *      enforce zero `:3430` requests across both browser CDP traffic and server outbound
 *      `fetchImpl` (via an injected target-restricted fetch guard).
 *   3. Disable Magpie, assert clean fallback to Local Chat without blank screens or console
 *      errors, perform non-Magpie UI interaction & settings update, uninstall Magpie via the
 *      two-step Settings UI confirmation, reload the page, and verify both non-Magpie settings
 *      and `not_installed` plugin state persist after reload.
 *
 * Enforces Windows Chrome anti-lockout safety (`Local State` pre-write / shared profile reuse)
 * and kills the full browser process tree plus mock/local servers in `finally`.
 *
 * Usage:
 *   node scripts/smoke-plugin-migration.mjs [--screenshots <dir>]
 *
 * Author: Tanner
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  dismissDiscoveryDialog,
  findBrowserBin,
  launchChromeCdp,
  prepareSafeProfileDir,
  stopChildProcess,
} from './smoke-cdp-harness.mjs';
import {
  MOCK_MODEL_PRIMARY,
  MOCK_MODEL_SECONDARY,
  MOCK_QUOTA_LABEL,
  assertGuardedServerFetch,
  createGuardedServerFetch,
  startMockMagpieServer,
} from './smoke-plugin-mock-magpie.mjs';

export { launchChromeCdp };

const ROOT = process.cwd();
const args = process.argv.slice(2);
const ssIdx = args.indexOf('--screenshots');
const screenshotsDir = ssIdx >= 0 && args[ssIdx + 1] ? resolve(args[ssIdx + 1]) : null;
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForAppMount(cdp, sessionId, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const mounted = await cdp.eval(
        sessionId,
        `Boolean(document.querySelector('.remote-main > header') && document.querySelector('.remote-composer-shell'))`,
      );
      if (mounted) return true;
    } catch {
      // Transient execution context teardown during navigation/reload; retry until deadline.
    }
    await delay(150);
  }
  return false;
}

async function reloadAndWaitForMount(cdp, sessionId) {
  const prevLen = cdp.events.length;
  await cdp.send('Page.reload', { ignoreCache: false }, sessionId);
  const loadDeadline = Date.now() + 8_000;
  while (Date.now() < loadDeadline) {
    if (cdp.events.slice(prevLen).some((evt) => evt.method === 'Page.loadEventFired')) break;
    await delay(80);
  }
  return waitForAppMount(cdp, sessionId);
}

function collectRuntimeErrors(cdp, fromIndex) {
  const errors = [];
  for (const evt of cdp.events.slice(fromIndex)) {
    if (evt.method === 'Runtime.exceptionThrown') {
      const txt = evt.params?.exceptionDetails?.exception?.description || evt.params?.exceptionDetails?.text || 'Unknown exception';
      errors.push(`exception: ${txt}`);
    } else if (evt.method === 'Runtime.consoleAPICalled' && evt.params?.type === 'error') {
      const argsText = (evt.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ').trim();
      errors.push(`console.error: ${argsText || 'error'}`);
    }
  }
  return errors;
}

function collectPort3430Requests(cdp, fromIndex) {
  const hits = [];
  for (const evt of cdp.events.slice(fromIndex)) {
    if (evt.method === 'Network.requestWillBeSent') {
      const reqUrl = evt.params?.request?.url || '';
      if (/:3430\b/.test(reqUrl)) hits.push(reqUrl);
    }
  }
  return hits;
}

async function captureShot(cdp, sessionId, filename) {
  if (!screenshotsDir) return;
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
  writeFileSync(join(screenshotsDir, filename), Buffer.from(shot.data, 'base64'));
}

async function openMagpieSettingsCard(cdp, sessionId, expectedState) {
  return cdp.eval(sessionId, `(async () => {
    const wait = (ms = 80) => new Promise(r => setTimeout(r, ms));
    const poll = async (fn, tries = 40, ms = 100) => {
      for (let i = 0; i < tries; i++) {
        const val = fn();
        if (val) return val;
        await wait(ms);
      }
      return null;
    };
    if (!document.querySelector('.settings-page:not(.is-cached-hidden)')) {
      document.querySelector('.sidebar-settings-btn')?.click();
    }
    const pluginsNav = await poll(() => [...document.querySelectorAll('.settings-md-nav-item, [data-settings-cat="plugins"]')]
      .find(el => (el.textContent || '').includes('插件') || (el.textContent || '').includes('Plugins')));
    if (!pluginsNav) return { ok: false, step: 'plugins-nav-missing' };
    pluginsNav.click();

    const magpieRow = await poll(() => document.querySelector('.settings-md-detail button.ht-row-stretch-btn[aria-label*="Magpie"]'));
    if (!magpieRow) return { ok: false, step: 'magpie-row-missing' };
    magpieRow.click();

    const card = await poll(() => document.querySelector('[data-magpie-lifecycle-state=' + ${JSON.stringify(expectedState)} + ']'));
    if (!card) return { ok: false, step: 'lifecycle-state-missing:' + ${JSON.stringify(expectedState)} };
    return { ok: true, formPresent: Boolean(document.querySelector('form.mp-settings-form')) };
  })()`);
}

async function runLifecycleSmoke(cdp, baseUrl, mockMagpie, serverFetchGuard, failures) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const startEventLen = cdp.events.length;

  try {
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Network.enable', {}, sessionId);
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    }, sessionId);

    // Phase 1: Cold startup with Magpie not_installed
    await cdp.send('Page.navigate', { url: baseUrl }, sessionId);
    if (!(await waitForAppMount(cdp, sessionId))) {
      failures.push('[Phase 1] App failed to mount header and composer on cold startup.');
      return;
    }
    await cdp.eval(sessionId, `(() => {
      localStorage.setItem('osmat-theme', 'light');
      localStorage.removeItem('osmat.v24.ui-prefs');
      localStorage.removeItem('osmat.v25.stage-state');
      localStorage.removeItem('osmat.v25.session-drafts');
    })()`);
    if (!(await reloadAndWaitForMount(cdp, sessionId))) {
      failures.push('[Phase 1] App failed to mount after clean localStorage reset.');
      return;
    }
    await dismissDiscoveryDialog(cdp, sessionId, { discoveryAttempts: 35, openAttempts: 15, closeAttempts: 15 });
    await delay(250);

    const phase1 = await cdp.eval(sessionId, `(async () => {
      const lifecycleRes = await fetch('/v1/plugins/magpie/lifecycle').then(r => r.json()).catch(() => null);
      const lifecycle = lifecycleRes?.lifecycle ?? null;
      const overflowX = document.documentElement.scrollWidth - window.innerWidth;
      const stage = document.querySelector('[data-stage]')?.getAttribute('data-stage') || '';
      const composer = document.querySelector('.remote-composer-shell');
      const cRect = composer?.getBoundingClientRect();
      const sRect = document.querySelector('.remote-send-btn')?.getBoundingClientRect();
      const composerReachable = Boolean(
        composer?.querySelector('textarea') && cRect && cRect.width > 100 && cRect.height > 30 &&
        cRect.left >= -1 && cRect.right <= window.innerWidth + 1 && cRect.bottom <= window.innerHeight + 2 &&
        sRect && sRect.width >= 28 && sRect.height >= 28
      );
      const magpieStagePresent = Boolean(document.querySelector('.mp-stage-root'));
      const magpieHeaderBtnPresent = Boolean(
        document.querySelector('.mp-header-icon-btn[aria-label*="Magpie"], .mp-header-icon-btn[title*="Magpie"]')
      );
      return {
        lifecycleState: lifecycle?.state || null,
        lifecycleInstalled: lifecycle?.installed ?? null,
        overflowX,
        stage,
        composerReachable,
        magpieStagePresent,
        magpieHeaderBtnPresent,
      };
    })()`);

    if (phase1.lifecycleState !== 'not_installed' || phase1.lifecycleInstalled !== false) {
      failures.push(`[Phase 1] Expected cold start lifecycle state="not_installed", got ${JSON.stringify({ state: phase1.lifecycleState, installed: phase1.lifecycleInstalled })}`);
    }
    if (phase1.overflowX > 1) failures.push(`[Phase 1] Horizontal overflow on cold start: +${phase1.overflowX}px`);
    if (phase1.stage !== 'local') failures.push(`[Phase 1] Expected data-stage="local", got "${phase1.stage}"`);
    if (!phase1.composerReachable) failures.push('[Phase 1] Local Chat composer not reachable on cold start');
    if (phase1.magpieStagePresent) failures.push('[Phase 1] Magpie stage should be absent when not_installed');
    if (phase1.magpieHeaderBtnPresent) failures.push('[Phase 1] Magpie header trigger should be absent when not_installed');
    await captureShot(cdp, sessionId, '01-cold-start-not-installed.png');
    console.log(`[OK] Phase 1: Cold startup with Magpie ${phase1.lifecycleState} (stage=${phase1.stage}, overflowX=${phase1.overflowX}px)`);

    // Phase 2: Install, enable & configure Magpie via live Settings UI -> open telemetry -> assert real quota & model data
    const phase2Open = await openMagpieSettingsCard(cdp, sessionId, 'not_installed');
    if (!phase2Open.ok || phase2Open.formPresent) {
      failures.push(`[Phase 2] Failed to open Magpie not_installed Settings card (or form was not hidden): ${JSON.stringify(phase2Open)}`);
      return;
    }
    await captureShot(cdp, sessionId, '02-settings-not-installed.png');

    const phase2Config = await cdp.eval(sessionId, `(async () => {
      const wait = (ms = 80) => new Promise(r => setTimeout(r, ms));
      const poll = async (fn, tries = 40, ms = 100) => {
        for (let i = 0; i < tries; i++) {
          const val = fn();
          if (val) return val;
          await wait(ms);
        }
        return null;
      };
      const setReactInput = (el, value) => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };
      const card = document.querySelector('[data-magpie-lifecycle-state="not_installed"]');
      const installBtn = [...(card?.querySelectorAll('button') ?? [])].find((el) => {
        const text = (el.textContent || '').trim();
        return text.includes('安装插件') || text.includes('Install plugin');
      });
      if (!installBtn) return { ok: false, step: 'install-btn-missing' };
      installBtn.click();

      const installedCard = await poll(() => document.querySelector('[data-magpie-lifecycle-state="installed_disabled"]'));
      if (!installedCard) return { ok: false, step: 'installed-disabled-timeout' };

      const form = await poll(() => document.querySelector('form.mp-settings-form'));
      if (!form) return { ok: false, step: 'magpie-form-missing' };

      const [enableBtn, reuseBtn] = [...form.querySelectorAll('button[role="switch"], .ht-row-stretch-btn')];
      if (!enableBtn || !reuseBtn) return { ok: false, step: 'switches-missing' };
      if (enableBtn.getAttribute('aria-checked') !== 'true') { enableBtn.click(); await wait(); }
      if (reuseBtn.getAttribute('aria-checked') === 'true') { reuseBtn.click(); await wait(); }

      const urlInput = await poll(() => form.querySelector('input[type="url"]'), 20);
      if (!urlInput) return { ok: false, step: 'url-input-missing' };
      setReactInput(urlInput, ${JSON.stringify(mockMagpie.url)});
      await wait();

      const submitBtn = form.querySelector('button[type="submit"]');
      if (!submitBtn) return { ok: false, step: 'submit-missing' };
      submitBtn.click();

      for (let i = 0; i < 35; i++) {
        const res = await fetch('/v1/plugins/magpie/config').then(r => r.json()).catch(() => null);
        if (res?.config?.enabled === true && res?.config?.effectiveBaseUrl === ${JSON.stringify(mockMagpie.url)}) {
          return { ok: true, effectiveBaseUrl: res.config.effectiveBaseUrl };
        }
        await wait(100);
      }
      return { ok: false, step: 'save-timeout' };
    })()`);

    if (!phase2Config.ok) {
      failures.push(`[Phase 2] Failed to install, enable & configure Magpie via Settings UI: ${JSON.stringify(phase2Config)}`);
      return;
    }

    // Close Settings overlay completely (Settings stays mounted with .is-cached-hidden when closed)
    const settingsClosed = await cdp.eval(sessionId, `(async () => {
      const wait = (ms = 100) => new Promise(r => setTimeout(r, ms));
      for (let i = 0; i < 6; i++) {
        const page = document.querySelector('.settings-page:not(.is-cached-hidden)');
        if (!page) return true;
        page.querySelector('.ht-settings-header .remote-icon-btn')?.click();
        await wait(140);
      }
      return !document.querySelector('.settings-page:not(.is-cached-hidden)');
    })()`);
    if (!settingsClosed) {
      failures.push('[Phase 2] Settings overlay did not close before opening Magpie telemetry stage.');
    }

    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }, sessionId);
    const matchingControls = await cdp.eval(sessionId, `(async () => {
      for (let attempt = 0; attempt < 30; attempt++) {
        await new Promise(requestAnimationFrame);
        const magpie = document.querySelector('.mp-header-icon-btn');
        const more = document.querySelector('.session-actions > button');
        if (!magpie || !more) continue;
        const dimensions = button => [button, button.querySelector('svg')].flatMap(element => {
          const rect = element.getBoundingClientRect();
          return [rect.width, rect.height];
        });
        const actual = dimensions(magpie);
        const expected = dimensions(more);
        if (actual.every((value, index) => value > 0 && value === expected[index])) return true;
      }
      return false;
    })()`);
    if (!matchingControls) failures.push('[Phase 2] Magpie and More icons or touch targets differ on mobile');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);

    const phase2Telemetry = await cdp.eval(sessionId, `(async () => {
      const wait = (ms = 100) => new Promise(r => setTimeout(r, ms));
      let headerBtn = null;
      for (let i = 0; i < 25 && !headerBtn; i++) {
        headerBtn = document.querySelector('.mp-header-icon-btn[aria-label*="Magpie"], .mp-header-icon-btn[title*="Magpie"]');
        if (!headerBtn) await wait();
      }
      if (!headerBtn) return { ok: false, step: 'magpie-header-btn-missing' };
      headerBtn.click();

      let quotaMatched = false;
      for (let i = 0; i < 45; i++) {
        const grid = document.querySelector('.mp-stage-root .mp-quota-grid');
        if (grid && grid.textContent.includes(${JSON.stringify(MOCK_QUOTA_LABEL)}) && grid.textContent.includes('82%')) {
          quotaMatched = true;
          break;
        }
        await wait(120);
      }
      return {
        ok: quotaMatched,
        stage: document.querySelector('[data-stage]')?.getAttribute('data-stage') || '',
        overflowQuotas: document.documentElement.scrollWidth - window.innerWidth,
        step: quotaMatched ? 'ok' : 'quota-render-timeout',
      };
    })()`);

    if (!phase2Telemetry.ok) {
      failures.push(`[Phase 2] Magpie telemetry quotas did not render mock data: ${JSON.stringify(phase2Telemetry)}`);
    } else if (phase2Telemetry.overflowQuotas > 1) {
      failures.push(`[Phase 2] Horizontal overflow on Magpie quotas view: +${phase2Telemetry.overflowQuotas}px`);
    }
    await captureShot(cdp, sessionId, '03-magpie-quotas.png');

    const phase2Models = await cdp.eval(sessionId, `(async () => {
      const wait = (ms = 100) => new Promise(r => setTimeout(r, ms));
      const modelsTab = [...document.querySelectorAll('.mp-stage-tab[role="tab"]')]
        .find(el => (el.textContent || '').includes('模型') || (el.textContent || '').includes('Models'));
      if (!modelsTab) return { ok: false, step: 'models-tab-missing' };
      modelsTab.click();

      for (let i = 0; i < 45; i++) {
        const grid = document.querySelector('.mp-stage-root .mp-models-grid');
        if (grid && grid.textContent.includes(${JSON.stringify(MOCK_MODEL_PRIMARY)}) && grid.textContent.includes(${JSON.stringify(MOCK_MODEL_SECONDARY)})) {
          return { ok: true, overflowModels: document.documentElement.scrollWidth - window.innerWidth };
        }
        await wait(120);
      }
      return { ok: false, step: 'models-render-timeout' };
    })()`);

    if (!phase2Models.ok) {
      failures.push(`[Phase 2] Magpie models tab did not render mock models: ${JSON.stringify(phase2Models)}`);
    } else if (phase2Models.overflowModels > 1) {
      failures.push(`[Phase 2] Horizontal overflow on Magpie models view: +${phase2Models.overflowModels}px`);
    }
    await captureShot(cdp, sessionId, '04-magpie-models.png');

    const mockEndpointsHit = new Set(mockMagpie.requests.map((r) => r.path.split('?')[0]));
    if (!mockEndpointsHit.has('/v1/magpie/quotas/cards') || !mockEndpointsHit.has('/v1/models')) {
      failures.push(`[Phase 2] Expected mock :3425 server to receive quota & model requests, got: ${[...mockEndpointsHit].join(', ')}`);
    }
    const nonReadOnlyMockCalls = mockMagpie.requests.filter((r) => r.method !== 'GET');
    if (nonReadOnlyMockCalls.length > 0) {
      failures.push(`[Phase 2] Unexpected non-GET request to read-only Magpie mock: ${JSON.stringify(nonReadOnlyMockCalls)}`);
    }
    const serverAllowedCalls = serverFetchGuard.getAllowedRequests();
    if (serverAllowedCalls.length === 0) {
      failures.push('[Phase 2] Expected injected server fetchImpl guard to observe outbound requests to mock Magpie.');
    }
    const serverNonGetAllowed = serverAllowedCalls.filter((r) => r.method !== 'GET');
    if (serverNonGetAllowed.length > 0) {
      failures.push(`[Phase 2] Unexpected non-GET server fetch to mock Magpie: ${JSON.stringify(serverNonGetAllowed)}`);
    }
    const phase2Browser3430 = collectPort3430Requests(cdp, startEventLen);
    const phase2Server3430 = serverFetchGuard.getPort3430Requests();
    console.log(
      `[OK] Phase 2: Magpie enabled & rendered real quotas + models (mock requests=${mockMagpie.requests.length}, server guarded=${serverAllowedCalls.length}, browser/server :3430=${phase2Browser3430.length}/${phase2Server3430.length})`,
    );

    // Phase 3: Disable Magpie -> clean fallback -> non-Magpie interaction & settings -> full reload persistence
    const phase3Disable = await cdp.eval(sessionId, `(async () => {
      const wait = (ms = 100) => new Promise(r => setTimeout(r, ms));
      const cfgTab = [...document.querySelectorAll('.mp-stage-tab[role="tab"]')]
        .find(el => (el.textContent || '').includes('网关配置') || (el.textContent || '').includes('Gateway Config'));
      if (!cfgTab) return { ok: false, step: 'gateway-config-tab-missing' };
      cfgTab.click();

      let form = null;
      for (let i = 0; i < 25 && !form; i++) {
        form = document.querySelector('form.mp-settings-form');
        if (!form) await wait();
      }
      if (!form) return { ok: false, step: 'inline-form-missing' };

      const enableBtn = form.querySelector('button[role="switch"], .ht-row-stretch-btn');
      if (!enableBtn) return { ok: false, step: 'enable-switch-missing' };
      if (enableBtn.getAttribute('aria-checked') === 'true') { enableBtn.click(); await wait(); }
      form.querySelector('button[type="submit"]')?.click();

      for (let i = 0; i < 40; i++) {
        const stage = document.querySelector('[data-stage]')?.getAttribute('data-stage');
        const composer = document.querySelector('.remote-composer-shell textarea');
        const magpieStage = document.querySelector('.mp-stage-root');
        const magpieHeaderBtn = document.querySelector('.mp-header-icon-btn[aria-label*="Magpie"], .mp-header-icon-btn[title*="Magpie"]');
        if (stage === 'local' && composer && !magpieStage && !magpieHeaderBtn) {
          return {
            ok: true,
            stage,
            overflowX: document.documentElement.scrollWidth - window.innerWidth,
            bodyTextLen: (document.body.innerText || '').trim().length,
          };
        }
        await wait(120);
      }
      return { ok: false, step: 'fallback-timeout', stage: document.querySelector('[data-stage]')?.getAttribute('data-stage') };
    })()`);

    if (!phase3Disable.ok) {
      failures.push(`[Phase 3] Disabling Magpie did not cleanly fall back to Local Chat: ${JSON.stringify(phase3Disable)}`);
      return;
    }
    if (phase3Disable.overflowX > 1) failures.push(`[Phase 3] Horizontal overflow after disabling Magpie: +${phase3Disable.overflowX}px`);
    if (phase3Disable.bodyTextLen < 20) failures.push('[Phase 3] Blank screen detected after disabling Magpie');

    const nonMagpieCheck = await cdp.eval(sessionId, `(async () => {
      const wait = (ms = 80) => new Promise(r => setTimeout(r, ms));
      const textarea = document.querySelector('.remote-composer-shell textarea');
      if (!textarea) return { ok: false, step: 'composer-textarea-missing' };
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(
        textarea,
        'Local chat continuity check after disabling Magpie',
      );
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      await wait();
      if (!textarea.value.includes('Local chat continuity check')) return { ok: false, step: 'composer-input-failed' };

      document.querySelector('.sidebar-settings-btn')?.click();
      let chatNav = null;
      for (let i = 0; i < 25 && !chatNav; i++) {
        chatNav = [...document.querySelectorAll('.settings-md-nav-item, [data-settings-cat="chat"]')]
          .find(el => (el.textContent || '').includes('对话与交互') || (el.textContent || '').includes('Chat'));
        if (!chatNav) await wait();
      }
      if (!chatNav) return { ok: false, step: 'chat-nav-missing' };
      chatNav.click();
      await wait(120);

      for (const [label, value] of [['自动压缩时机', '模型决定'], ['保留最近对话', '4 轮']]) {
        const group = document.querySelector('[role="radiogroup"][aria-label="' + label + '"]');
        const btn = [...(group?.querySelectorAll('button') ?? [])].find(el => el.textContent === value);
        if (!btn) return { ok: false, step: 'pref-missing:' + label };
        btn.click();
        await wait();
        if (btn.getAttribute('aria-checked') !== 'true') return { ok: false, step: 'pref-unchanged:' + label };
      }
      await wait(200);
      const policy = JSON.parse(localStorage.getItem('osmat.v24.ui-prefs') || '{}').chat?.contextPolicy;
      return { ok: policy?.thresholdPct === 0 && policy?.keepRecentTurns === 4, policy };
    })()`);

    if (!nonMagpieCheck.ok) {
      failures.push(`[Phase 3] Non-Magpie UI interaction/settings failed: ${JSON.stringify(nonMagpieCheck)}`);
    }

    const phase3Open = await openMagpieSettingsCard(cdp, sessionId, 'installed_disabled');
    if (!phase3Open.ok) {
      failures.push(`[Phase 3] Failed to open Magpie installed_disabled Settings card for uninstall: ${JSON.stringify(phase3Open)}`);
      return;
    }

    const phase3UninstallPrompt = await cdp.eval(sessionId, `(async () => {
      const wait = (ms = 80) => new Promise(r => setTimeout(r, ms));
      const poll = async (fn, tries = 40, ms = 100) => {
        for (let i = 0; i < tries; i++) {
          const val = fn();
          if (val) return val;
          await wait(ms);
        }
        return null;
      };
      const installedCard = document.querySelector('[data-magpie-lifecycle-state="installed_disabled"]');
      const uninstallBtn = [...(installedCard?.querySelectorAll('button') ?? [])].find((el) => {
        const text = (el.textContent || '').trim();
        return text.includes('卸载插件') || text.includes('Uninstall plugin');
      });
      if (!uninstallBtn) return { ok: false, step: 'uninstall-btn-missing' };
      uninstallBtn.click();

      const confirmRegion = await poll(() => installedCard?.querySelector('.mp-lifecycle-confirm[role="region"]'));
      if (!confirmRegion) return { ok: false, step: 'uninstall-confirm-region-missing' };
      return { ok: true };
    })()`);

    if (!phase3UninstallPrompt.ok) {
      failures.push(`[Phase 3] Failed to open two-step Magpie uninstall confirmation: ${JSON.stringify(phase3UninstallPrompt)}`);
      return;
    }
    await captureShot(cdp, sessionId, '05-uninstall-confirm.png');

    const phase3UninstallConfirm = await cdp.eval(sessionId, `(async () => {
      const wait = (ms = 80) => new Promise(r => setTimeout(r, ms));
      const poll = async (fn, tries = 40, ms = 100) => {
        for (let i = 0; i < tries; i++) {
          const val = fn();
          if (val) return val;
          await wait(ms);
        }
        return null;
      };
      const confirmRegion = document.querySelector('.mp-lifecycle-confirm[role="region"]');
      const confirmBtn = [...(confirmRegion?.querySelectorAll('button') ?? [])].find((el) => {
        const text = (el.textContent || '').trim();
        return text.includes('确认卸载') || text.includes('Confirm uninstall');
      });
      if (!confirmBtn) return { ok: false, step: 'confirm-uninstall-btn-missing' };
      confirmBtn.click();

      const uninstalled = await poll(() => {
        const card = document.querySelector('[data-magpie-lifecycle-state="not_installed"]');
        const form = document.querySelector('form.mp-settings-form');
        return card && !form ? true : null;
      });
      if (!uninstalled) {
        return {
          ok: false,
          step: 'uninstall-state-timeout',
          state: document.querySelector('[data-magpie-lifecycle-state]')?.getAttribute('data-magpie-lifecycle-state') || null,
          formPresent: Boolean(document.querySelector('form.mp-settings-form')),
        };
      }
      return { ok: true };
    })()`);

    if (!phase3UninstallConfirm.ok) {
      failures.push(`[Phase 3] Failed to confirm Magpie uninstall via Settings UI: ${JSON.stringify(phase3UninstallConfirm)}`);
      return;
    }

    if (!(await reloadAndWaitForMount(cdp, sessionId))) {
      failures.push('[Phase 3] App failed to mount after full page reload.');
      return;
    }
    await dismissDiscoveryDialog(cdp, sessionId, { discoveryAttempts: 35, openAttempts: 15, closeAttempts: 15 });
    await delay(300);

    const postReload = await cdp.eval(sessionId, `(async () => {
      const lifecycleRes = await fetch('/v1/plugins/magpie/lifecycle').then(r => r.json()).catch(() => null);
      const lifecycle = lifecycleRes?.lifecycle ?? null;
      const policy = JSON.parse(localStorage.getItem('osmat.v24.ui-prefs') || '{}').chat?.contextPolicy;
      return {
        lifecycleState: lifecycle?.state || null,
        lifecycleInstalled: lifecycle?.installed ?? null,
        policyOk: policy?.thresholdPct === 0 && policy?.keepRecentTurns === 4,
        stage: document.querySelector('[data-stage]')?.getAttribute('data-stage') || '',
        composer: Boolean(document.querySelector('.remote-composer-shell textarea')),
        magpieStage: Boolean(document.querySelector('.mp-stage-root')),
        magpieHeaderBtn: Boolean(
          document.querySelector('.mp-header-icon-btn[aria-label*="Magpie"], .mp-header-icon-btn[title*="Magpie"]')
        ),
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
      };
    })()`);

    if (postReload.lifecycleState !== 'not_installed' || postReload.lifecycleInstalled !== false) {
      failures.push(`[Phase 3] Magpie not_installed state did not persist on server after reload: ${JSON.stringify(postReload)}`);
    }
    if (!postReload.policyOk) {
      failures.push(`[Phase 3] Non-Magpie settings did not persist after reload: ${JSON.stringify(postReload)}`);
    }
    if (postReload.stage !== 'local' || !postReload.composer || postReload.magpieStage || postReload.magpieHeaderBtn) {
      failures.push(`[Phase 3] Post-reload UI state mismatch: ${JSON.stringify(postReload)}`);
    }
    if (postReload.overflowX > 1) {
      failures.push(`[Phase 3] Horizontal overflow after reload: +${postReload.overflowX}px`);
    }
    await captureShot(cdp, sessionId, '06-not-installed-after-reload.png');
    console.log('[OK] Phase 3: Magpie disabled & uninstalled cleanly via UI, non-Magpie settings & not_installed state persisted across reload');

    const browserPort3430Hits = collectPort3430Requests(cdp, startEventLen);
    if (browserPort3430Hits.length > 0) {
      failures.push(`[Security] Forbidden browser :3430 control-plane request(s) detected: ${browserPort3430Hits.join(', ')}`);
    }
    const serverPort3430Hits = serverFetchGuard.getPort3430Requests();
    if (serverPort3430Hits.length > 0) {
      failures.push(`[Security] Forbidden server :3430 control-plane request(s) detected: ${serverPort3430Hits.join(', ')}`);
    }
    const runtimeErrors = collectRuntimeErrors(cdp, startEventLen);
    if (runtimeErrors.length > 0) {
      failures.push(`[Runtime] Uncaught page/console errors detected: ${runtimeErrors.join(' | ')}`);
    }
  } finally {
    await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
  }
}

async function main() {
  if (screenshotsDir) mkdirSync(screenshotsDir, { recursive: true });
  const staticDir = join(ROOT, 'apps/web/dist');
  const serverEntry = join(ROOT, 'apps/server/dist/index.js');
  if (!existsSync(join(staticDir, 'index.html')) || !existsSync(serverEntry)) {
    console.error('[FAIL] Built apps/web/dist or apps/server/dist missing. Run `npm run build` first.');
    process.exit(1);
  }
  const browserBin = findBrowserBin();
  if (!browserBin) {
    console.error('[FAIL] No local Chrome/Edge binary found for plugin migration smoke test.');
    process.exit(1);
  }

  const tempRoot = mkdtempSync(join(tmpdir(), 'osmat-smoke-plugin-srv-'));
  const dataDir = join(tempRoot, 'data');
  const workspaceDir = join(tempRoot, 'ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });

  let mockMagpie = null;
  let server = null;
  const profile = prepareSafeProfileDir(browserBin, 'osmat-smoke-plugin-chrome-');
  let child = null;
  let cdp = null;
  const failures = [];

  try {
    mockMagpie = await startMockMagpieServer();
    await assertGuardedServerFetch(mockMagpie.url);
    console.log('[OK] Pre-check: Server fetchImpl guard records and blocks synthetic :3430 / non-test targets without dialing.');
    const serverFetchGuard = createGuardedServerFetch(mockMagpie.url);
    const { createOsmatServer } = await import(pathToFileURL(serverEntry).href);
    server = createOsmatServer({
      port: 0,
      staticDir,
      dataDir,
      workspaceDir,
      autoStartRunner: false,
      skipAdbProbe: true,
      fetchImpl: serverFetchGuard.fetchImpl,
    });

    const { url } = await server.start(0, '127.0.0.1');
    const launched = await launchChromeCdp(browserBin, profile.dir);
    child = launched.child;
    cdp = launched.cdp;
    await runLifecycleSmoke(cdp, url, mockMagpie, serverFetchGuard, failures);
  } finally {
    if (cdp) cdp.close();
    await stopChildProcess(child);
    if (server) await server.shutdown().catch(() => {});
    if (mockMagpie) await mockMagpie.close().catch(() => {});
    if (profile.temporary) rmSync(profile.dir, { recursive: true, force: true });
    rmSync(tempRoot, { recursive: true, force: true });
  }

  if (failures.length > 0) {
    console.error(`[FAIL] Plugin migration smoke detected ${failures.length} issue(s):`);
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }
  console.log('[OK] Real-browser CDP plugin migration smoke passed all lifecycle continuity checks.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('[FAIL] smoke-plugin-migration crashed:', err);
    process.exit(1);
  });
}
