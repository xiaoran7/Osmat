import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SkillDocument } from '@osmat/protocol';
import { I18nProvider } from '../src/i18n/messages';
import { PromptSkillsMemoryPage } from '../src/components/PromptSkillsMemoryPage';
import { fetchProductSkills } from '../src/state/productSkillsApi';
import type { OsmatProductStore } from '../src/types/product';

const makeSkill = (overrides: Partial<SkillDocument>): SkillDocument => ({
  id: 'skill-1',
  name: 'Skill One',
  category: 'custom',
  summary: 'Summary text',
  enabled: true,
  autoLoad: false,
  builtin: false,
  source: 'global',
  requiresTools: [],
  content: '# Body',
  scanStatus: 'clean',
  scanFindings: [],
  updatedAt: '2026-12-23T00:00:00.000Z',
  ...overrides,
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('workspace skills API and PromptSkillsMemoryPage controls', () => {
  it('fetchProductSkills returns null when not in server-hub mode', async () => {
    const res = await fetchProductSkills('/tmp/project-a');
    expect(res).toBeNull();
  });

  it('renders scope pills for project/global/built-in skills and disables switches for project skills', () => {
    const skills: SkillDocument[] = [
      makeSkill({ id: 'proj-skill', name: 'Repo Rules', source: 'project', builtin: false }),
      makeSkill({ id: 'global-skill', name: 'Global Flow', source: 'global', builtin: false }),
      makeSkill({ id: 'builtin-skill', name: 'Core Skill', source: 'builtin', builtin: true }),
    ];

    const fakeStore = {
      connectionMode: 'server-hub',
      gatewayBaseUrl: '',
      hostCapabilities: { platform: 'linux', workspaceRoot: '/tmp/ws' },
      models: [],
      selectedModelId: 'default',
      skills,
      compiledPrompt: {
        compiledAt: '2026-12-23T00:00:00.000Z',
        layers: [],
        activeToolNames: ['read_file'],
        deferredToolNames: [],
        registeredTools: [{ name: 'read_file', description: 'Read file' }],
      },
      activeSession: null,
      refreshCompiledPrompt: vi.fn(async () => {}),
      refreshBootstrap: vi.fn(async () => {}),
      toggleSkill: vi.fn(async () => {}),
      createSkill: vi.fn(async () => ({ ok: true })),
      patchSkill: vi.fn(async () => ({ ok: true })),
      deleteSkill: vi.fn(async () => ({ ok: true })),
      pushToast: vi.fn(),
    } as unknown as OsmatProductStore;

    const html = renderToStaticMarkup(
      createElement(I18nProvider, null, createElement(PromptSkillsMemoryPage, { store: fakeStore })),
    );

    expect(html).toContain('Repo Rules');
    expect(html).toContain('Global Flow');
    expect(html).toContain('Core Skill');
    // Scope pills present
    expect(html).toContain('项目');
    expect(html).toContain('全局');
    expect(html).toContain('内置');
    // Project skill switch is disabled
    expect(html).toMatch(/aria-label="启用 Repo Rules"[^>]*disabled/);
    // Global skill switch is not disabled
    expect(html).not.toMatch(/aria-label="启用 Global Flow"[^>]*disabled/);
    // Zero raw checkbox switches
    expect(html).not.toContain('type="checkbox" role="switch"');
  });
});
