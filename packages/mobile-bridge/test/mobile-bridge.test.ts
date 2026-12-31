import { describe, expect, it } from 'vitest';
import {
  SHIZUKU_BINARY_ALLOWLIST,
  getDefaultMobileCapabilities,
  getPresetMobileSkills,
  induceSkillFromTrace,
  type RawTraceEvent,
  replaySkillWithBoundedRepair,
  runEndToEndSkillClosedLoop,
  sha256Hex,
  signHardwareApproval,
  simulateMobileScenario,
  verifySignedMigrationHandoff,
} from '../src/index.js';

describe('@osmat/mobile-bridge — Privilege Ladder, Presets & Scenario Contracts', () => {
  it('enforces hardware-locked defaults, armed transitions, and immutable normalized preset skills', () => {
    const locked = getDefaultMobileCapabilities();
    expect(locked.map((c) => c.stage)).toEqual([
      'tier0_intent_media',
      'tier1_assist_foreground',
      'tier2_shizuku_vscreen',
      'tier3_seccomp_python',
      'tier4_termux_companion',
    ]);
    expect(locked[2]?.status).toBe('hardware_locked');
    expect(locked[2]?.requiresStrongBox).toBe(true);
    expect(locked[4]?.status).toBe('setup_required');
    expect(locked[4]?.requiresStrongBox).toBe(true);
    expect(SHIZUKU_BINARY_ALLOWLIST).toHaveLength(7);

    const armed = getDefaultMobileCapabilities(true, true);
    expect(armed[2]?.status).toBe('armed');
    expect(armed[4]?.status).toBe('armed');

    const skills = getPresetMobileSkills();
    expect(skills.map((s) => s.scenarioId)).toEqual([
      'music_switch',
      'course_watch',
      'smart_shopping',
      'termux_devops',
    ]);
    for (const skill of skills) {
      expect(skill.anchors.length).toBeGreaterThan(0);
      for (const anchor of skill.anchors) {
        expect(anchor.xNorm).toBeGreaterThanOrEqual(0);
        expect(anchor.xNorm).toBeLessThanOrEqual(1);
        expect(anchor.yNorm).toBeGreaterThanOrEqual(0);
        expect(anchor.yNorm).toBeLessThanOrEqual(1);
      }
      skill.steps.forEach((step, idx) => expect(step.index).toBe(idx));
    }
    skills[0]!.parameters.push('mutated');
    expect(getPresetMobileSkills()[0]!.parameters).not.toContain('mutated');
  });

  it('enforces StrongBox arming, cashier hard handoff, resolution scaling, and Termux caps across scenarios', () => {
    const quickSkip = simulateMobileScenario('music_switch');
    expect(quickSkip.pendingApproval).toBeUndefined();
    expect(quickSkip.executedSteps[0]?.op).toBe('media_transport');
    expect(quickSkip.executedSteps[0]?.params?.screenshotsCaptured).toBe(0);

    const tap720 = simulateMobileScenario('music_switch', {
      customQuery: '晴天',
      targetScreen: { width: 720, height: 1280 },
    }).executedSteps.find((s) => s.op === 'tap_norm_anchor');
    const tap1080 = simulateMobileScenario('music_switch', {
      customQuery: '晴天',
      targetScreen: { width: 1080, height: 2400 },
    }).executedSteps.find((s) => s.op === 'tap_norm_anchor');
    expect(tap720?.resolvedPixel).toEqual({ x: 360, y: 96 });
    expect(tap1080?.resolvedPixel).toEqual({ x: 540, y: 180 });

    const lockedCourse = simulateMobileScenario('course_watch', { shizukuArmed: false });
    expect(lockedCourse.executedSteps[0]?.outcome).toBe('blocked_for_approval');
    expect(lockedCourse.pendingApproval?.action).toBe('vscreen.arm');

    const armedCourse = simulateMobileScenario('course_watch', { shizukuArmed: true });
    expect(armedCourse.pendingApproval).toBeUndefined();
    expect(armedCourse.frame.displayId).toBe(2);
    expect(armedCourse.executedSteps.every((s) => s.outcome === 'ok')).toBe(true);

    const quizPaused = simulateMobileScenario('course_watch', {
      shizukuArmed: true,
      customQuery: '遇到随堂测验与人脸核验',
    });
    expect(quizPaused.frame.audioState?.playing).toBe(false);
    expect(quizPaused.pendingApproval?.action).toBe('course.human_verification_handoff');

    const unsignedShop = simulateMobileScenario('smart_shopping', { customQuery: '桂花乌龙茶礼盒' });
    expect(unsignedShop.executedSteps.at(-1)?.op).toBe('checkout_handoff_fence');
    expect(unsignedShop.executedSteps.at(-1)?.outcome).toBe('blocked_for_approval');
    expect(unsignedShop.frame.displayId).toBe(0);
    expect(unsignedShop.pendingApproval?.action).toBe('commerce.checkout_handoff');

    const signedShop = simulateMobileScenario('smart_shopping', {
      customQuery: '桂花乌龙茶礼盒',
      strongBoxSigned: true,
    });
    expect(signedShop.pendingApproval?.status).toBe('approved');
    expect(signedShop.executedSteps.at(-1)?.outcome).toBe('blocked_for_approval');

    const blockedTermux = simulateMobileScenario('termux_devops');
    expect(blockedTermux.pendingApproval?.action).toBe('termux.exec');

    const approvedTermux = simulateMobileScenario('termux_devops', {
      strongBoxSigned: true,
      customQuery: 'git rev-parse --short HEAD',
    });
    const execStep = approvedTermux.executedSteps.find((s) => s.op === 'termux_exec');
    expect(execStep?.outcome).toBe('ok');
    expect(execStep?.params?.timeoutSec).toBe(45);
    expect(execStep?.params?.maxOutputBytes).toBe(32_768);
  });
});

describe('@osmat/mobile-bridge — Clean-Room Trace Compiler & Hardware Signatures', () => {
  it('normalizes coordinates, sanitizes invalid dimensions, collapses soft-keyboard runs, and injects entry/payment guards', () => {
    const compiled = induceSkillFromTrace({
      scenarioId: 'smart_shopping',
      name: '录制比价加购流',
      targetPackage: 'com.taobao.taobao',
      recordedWidth: 1440,
      recordedHeight: 3200,
      rawEvents: [
        { kind: 'tap', x: 720, y: 240, timestampMs: 100, uiLabel: '搜索栏' },
        { kind: 'tap', x: 220, y: 2240, timestampMs: 400 },
        { kind: 'tap', x: 640, y: 2400, timestampMs: 560 },
        { kind: 'tap', x: 980, y: 2560, timestampMs: 710 },
        { kind: 'swipe', x: 720, y: 1600, timestampMs: 1_500, uiLabel: '商品列表滑动' },
        { kind: 'tap', x: 1080, y: 2960, timestampMs: 2_300, uiLabel: '加入购物车' },
        { kind: 'tap', x: 720, y: 2944, timestampMs: 3_100, uiLabel: '立即支付' },
      ],
    });

    expect(compiled.steps[0]?.op).toBe('assert_app_state');
    expect(compiled.steps[0]?.target).toBe('com.taobao.taobao');
    const typeSteps = compiled.steps.filter((s) => s.op === 'type_parameter');
    expect(typeSteps).toHaveLength(1);
    expect(typeSteps[0]?.params?.collapsedKeystrokes).toBe(3);
    expect(typeSteps[0]?.params?.replay_allowed).toBe(false);
    expect(compiled.parameters).toEqual(['query']);

    expect(compiled.anchors).toHaveLength(4);
    expect(compiled.anchors[0]?.xNorm).toBe(0.5);
    expect(compiled.anchors[0]?.yNorm).toBe(0.075);
    expect(compiled.steps.some((s) => s.op === 'tap_norm_anchor' && s.target === '立即支付')).toBe(false);
    expect(compiled.steps.at(-1)?.op).toBe('checkout_handoff_fence');
    expect(compiled.steps.at(-1)?.risk).toBe('critical');

    // Invalid dimensions (0 / NaN) fall back to 1080x2400 and bottom-right coords clamp strictly inside target bounds
    const invalidDimSkill = induceSkillFromTrace({
      scenarioId: 'music_switch',
      name: 'Edge Coords',
      targetPackage: 'com.music.app',
      recordedWidth: 0,
      recordedHeight: Number.NaN,
      rawEvents: [{ kind: 'tap', x: 1080, y: 2400, timestampMs: 100, uiLabel: '播放' }],
    });
    expect(invalidDimSkill.steps[0]?.params?.sourceResolution).toBe('1080x2400');

    const edgeSkill = induceSkillFromTrace({
      scenarioId: 'music_switch',
      name: 'Bottom Right Clamp',
      targetPackage: 'com.music.app',
      recordedWidth: 1080,
      recordedHeight: 2400,
      rawEvents: [{ kind: 'tap', x: 1080, y: 2400, timestampMs: 100, uiLabel: '播放' }],
    });
    const clampedReplay = replaySkillWithBoundedRepair({ skill: edgeSkill, targetWidth: 720, targetHeight: 1280 });
    for (const s of clampedReplay.steps) {
      if (typeof s.scaledX === 'number') expect(s.scaledX).toBeLessThan(720);
      if (typeof s.scaledY === 'number') expect(s.scaledY).toBeLessThan(1280);
    }
  });

  it('halts trace compilation at the first payment event so checkout_handoff_fence is terminal', () => {
    const compiled = induceSkillFromTrace({
      scenarioId: 'smart_shopping',
      name: '下单截断校验',
      targetPackage: 'com.taobao.taobao',
      recordedWidth: 1080,
      recordedHeight: 2400,
      rawEvents: [
        { kind: 'tap', x: 540, y: 192, timestampMs: 100, uiLabel: '搜索栏' },
        { kind: 'tap', x: 540, y: 2208, timestampMs: 500, uiLabel: '立即支付' },
        { kind: 'tap', x: 540, y: 1800, timestampMs: 900, uiLabel: '确认' },
        { kind: 'tap', x: 300, y: 1800, timestampMs: 1_200, uiLabel: 'ime_1' },
        { kind: 'tap', x: 600, y: 1800, timestampMs: 1_400, uiLabel: 'ime_2' },
      ],
    });

    expect(compiled.steps.map((s) => s.op)).toEqual([
      'assert_app_state',
      'tap_norm_anchor',
      'checkout_handoff_fence',
    ]);
    expect(compiled.anchors.map((a) => a.label)).toEqual(['搜索栏', '立即支付']);
    expect(compiled.anchors[1]?.role).toBe('checkout_fence');
    expect(compiled.parameters).toEqual([]);

    const replay = replaySkillWithBoundedRepair({
      skill: compiled,
      targetWidth: 720,
      targetHeight: 1280,
    });
    expect(replay.ok).toBe(true);
    expect(replay.cashierHandoffTriggered).toBe(true);
    expect(replay.steps.map((s) => s.op)).toEqual([
      'assert_app_state',
      'tap_norm_anchor',
      'checkout_handoff_fence',
    ]);
    expect(replay.steps.some((s) => s.target === '确认')).toBe(false);

    // Skill name matching payment keywords still appends checkout_handoff_fence when no event matches
    const nameOnlyPayment = induceSkillFromTrace({
      scenarioId: 'smart_shopping',
      name: '收银台结账流程',
      targetPackage: 'com.taobao.taobao',
      recordedWidth: 1080,
      recordedHeight: 2400,
      rawEvents: [{ kind: 'tap', x: 540, y: 192, timestampMs: 100, uiLabel: '搜索栏' }],
    });
    expect(nameOnlyPayment.steps.at(-1)?.op).toBe('checkout_handoff_fence');
    expect(nameOnlyPayment.steps.at(-1)?.params?.triggerLabel).toBe('收银台结账流程');
  });

  it('preserves labeled lower-screen buttons in 0.60-0.90 as normal anchors instead of type_parameter', () => {
    const compiled = induceSkillFromTrace({
      scenarioId: 'smart_shopping',
      name: '低位按钮保真校验',
      targetPackage: 'com.taobao.taobao',
      recordedWidth: 1080,
      recordedHeight: 2400,
      rawEvents: [
        { kind: 'tap', x: 540, y: 1632, timestampMs: 1_000, uiLabel: '选择颜色规格' },
        { kind: 'tap', x: 756, y: 2016, timestampMs: 1_800, uiLabel: '加入购物车' },
      ],
    });

    expect(compiled.parameters).toEqual([]);
    expect(compiled.steps.some((s) => s.op === 'type_parameter')).toBe(false);
    expect(compiled.anchors.map((a) => a.label)).toEqual(['选择颜色规格', '加入购物车']);
    expect(compiled.steps.filter((s) => s.op === 'tap_norm_anchor').map((s) => s.target)).toEqual([
      '选择颜色规格',
      '加入购物车',
    ]);
  });

  it('collapses single, slow, bottom-row, non-monotonic, and submit-terminated IME taps without leaking raw anchors', () => {
    const slowAndBottomRow = induceSkillFromTrace({
      scenarioId: 'smart_shopping',
      name: '慢速与底行键盘折叠',
      targetPackage: 'com.taobao.taobao',
      recordedWidth: 1080,
      recordedHeight: 2400,
      rawEvents: [
        { kind: 'tap', x: 540, y: 192, timestampMs: 100, uiLabel: '搜索栏' },
        { kind: 'tap', x: 240, y: 1800, timestampMs: 500, uiLabel: 'ime_a' },
        { kind: 'tap', x: 480, y: 1872, timestampMs: 3_500, uiLabel: 'ime_b' },
        { kind: 'tap', x: 960, y: 2232, timestampMs: 7_200, uiLabel: 'ime_done' },
        // Unlabeled tap after ime_done should not be swallowed as IME because submit clears input focus
        { kind: 'tap', x: 540, y: 1680, timestampMs: 8_000 },
      ],
    });

    const slowTypeSteps = slowAndBottomRow.steps.filter((s) => s.op === 'type_parameter');
    expect(slowTypeSteps).toHaveLength(1);
    expect(slowTypeSteps[0]?.params?.collapsedKeystrokes).toBe(3);
    expect(slowTypeSteps[0]?.params?.replay_allowed).toBe(false);
    expect(slowAndBottomRow.steps.filter((s) => s.op === 'tap_norm_anchor').map((s) => s.target)).toEqual([
      '搜索栏',
      'tap_5',
    ]);

    const singleAndFlagged = induceSkillFromTrace({
      scenarioId: 'smart_shopping',
      name: '单键与显式标记折叠',
      targetPackage: 'com.taobao.taobao',
      recordedWidth: 1080,
      recordedHeight: 2400,
      rawEvents: [
        { kind: 'tap', x: 540, y: 192, timestampMs: 100, uiLabel: '输入框' },
        { kind: 'tap', x: 540, y: 2280, timestampMs: 400 },
        { kind: 'tap', x: 540, y: 1200, timestampMs: 900, uiLabel: '筛选' },
        { kind: 'tap', x: 300, y: 1920, timestampMs: 1_200, uiLabel: 'Q', isSoftKeyboard: true },
      ],
    });

    const singleTypeSteps = singleAndFlagged.steps.filter((s) => s.op === 'type_parameter');
    expect(singleTypeSteps).toHaveLength(2);
    expect(singleTypeSteps[0]?.params?.collapsedKeystrokes).toBe(1);
    expect(singleTypeSteps[0]?.params?.replay_allowed).toBe(false);
    expect(singleTypeSteps[1]?.params?.collapsedKeystrokes).toBe(1);
    expect(singleTypeSteps[1]?.params?.replay_allowed).toBe(false);
    expect(singleAndFlagged.parameters).toEqual(['query', 'input_2']);

    const nonMonotonic = induceSkillFromTrace({
      scenarioId: 'smart_shopping',
      name: '非单调时间戳键盘折叠',
      targetPackage: 'com.taobao.taobao',
      recordedWidth: 1080,
      recordedHeight: 2400,
      rawEvents: [
        { kind: 'tap', x: 540, y: 192, timestampMs: 100, uiLabel: '搜索栏' },
        { kind: 'tap', x: 300, y: 1728, timestampMs: 600 },
        { kind: 'tap', x: 600, y: 1800, timestampMs: 400 },
      ],
    });

    expect(nonMonotonic.steps.filter((s) => s.op === 'tap_norm_anchor').map((s) => s.target)).toEqual([
      '搜索栏',
    ]);
    const nonMonotonicTypeSteps = nonMonotonic.steps.filter((s) => s.op === 'type_parameter');
    expect(nonMonotonicTypeSteps).toHaveLength(2);
    expect(nonMonotonicTypeSteps.every((s) => s.params?.replay_allowed === false)).toBe(true);

    for (const submitLabel of ['完成', '回车', '搜索', '发送', '前往']) {
      const chineseSubmit = induceSkillFromTrace({
        scenarioId: 'smart_shopping',
        name: `中文软键盘提交键复位-${submitLabel}`,
        targetPackage: 'com.taobao.taobao',
        recordedWidth: 1080,
        recordedHeight: 2400,
        rawEvents: [
          { kind: 'tap', x: 540, y: 192, timestampMs: 100, uiLabel: '搜索栏' },
          { kind: 'tap', x: 320, y: 1800, timestampMs: 400 },
          { kind: 'tap', x: 960, y: 2232, timestampMs: 700, uiLabel: submitLabel, isSoftKeyboard: true },
          // Subsequent unlabeled lower-screen tap must become tap_norm_anchor once submit resets focus
          { kind: 'tap', x: 540, y: 1680, timestampMs: 1_100 },
        ],
      });

      const chineseTypeSteps = chineseSubmit.steps.filter((s) => s.op === 'type_parameter');
      expect(chineseTypeSteps).toHaveLength(1);
      expect(chineseTypeSteps[0]?.params?.collapsedKeystrokes).toBe(2);
      expect(chineseTypeSteps[0]?.params?.replay_allowed).toBe(false);
      expect(chineseSubmit.steps.filter((s) => s.op === 'tap_norm_anchor').map((s) => s.target)).toEqual([
        '搜索栏',
        'tap_4',
      ]);
    }
  });

  it('produces NIST-valid SHA-256 digests and deterministic DER ECDSA P-256 approval receipts', () => {
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );

    const pending = simulateMobileScenario('course_watch', { shizukuArmed: false }).pendingApproval!;
    const approvedA = signHardwareApproval(pending, true);
    const approvedB = signHardwareApproval(pending, true);
    const declined = signHardwareApproval(approvedA, false);

    expect(pending.status).toBe('pending');
    expect(approvedA.status).toBe('approved');
    expect(approvedA.signatureHex).toBe(approvedB.signatureHex);
    expect(approvedA.signatureHex).toMatch(/^30440220[0-9a-f]{64}0220[0-9a-f]{64}$/);
    expect(declined.status).toBe('declined');
    expect(declined.signatureHex).toBeUndefined();
  });
});

describe('@osmat/mobile-bridge — Cross-Resolution Bounded Replay & Signed Migration Handoff', () => {
  it('replays 1080x2400 trace onto 720x1280 VirtualDisplay with 1 bounded repair and drift-immune cashier handoff', () => {
    const result = runEndToEndSkillClosedLoop({
      scenarioId: 'smart_shopping',
      recordedWidth: 1080,
      recordedHeight: 2400,
      targetWidth: 720,
      targetHeight: 1280,
      simulateDriftCount: 1,
    });

    expect(result.ok).toBe(true);
    const { replay } = result;
    expect(replay.ok).toBe(true);
    expect(replay.sourceResolution).toBe('1080x2400');
    expect(replay.targetResolution).toBe('720x1280');
    expect(replay.repairBudgetMax).toBe(1);
    expect(replay.repairsUsed).toBe(1);
    expect(replay.cashierHandoffTriggered).toBe(true);
    expect(replay.failClosedAborted).toBe(false);
    expect(replay.abortReason).toBeUndefined();

    const searchTap = replay.steps.find((s) => s.target === '搜索栏');
    expect(searchTap?.status).toBe('executed_fast_path');
    expect(searchTap?.scaledX).toBe(360);
    expect(searchTap?.scaledY).toBe(102);

    const repairedCartTap = replay.steps.find((s) => s.target === '加入购物车');
    expect(repairedCartTap?.status).toBe('repaired_single_shot');
    expect(repairedCartTap?.repairAttempted).toBe(true);
    expect(repairedCartTap?.repairedAnchor).toEqual({
      xNorm: 0.72,
      yNorm: 0.91,
      dumpIdLabel: 'dump_id:cart_cta_reflow_v2',
    });
    expect(repairedCartTap?.scaledX).toBe(518);
    expect(repairedCartTap?.scaledY).toBe(1165);

    const cashierFence = replay.steps.find((s) => s.op === 'checkout_handoff_fence');
    expect(cashierFence?.status).toBe('handed_off_cashier');
    expect(cashierFence?.repairAttempted).toBe(false);
    expect(cashierFence?.scaledX).toBeUndefined();
    expect(cashierFence?.scaledY).toBeUndefined();

    const fenceDriftIgnored = replaySkillWithBoundedRepair({
      skill: result.inducedSkill,
      targetWidth: 720,
      targetHeight: 1280,
      drifts: [
        { stepIndex: cashierFence!.stepIndex, driftedXNorm: 0.5, driftedYNorm: 0.95, dumpIdLabel: 'dump_id:pay_btn' },
      ],
    });
    expect(fenceDriftIgnored.ok).toBe(true);
    expect(fenceDriftIgnored.repairsUsed).toBe(0);
    expect(fenceDriftIgnored.cashierHandoffTriggered).toBe(true);
  });

  it('aborts fail-closed on 2 UI drifts (REPAIR_BUDGET_EXCEEDED) and foreground/re-anchor package mismatch', () => {
    const budgetExceeded = runEndToEndSkillClosedLoop({
      recordedWidth: 1080,
      recordedHeight: 2400,
      targetWidth: 720,
      targetHeight: 1280,
      simulateDriftCount: 2,
    });
    expect(budgetExceeded.ok).toBe(false);
    expect(budgetExceeded.replay.failClosedAborted).toBe(true);
    expect(budgetExceeded.replay.abortReason).toBe('REPAIR_BUDGET_EXCEEDED');
    expect(budgetExceeded.replay.repairsUsed).toBe(1);
    expect(budgetExceeded.replay.cashierHandoffTriggered).toBe(false);
    expect(budgetExceeded.replay.steps.at(-1)?.status).toBe('aborted_fail_closed');
    expect(budgetExceeded.replay.steps.at(-1)?.repairAttempted).toBe(false);

    const entryMismatch = runEndToEndSkillClosedLoop({ simulatePackageMismatch: true });
    expect(entryMismatch.ok).toBe(false);
    expect(entryMismatch.replay.abortReason).toBe('PACKAGE_MISMATCH_FAIL_CLOSED');
    expect(entryMismatch.replay.steps).toHaveLength(1);
    expect(entryMismatch.replay.steps[0]?.op).toBe('assert_app_state');

    const driftMismatch = replaySkillWithBoundedRepair({
      skill: budgetExceeded.inducedSkill,
      targetWidth: 720,
      targetHeight: 1280,
      actualForegroundPackage: budgetExceeded.inducedSkill.targetPackage,
      drifts: [
        { stepIndex: 1, driftedXNorm: 0.4, driftedYNorm: 0.1, dumpIdLabel: 'dump_id:spoofed_surface', packageMismatch: true },
      ],
    });
    expect(driftMismatch.ok).toBe(false);
    expect(driftMismatch.abortReason).toBe('PACKAGE_MISMATCH_FAIL_CLOSED');
    expect(driftMismatch.repairsUsed).toBe(0);
  });

  it('enforces pre-loop foreground package guard before step 0 for preset and empty-step skills', () => {
    const presets = getPresetMobileSkills();
    const guardedIds = ['music_switch', 'smart_shopping', 'course_watch'] as const;

    for (const scenarioId of guardedIds) {
      const skill = presets.find((item) => item.scenarioId === scenarioId)!;
      const mismatched = replaySkillWithBoundedRepair({
        skill,
        targetWidth: 720,
        targetHeight: 1280,
        actualForegroundPackage: 'com.eg.android.AlipayGphone',
      });
      expect(mismatched.ok).toBe(false);
      expect(mismatched.failClosedAborted).toBe(true);
      expect(mismatched.abortReason).toBe('PACKAGE_MISMATCH_FAIL_CLOSED');
      expect(mismatched.repairsUsed).toBe(0);
      expect(mismatched.cashierHandoffTriggered).toBe(false);
      expect(mismatched.steps).toHaveLength(1);
      expect(mismatched.steps[0]).toMatchObject({
        stepIndex: 0,
        op: 'assert_app_state',
        target: skill.targetPackage,
        status: 'aborted_fail_closed',
        repairAttempted: false,
      });

      const matched = replaySkillWithBoundedRepair({
        skill,
        targetWidth: 720,
        targetHeight: 1280,
        actualForegroundPackage: skill.targetPackage,
      });
      expect(matched.ok).toBe(true);
      expect(matched.failClosedAborted).toBe(false);
      expect(matched.abortReason).toBeUndefined();
      expect(matched.steps).toHaveLength(skill.steps.length);

      const withoutTelemetry = replaySkillWithBoundedRepair({
        skill,
        targetWidth: 720,
        targetHeight: 1280,
      });
      expect(withoutTelemetry.ok).toBe(true);
      expect(withoutTelemetry.failClosedAborted).toBe(false);
      expect(withoutTelemetry.steps).toHaveLength(skill.steps.length);
    }

    const emptyStepsSkill = { ...presets[0]!, steps: [] };
    const emptyMismatch = replaySkillWithBoundedRepair({
      skill: emptyStepsSkill,
      targetWidth: 720,
      targetHeight: 1280,
      actualForegroundPackage: 'com.eg.android.AlipayGphone',
    });
    expect(emptyMismatch.ok).toBe(false);
    expect(emptyMismatch.failClosedAborted).toBe(true);
    expect(emptyMismatch.abortReason).toBe('PACKAGE_MISMATCH_FAIL_CLOSED');
    expect(emptyMismatch.repairsUsed).toBe(0);
    expect(emptyMismatch.cashierHandoffTriggered).toBe(false);
    expect(emptyMismatch.steps).toHaveLength(1);
    expect(emptyMismatch.steps[0]).toMatchObject({
      stepIndex: 0,
      op: 'assert_app_state',
      target: emptyStepsSkill.targetPackage,
      status: 'aborted_fail_closed',
      repairAttempted: false,
    });
  });

  it('verifies signed offline migration handoff, commits alarms atomically, forces immutable local_only=true, and fails closed on tamper/commit error', () => {
    let commitOrder = 0;
    const verified = verifySignedMigrationHandoff({
      scheduledAlarmsCount: 3,
      rawNotifications: [
        { id: 'n1', packageName: 'com.tencent.mm', summary: '群待办摘要', local_only: false },
        { id: 'n2', packageName: 'com.eg.android.AlipayGphone', summary: '账单提醒' },
      ],
      commitAtomicBeforeSchedule: () => { commitOrder += 1; return true; },
    });
    expect(commitOrder).toBe(1);
    expect(verified.ok).toBe(true);
    expect(verified.signatureVerified).toBe(true);
    expect(verified.sourcePackage).toBe('dev.tanner.hermesmobile');
    expect(verified.targetPackage).toBe('dev.tanner.osmat');
    expect(verified.alarmsPersistedBeforeSchedule).toBe(true);
    expect(verified.scheduledAlarmCount).toBe(3);
    expect(verified.importedNotificationsCount).toBe(2);
    expect(verified.allNotificationsLocalOnlyImmutable).toBe(true);
    expect(verified.duplicatePushSuppressedDuringTransition).toBe(true);
    expect(verified.handoffCompleted).toBe(true);

    let commitCalledOnTamper = false;
    const tampered = verifySignedMigrationHandoff({
      tamperSignature: true,
      scheduledAlarmsCount: 4,
      commitAtomicBeforeSchedule: () => { commitCalledOnTamper = true; return true; },
    });
    expect(commitCalledOnTamper).toBe(false);
    expect(tampered.ok).toBe(false);
    expect(tampered.signatureVerified).toBe(false);
    expect(tampered.scheduledAlarmCount).toBe(0);
    expect(tampered.handoffCompleted).toBe(false);

    const persistenceFailed = verifySignedMigrationHandoff({
      scheduledAlarmsCount: 2,
      commitAtomicBeforeSchedule: () => false,
    });
    expect(persistenceFailed.ok).toBe(false);
    expect(persistenceFailed.signatureVerified).toBe(true);
    expect(persistenceFailed.alarmsPersistedBeforeSchedule).toBe(false);
    expect(persistenceFailed.scheduledAlarmCount).toBe(0);
    expect(persistenceFailed.handoffCompleted).toBe(false);
  });

  it('distinguishes replay gestures but deduplicates equivalent normalized recordings', () => {
    const id = (event: RawTraceEvent, scale = 1) => induceSkillFromTrace({
      scenarioId: 'music_switch',
      name: 'Browse',
      targetPackage: 'com.example.music',
      recordedWidth: 720 * scale,
      recordedHeight: 1280 * scale,
      rawEvents: [event],
    }).skillId;
    const swipe: RawTraceEvent = {
      kind: 'swipe', x: 360, y: 640, endX: 360, endY: 128, durationMs: 220, timestampMs: 100,
    };
    expect(id(swipe)).not.toBe(id({ ...swipe, endY: 1152 }));
    expect(id(swipe)).not.toBe(id({ ...swipe, durationMs: 500 }));
    expect(id(swipe)).toBe(id({ ...swipe, x: 720, y: 1280, endX: 720, endY: 256, timestampMs: 900 }, 2));
    const tap: RawTraceEvent = { kind: 'tap', x: 120, y: 640, timestampMs: 100 };
    expect(id(tap)).not.toBe(id({ ...tap, x: 600 }));
  });

  it('compiles four-point swipe vectors, preserves legacy single-point swipes, and scales/repairs swipes across resolutions', () => {
    const compiled = induceSkillFromTrace({
      scenarioId: 'smart_shopping',
      name: '四点滑动向量编译',
      targetPackage: 'com.taobao.taobao',
      recordedWidth: 1080,
      recordedHeight: 2400,
      rawEvents: [
        { kind: 'swipe', x: 540, y: 1800, endX: 540, endY: 600, durationMs: 320.4, timestampMs: 1_000, uiLabel: '上滑浏览' },
        { kind: 'swipe', x: 270, y: 1200, timestampMs: 2_000, uiLabel: '旧版单点滑动' },
        {
          kind: 'swipe',
          x: 540,
          y: 1200,
          endX: Number.NaN,
          endY: Number.POSITIVE_INFINITY,
          durationMs: -50,
          timestampMs: 3_000,
          uiLabel: '异常参数滑动',
        },
      ],
    });

    const directed = compiled.steps.find((s) => s.target === '上滑浏览');
    expect(directed?.op).toBe('swipe_norm_vector');
    expect(directed?.params).toEqual({
      xNorm: 0.5,
      yNorm: 0.75,
      endXNorm: 0.5,
      endYNorm: 0.25,
      durationMs: 320,
    });

    const legacy = compiled.steps.find((s) => s.target === '旧版单点滑动');
    expect(legacy?.op).toBe('swipe_norm_vector');
    expect(legacy?.params).toEqual({
      xNorm: 0.25,
      yNorm: 0.5,
      endXNorm: 0.25,
      endYNorm: 0.5,
    });
    expect(legacy?.params?.durationMs).toBeUndefined();

    const sanitized = compiled.steps.find((s) => s.target === '异常参数滑动');
    expect(sanitized?.op).toBe('swipe_norm_vector');
    expect(sanitized?.params).toEqual({
      xNorm: 0.5,
      yNorm: 0.5,
      endXNorm: 0.5,
      endYNorm: 0.5,
    });
    expect(sanitized?.params?.durationMs).toBeUndefined();

    const scaledReplay = replaySkillWithBoundedRepair({
      skill: compiled,
      targetWidth: 720,
      targetHeight: 1280,
    });
    expect(scaledReplay.ok).toBe(true);
    const replayedDirected = scaledReplay.steps.find((s) => s.target === '上滑浏览');
    expect(replayedDirected).toMatchObject({
      op: 'swipe_norm_vector',
      status: 'executed_fast_path',
      scaledX: 360,
      scaledY: 960,
      scaledEndX: 360,
      scaledEndY: 320,
      durationMs: 320,
    });
    const replayedLegacy = scaledReplay.steps.find((s) => s.target === '旧版单点滑动');
    expect(replayedLegacy).toMatchObject({
      op: 'swipe_norm_vector',
      status: 'executed_fast_path',
      scaledX: 180,
      scaledY: 640,
      scaledEndX: 180,
      scaledEndY: 640,
    });
    expect(replayedLegacy?.durationMs).toBeUndefined();

    // Single-shot drift repair preserves clamped vector delta (dy = -0.5; drifted yNorm 0.30 -> clamped endYNorm 0)
    const repairedReplay = replaySkillWithBoundedRepair({
      skill: compiled,
      targetWidth: 720,
      targetHeight: 1280,
      drifts: [
        { stepIndex: directed!.index, driftedXNorm: 0.6, driftedYNorm: 0.3, dumpIdLabel: 'dump_id:feed_list_v2' },
      ],
    });
    expect(repairedReplay.ok).toBe(true);
    expect(repairedReplay.repairsUsed).toBe(1);
    const repairedSwipe = repairedReplay.steps.find((s) => s.target === '上滑浏览');
    expect(repairedSwipe).toMatchObject({
      op: 'swipe_norm_vector',
      status: 'repaired_single_shot',
      repairAttempted: true,
      scaledX: 432,
      scaledY: 384,
      scaledEndX: 432,
      scaledEndY: 0,
      durationMs: 320,
    });

    // Closed-loop sample trace also compiles and replays a four-point swipe vector
    const closedLoop = runEndToEndSkillClosedLoop({
      recordedWidth: 1080,
      recordedHeight: 2400,
      targetWidth: 720,
      targetHeight: 1280,
      simulateDriftCount: 0,
    });
    const sampleSwipe = closedLoop.replay.steps.find((s) => s.target === '比价列表滑动');
    expect(sampleSwipe?.op).toBe('swipe_norm_vector');
    expect(sampleSwipe?.scaledX).toBe(360);
    expect(sampleSwipe?.scaledY).toBe(589);
    expect(sampleSwipe?.scaledEndX).toBe(360);
    expect(sampleSwipe?.scaledEndY).toBe(230);
    expect(sampleSwipe?.durationMs).toBe(320);
  });

  it('sanitizes NaN, Infinity, and non-positive dimensions in replay and closed-loop pipelines', () => {
    const skill = induceSkillFromTrace({
      scenarioId: 'music_switch',
      name: '非有限尺寸回放校验',
      targetPackage: 'com.netease.cloudmusic',
      recordedWidth: 1080,
      recordedHeight: 2400,
      rawEvents: [
        { kind: 'tap', x: 540, y: 1200, timestampMs: 100, uiLabel: '播放' },
        { kind: 'swipe', x: 540, y: 1800, endX: 540, endY: 600, durationMs: 250, timestampMs: 500, uiLabel: '歌单滑动' },
      ],
    });

    const replayNan = replaySkillWithBoundedRepair({
      skill,
      sourceWidth: Number.NaN,
      sourceHeight: Number.POSITIVE_INFINITY,
      targetWidth: Number.NaN,
      targetHeight: Number.POSITIVE_INFINITY,
    });
    expect(replayNan.ok).toBe(true);
    expect(replayNan.sourceResolution).toBe('1080x2400');
    expect(replayNan.targetResolution).toBe('720x1280');
    const tapStep = replayNan.steps.find((s) => s.target === '播放');
    expect(tapStep?.scaledX).toBe(360);
    expect(tapStep?.scaledY).toBe(640);
    const swipeStep = replayNan.steps.find((s) => s.target === '歌单滑动');
    expect(swipeStep).toMatchObject({
      scaledX: 360,
      scaledY: 960,
      scaledEndX: 360,
      scaledEndY: 320,
      durationMs: 250,
    });

    const replayNonPositive = replaySkillWithBoundedRepair({
      skill,
      sourceWidth: 0,
      sourceHeight: -100,
      targetWidth: Number.NEGATIVE_INFINITY,
      targetHeight: 0,
    });
    expect(replayNonPositive.sourceResolution).toBe('1080x2400');
    expect(replayNonPositive.targetResolution).toBe('720x1280');

    const closedLoopNonFinite = runEndToEndSkillClosedLoop({
      recordedWidth: Number.NaN,
      recordedHeight: Number.POSITIVE_INFINITY,
      targetWidth: Number.POSITIVE_INFINITY,
      targetHeight: Number.NaN,
      simulateDriftCount: 0,
    });
    expect(closedLoopNonFinite.ok).toBe(true);
    expect(closedLoopNonFinite.replay.sourceResolution).toBe('1080x2400');
    expect(closedLoopNonFinite.replay.targetResolution).toBe('720x1280');
    expect(closedLoopNonFinite.inducedSkill.steps[0]?.params?.sourceResolution).toBe('1080x2400');
    for (const s of closedLoopNonFinite.replay.steps) {
      if (typeof s.scaledX === 'number') expect(s.scaledX).toBeLessThan(720);
      if (typeof s.scaledY === 'number') expect(s.scaledY).toBeLessThan(1280);
      if (typeof s.scaledEndX === 'number') expect(s.scaledEndX).toBeLessThan(720);
      if (typeof s.scaledEndY === 'number') expect(s.scaledEndY).toBeLessThan(1280);
    }
  });
});
