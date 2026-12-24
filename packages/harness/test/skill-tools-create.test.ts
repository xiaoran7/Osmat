import { describe, expect, it } from 'vitest';
import { SkillsRegistry } from '../src/index.js';
import { dispatchSkillTool } from '../src/skill-tools.js';

describe('@osmat/harness skill_manage create forwarding', () => {
  it('persists autoLoad, enabled, and requiresTools on action="create"', () => {
    const registry = new SkillsRegistry();
    const out = dispatchSkillTool({
      call: {
        id: 'tc-skill-create-1',
        name: 'skill_manage',
        input: {
          action: 'create',
          id: 'nightly-audit',
          name: 'Nightly Audit',
          category: 'devops',
          summary: 'Run nightly repository audit.',
          content: '# Nightly Audit\n1. Check build.\n2. Report anomalies.',
          autoLoad: true,
          enabled: false,
          requiresTools: ['read_file', 'exec_shell'],
        },
      },
      skillsRegistry: registry,
    });

    expect(out).not.toBeNull();
    expect(out?.toolStatus).toBe('completed');
    expect(out?.isError).toBe(false);

    const created = registry.view('nightly-audit');
    expect(created).toBeDefined();
    expect(created?.autoLoad).toBe(true);
    expect(created?.enabled).toBe(false);
    expect(created?.requiresTools).toEqual(['read_file', 'exec_shell']);
  });

  it('ignores invalid non-boolean flags and filters non-string requiresTools', () => {
    const registry = new SkillsRegistry();
    const out = dispatchSkillTool({
      call: {
        id: 'tc-skill-create-2',
        name: 'skill_manage',
        input: {
          action: 'create',
          id: 'safe-defaults',
          name: 'Safe Defaults',
          summary: 'Verify defaults.',
          content: '# Safe Defaults\nFollow standard checks.',
          autoLoad: 'yes',
          enabled: 0,
          requiresTools: ['grep_search', '', 42, null],
        },
      },
      skillsRegistry: registry,
    });

    expect(out?.toolStatus).toBe('completed');
    const created = registry.view('safe-defaults');
    expect(created?.autoLoad).toBe(false);
    expect(created?.enabled).toBe(true);
    expect(created?.requiresTools).toEqual(['grep_search']);
  });
});
