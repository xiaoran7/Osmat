import { describe, expect, it } from 'vitest';
import { beginTapTrace, compileTapTrace, confirmedTap, importNavigationSkill, readTapSurface, resolveReplayTap } from '../src/lib/mobileTapTrace';

describe('authorized navigation traces', () => {
  const packageName = 'org.example.reader';
  const item = { id: 3, text: '课程', packageName, bounds: [40, 40, 100, 100], clickable: true, editable: false };
  const screen = {
    packageName, width: 720, height: 1280, displayId: 0, mode: 'main_screen',
    elements: [item, { ...item, id: 4, text: 'Private contact' }, { ...item, id: 5, text: '发送' }, { ...item, id: 6, editable: true }],
  };
  const payload = { ok: true, code: 'OK', armed: true, screen, screenshotBase64: 'not-recorded' };
  const receipt = { ok: true, action: 'tap #3', x: 70, y: 70 };
  it('only compiles successful, scrubbed native taps and finds a unique scaled target', () => {
    const surface = readTapSurface(payload)!;
    expect(surface.nodes).toHaveLength(1);
    const trace = beginTapTrace(surface, 'course_watch');
    const node = surface.nodes[0]!;
    for (const steps of [[], [{ ...receipt, x: 71 }], [{ ...receipt, ok: false }], [receipt, receipt]]) {
      expect(confirmedTap(surface, node, { ...payload, steps })).toBeNull();
    }
    trace.events.push(confirmedTap(surface, node, { ...payload, steps: [receipt] })!);
    const skill = compileTapTrace(trace);
    expect(JSON.stringify(skill)).not.toMatch(/not-recorded|Private contact|发送/);
    expect(Object.keys(skill).sort()).toEqual(['anchors', 'format', 'landscape', 'targetPackage']);
    const scaled = { ...surface, width: 1440, height: 2560, nodes: [{ ...node, id: 8, x: 140, y: 140 }] };
    expect(importNavigationSkill(JSON.stringify(skill), scaled)).toEqual(skill);
    expect(resolveReplayTap(skill, 0, scaled)?.id).toBe(8);
    expect(resolveReplayTap(skill, 0, { ...surface, packageName: 'org.example.other' })).toBeNull();
    expect(resolveReplayTap(skill, 0, { ...surface, nodes: [node, node] })).toBeNull();
    expect(resolveReplayTap(skill, 0, { ...surface, nodes: [{ ...node, x: 300 }] })).toBeNull();
    expect(resolveReplayTap(skill, 0, { ...surface, width: 1280, height: 720 })).toBeNull();
    expect(confirmedTap(surface, node, { ...payload, screen: { ...screen, width: 1280, height: 720 }, steps: [receipt] })).toBeNull();
    expect(importNavigationSkill('not JSON', surface)).toBeNull();
    expect(importNavigationSkill(' '.repeat(4097) + JSON.stringify(skill), surface)).toBeNull();
    for (const patch of [
      { targetPackage: 'org.example.other' }, { format: 'other' }, { landscape: true }, { steps: ['tap #1'] },
      { anchors: [] }, { anchors: Array(25).fill(skill.anchors[0]) }, { anchors: [null] },
      { anchors: [{ ...skill.anchors[0], xNorm: 0.9 }] }, { anchors: [...skill.anchors, { ...skill.anchors[0], yNorm: -1 }] },
      { anchors: [...skill.anchors, { ...skill.anchors[0], label: '发送' }] }, { anchors: [{ ...skill.anchors[0], value: 'private' }] },
    ]) expect(importNavigationSkill(JSON.stringify({ ...skill, ...patch }), surface)).toBeNull();
    expect(() => compileTapTrace({ ...trace, events: [{ ...trace.events[0]!, uiLabel: '发送' }] })).toThrow();
  });

  it('accepts a 4% offset in either direction and rejects one pixel beyond it', () => {
    const skill = JSON.stringify({
      format: 'osmat-navigation-v1', targetPackage: packageName, landscape: false,
      anchors: [{ label: '首页', xNorm: 0.5, yNorm: 0.5 }],
    });
    const at = (horizontal: number, vertical: number) => importNavigationSkill(skill, {
      packageName, displayId: 0, width: 1000, height: 2000,
      nodes: [{ id: 1, label: '首页', x: horizontal, y: vertical }],
    });
    expect(at(460, 920)).not.toBeNull();
    expect(at(540, 1080)).not.toBeNull();
    expect(at(459, 1000)).toBeNull();
    expect(at(541, 1000)).toBeNull();
    expect(at(500, 919)).toBeNull();
    expect(at(500, 1081)).toBeNull();
  });

  it('rejects disarmed, redacted and unverified screens', () => {
    expect(readTapSurface({ ...payload, armed: false })).toBeNull();
    expect(readTapSurface({ ...payload, cashierBlocked: true })).toBeNull();
    expect(readTapSurface({ ...payload, code: 'UNVERIFIED_MAIN_DISPLAY_SURFACE' })).toBeNull();
    expect(readTapSurface({ ...payload, screen: { ...screen, displayId: 7 } })).toBeNull();
  });
});
