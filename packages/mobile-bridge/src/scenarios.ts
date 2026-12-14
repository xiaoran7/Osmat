import type {
  FastPathBatchStep,
  HardwareApprovalRequest,
  InducedMobileSkill,
  MobileScenarioId,
  MobileScreenAnchor,
  VirtualDisplayFrame,
} from '@osmat/protocol';
import { createHardwareApprovalRequest, sha256Hex, signHardwareApproval } from './capabilities.js';

export type StepExecutionOutcome = 'ok' | 'blocked_for_approval' | 'repaired_once';

export type ExecutedMobileStep = FastPathBatchStep & {
  resolvedPixel?: { x: number; y: number };
  outcome: StepExecutionOutcome;
};

export interface SimulateMobileScenarioOptions {
  shizukuArmed?: boolean;
  termuxPaired?: boolean;
  strongBoxSigned?: boolean;
  customQuery?: string;
  targetScreen?: { width: number; height: number };
}

export interface MobileScenarioSimulationResult {
  frame: VirtualDisplayFrame;
  executedSteps: ExecutedMobileStep[];
  pendingApproval?: HardwareApprovalRequest;
  summary: string;
}

const DEFAULT_SCREEN = { width: 720, height: 1280 } as const;
const DEFAULT_DPI = 320;
const COURSE_SILENCE_SKIPPED_SEC = 168; // 02:48 leading silence
const TERMUX_TIMEOUT_SEC = 45;
const TERMUX_MAX_OUTPUT_BYTES = 32_768; // 32 KiB cap

function mkAnchor(
  role: MobileScreenAnchor['role'],
  label: string,
  xNorm: number,
  yNorm: number,
  stability: MobileScreenAnchor['stability'] = 'semi_static',
): MobileScreenAnchor {
  return { role, label, xNorm, yNorm, stability };
}

function mkStep(
  index: number,
  op: FastPathBatchStep['op'],
  target: string,
  postcondition: string,
  risk: FastPathBatchStep['risk'] = 'low',
  params?: FastPathBatchStep['params'],
): FastPathBatchStep {
  return params ? { index, op, target, params, postcondition, risk } : { index, op, target, postcondition, risk };
}

function mkFrame(
  displayId: number,
  screen: { width: number; height: number },
  armed: boolean,
  pkg: string,
  title: string,
  keywords: string[],
  anchors: readonly MobileScreenAnchor[],
  banner: string,
  audioState?: VirtualDisplayFrame['audioState'],
): VirtualDisplayFrame {
  return {
    displayId,
    width: screen.width,
    height: screen.height,
    dpi: DEFAULT_DPI,
    armed,
    foregroundPackage: pkg,
    foregroundTitle: title,
    compactUiKeywords: keywords,
    activeAnchors: anchors.map((anchor) => ({ ...anchor })),
    ...(audioState ? { audioState } : {}),
    statusBanner: banner,
  };
}

const PRESET_SKILLS: readonly InducedMobileSkill[] = [
  {
    skillId: 'skill.osmat.music_switch.v1',
    scenarioId: 'music_switch',
    name: '零截图媒体切歌与归一化搜歌点播',
    targetPackage: 'com.netease.cloudmusic',
    minimumStage: 'tier0_intent_media',
    fastPathEligible: true,
    confidence: 0.98,
    parameters: ['query'],
    anchors: [
      mkAnchor('search_trigger', '顶部曲库搜索栏', 0.5, 0.075, 'static'),
      mkAnchor('text_input', '搜索关键词输入框', 0.45, 0.075, 'static'),
      mkAnchor('list_item', '首条匹配单曲播放项', 0.48, 0.24, 'semi_static'),
    ],
    steps: [
      mkStep(0, 'media_transport', 'MediaSessionManager.activeSession', 'active_media_track_advanced', 'low', { command: 'skipToNext', screenshotsCaptured: 0, allowScreenLocked: true }),
      mkStep(1, 'open_deeplink', 'orpheus://search', 'music_search_surface_ready', 'low', { optionalWhenQueryEmpty: true }),
      mkStep(2, 'tap_norm_anchor', '顶部曲库搜索栏', 'ime_focused', 'low', { xNorm: 0.5, yNorm: 0.075 }),
      mkStep(3, 'type_parameter', 'ime.parameterized_input', 'query_committed', 'low', { parameter: 'query', replay_allowed: false }),
      mkStep(4, 'tap_norm_anchor', '首条匹配单曲播放项', 'audio_session_playing', 'low', { xNorm: 0.48, yNorm: 0.24 }),
    ],
    boundedRepairRule: 'If MediaSession transport has no active token, fall back once to AssistStructure dump_id re-anchor; abort after 1 repair attempt.',
  },
  {
    skillId: 'skill.osmat.course_watch.v1',
    scenarioId: 'course_watch',
    name: 'Shizuku 后台副屏刷课与静音跳过',
    targetPackage: 'com.chaoxing.mobile',
    minimumStage: 'tier2_shizuku_vscreen',
    fastPathEligible: true,
    confidence: 0.95,
    parameters: ['courseChapter'],
    anchors: [
      mkAnchor('launcher', '副屏课程播放器容器', 0.5, 0.32, 'static'),
      mkAnchor('submit_action', '下一节章节推进按钮', 0.84, 0.91, 'semi_static'),
    ],
    steps: [
      mkStep(0, 'open_deeplink', 'chaoxing://course/player', 'virtual_display_2_player_ready', 'medium', { displayId: 2, width: 720, height: 1280, dpi: 320 }),
      mkStep(1, 'assert_app_state', 'com.chaoxing.mobile', 'foreground_package_verified', 'low', { displayId: 2, physicalScreenDisturbed: false }),
      mkStep(2, 'audio_silence_watch', 'PlaybackAudioAnalyzer.stream', 'leading_audio_silence_skipped', 'low', { skipLeadingSilenceSec: COURSE_SILENCE_SKIPPED_SEC, windowCode: '02:48' }),
      mkStep(3, 'ui_compact_query', 'dump_id.chapter_guard', 'no_quiz_or_biometric_modal', 'medium', { pauseOnQuizOrFaceCheck: true, rawXmlDumped: false }),
      mkStep(4, 'tap_norm_anchor', '下一节章节推进按钮', 'next_chapter_playing', 'low', { xNorm: 0.84, yNorm: 0.91, displayId: 2 }),
    ],
    boundedRepairRule: 'Pause immediately on quiz or face-check modal and notify owner; allow at most 1 compact dump_id re-anchor if next-chapter control shifts.',
  },
  {
    skillId: 'skill.osmat.smart_shopping.v1',
    scenarioId: 'smart_shopping',
    name: '多平台紧凑比价加购与收银台硬围栏移交',
    targetPackage: 'com.taobao.taobao',
    minimumStage: 'tier1_assist_foreground',
    fastPathEligible: true,
    confidence: 0.94,
    parameters: ['productKeyword'],
    anchors: [
      mkAnchor('list_item', '最优券后价 SKU 规格项', 0.52, 0.58, 'contextual'),
      mkAnchor('submit_action', '加入购物车并去结算', 0.76, 0.93, 'semi_static'),
      mkAnchor('checkout_fence', '收银台立即支付硬围栏', 0.5, 0.92, 'static'),
    ],
    steps: [
      mkStep(0, 'open_deeplink', 'commerce://compare/search', 'multi_platform_search_opened', 'low', { platforms: 'taobao,jd,pdd' }),
      mkStep(1, 'ui_compact_query', 'dump_id.price_coupon_sku_matrix', 'lowest_net_price_sku_ranked', 'low', { rawXmlDumped: false, compareFields: 'price,coupon,sku' }),
      mkStep(2, 'tap_norm_anchor', '加入购物车并去结算', 'best_sku_added_and_cashier_reached', 'medium', { xNorm: 0.76, yNorm: 0.93 }),
      mkStep(3, 'checkout_handoff_fence', 'cashier.payment_sheet', 'handoff_to_physical_display_0_for_human_payment', 'critical', { handoffDisplayId: 0, autoPayBlocked: true, humanBiometricOnly: true }),
    ],
    boundedRepairRule: 'Allow 1 SKU sheet re-query when coupon badge reflows; NEVER retry or bypass checkout_handoff_fence on cashier/payment surfaces.',
  },
  {
    skillId: 'skill.osmat.termux_devops.v1',
    scenarioId: 'termux_devops',
    name: 'Termux 回环幂等诊断与逐命令硬件门禁',
    targetPackage: 'com.termux',
    minimumStage: 'tier4_termux_companion',
    fastPathEligible: false,
    confidence: 0.97,
    parameters: ['command'],
    anchors: [mkAnchor('launcher', 'Termux Loopback Session Status', 0.5, 0.14, 'static')],
    steps: [
      mkStep(0, 'assert_app_state', '127.0.0.1:18765/v1/health', 'termux_companion_paired', 'medium', { loopbackOnly: true }),
      mkStep(1, 'termux_exec', '127.0.0.1:18765/v1/tasks/{uuid}', 'bounded_process_group_completed', 'high', { timeoutSec: TERMUX_TIMEOUT_SEC, maxOutputBytes: TERMUX_MAX_OUTPUT_BYTES, requiresStrongBox: true }),
    ],
    boundedRepairRule: 'Fail-closed on StrongBox rejection, non-zero exit, 45s process-group timeout, or 32 KiB stdout/stderr cap; zero automatic privilege escalation.',
  },
];

function resolveAnchorPixel(
  anchor: Pick<MobileScreenAnchor, 'xNorm' | 'yNorm'>,
  screen: { width: number; height: number },
): { x: number; y: number } {
  const maxW = Math.max(0, screen.width - 1);
  const maxH = Math.max(0, screen.height - 1);
  return {
    x: Math.min(maxW, Math.max(0, Math.round(anchor.xNorm * screen.width))),
    y: Math.min(maxH, Math.max(0, Math.round(anchor.yNorm * screen.height))),
  };
}

/**
 * Returns Osmat's 4 flagship preset InducedMobileSkills with normalized [0, 1] anchors.
 */
export function getPresetMobileSkills(): InducedMobileSkill[] {
  return PRESET_SKILLS.map((skill) => ({
    ...skill,
    parameters: [...skill.parameters],
    anchors: skill.anchors.map((anchor) => ({ ...anchor })),
    steps: skill.steps.map((step) => ({
      ...step,
      params: step.params ? { ...step.params } : undefined,
    })),
  }));
}

function resolveScreen(targetScreen?: { width: number; height: number }): { width: number; height: number } {
  const rawW = targetScreen?.width;
  const rawH = targetScreen?.height;
  return {
    width: rawW !== undefined && Number.isFinite(rawW) && rawW > 0 ? Math.max(1, Math.round(rawW)) : DEFAULT_SCREEN.width,
    height: rawH !== undefined && Number.isFinite(rawH) && rawH > 0 ? Math.max(1, Math.round(rawH)) : DEFAULT_SCREEN.height,
  };
}

function simulateMusicSwitch(options: SimulateMobileScenarioOptions): MobileScenarioSimulationResult {
  const screen = resolveScreen(options.targetScreen);
  const query = options.customQuery?.trim() ?? '';
  const skill = PRESET_SKILLS[0]!;

  if (!query) {
    return {
      frame: mkFrame(
        0,
        screen,
        Boolean(options.shizukuArmed),
        'android.media.MediaSessionManager',
        'LockScreen · MediaSession TransportControls',
        ['tier0_intent_media', 'TransportControls:skipToNext', 'screenshots:0', 'screen:locked_or_off_ok'],
        [],
        'Tier 0 MediaController.transportControls.skipToNext() completed with 0 screenshots.',
        { app: skill.targetPackage, trackTitle: '桂花雨 (Osmanthus Rain) - Remastered', playing: true },
      ),
      executedSteps: [{ ...skill.steps[0]!, outcome: 'ok' }],
      summary: 'Executed tier0_intent_media MediaController.transportControls.skipToNext() with 0 screenshots (screen off/locked safe) and updated audioState immediately.',
    };
  }

  const searchAnchor = skill.anchors[0]!;
  const resultAnchor = skill.anchors[2]!;
  const searchPixel = resolveAnchorPixel(searchAnchor, screen);
  const resultPixel = resolveAnchorPixel(resultAnchor, screen);

  return {
    frame: mkFrame(
      0,
      screen,
      Boolean(options.shizukuArmed),
      skill.targetPackage,
      `搜索播放 · ${query}`,
      ['dump_id:music_search', `query:${query}`, `resolution:${screen.width}x${screen.height}`],
      skill.anchors,
      `Scaled normalized anchors to ${screen.width}x${screen.height} and started playing "${query}".`,
      { app: skill.targetPackage, trackTitle: query, playing: true },
    ),
    executedSteps: [
      { ...mkStep(0, 'open_deeplink', `orpheus://search?q=${encodeURIComponent(query)}`, 'music_search_surface_ready', 'low', { query }), outcome: 'ok' },
      { ...mkStep(1, 'tap_norm_anchor', searchAnchor.label, 'ime_focused', 'low', { xNorm: searchAnchor.xNorm, yNorm: searchAnchor.yNorm }), resolvedPixel: searchPixel, outcome: 'ok' },
      { ...mkStep(2, 'type_parameter', 'ime.parameterized_input', 'query_committed', 'low', { parameter: 'query', value: query, replay_allowed: false }), outcome: 'ok' },
      { ...mkStep(3, 'tap_norm_anchor', resultAnchor.label, 'audio_session_playing', 'low', { xNorm: resultAnchor.xNorm, yNorm: resultAnchor.yNorm }), resolvedPixel: resultPixel, outcome: 'ok' },
    ],
    summary: `Searched "${query}" via resolution-independent fast-path anchors (${screen.width}x${screen.height}: tap ${resultPixel.x},${resultPixel.y}) and updated audioState.`,
  };
}

function simulateCourseWatch(options: SimulateMobileScenarioOptions): MobileScenarioSimulationResult {
  const screen = resolveScreen(options.targetScreen);
  const skill = PRESET_SKILLS[1]!;
  const runId = 'run_course_watch_vscreen';

  if (!options.shizukuArmed) {
    return {
      frame: mkFrame(
        2,
        screen,
        false,
        skill.targetPackage,
        'ShizukuVirtualDisplay Locked (displayId=2)',
        ['vscreen:hardware_locked', 'action:vscreen.arm', 'physical_display_0:undisturbed'],
        skill.anchors,
        'Blocked: vscreen.arm requires StrongBox_EC_P256 approval before starting displayId=2.',
      ),
      executedSteps: [{ ...skill.steps[0]!, outcome: 'blocked_for_approval' }],
      pendingApproval: createHardwareApprovalRequest({
        runId,
        action: 'vscreen.arm',
        detail: 'Arm Shizuku uid=2000 720x1280@320dpi background VirtualDisplay (displayId=2) for course_watch.',
        risk: 'high',
        signer: 'StrongBox_EC_P256',
      }),
      summary: 'Blocked course_watch: Shizuku background VirtualDisplay (displayId=2) is disarmed; awaiting StrongBox_EC_P256 approval for vscreen.arm.',
    };
  }

  const baseSteps: ExecutedMobileStep[] = [
    { ...skill.steps[0]!, outcome: 'ok' },
    { ...skill.steps[1]!, outcome: 'ok' },
    { ...skill.steps[2]!, params: { skipLeadingSilenceSec: COURSE_SILENCE_SKIPPED_SEC, formattedWindow: '02:48', analyzer: 'PlaybackAudioAnalyzer' }, outcome: 'ok' },
  ];

  if (/quiz|测验|答题|face|人脸|活体/i.test(options.customQuery ?? '')) {
    return {
      frame: mkFrame(
        2,
        screen,
        true,
        skill.targetPackage,
        '章节随堂测验 / 人脸核验已暂停',
        ['displayId:2', 'silence_skipped:168s', 'modal:quiz_or_face_check', 'paused:clean'],
        skill.anchors,
        'Paused cleanly on displayId=2 due to quiz/face-check modal; physical display 0 undisturbed.',
        { app: skill.targetPackage, trackTitle: 'Chapter 04 · Distributed Consensus', playing: false, leadingSilenceSkippedSec: COURSE_SILENCE_SKIPPED_SEC },
      ),
      executedSteps: [...baseSteps, { ...skill.steps[3]!, outcome: 'blocked_for_approval' }],
      pendingApproval: createHardwareApprovalRequest({
        runId,
        action: 'course.human_verification_handoff',
        detail: 'Quiz or biometric face-check detected on displayId=2; paused cleanly for owner verification.',
        risk: 'high',
        signer: 'StrongBox_EC_P256',
      }),
      summary: 'Skipped 168s (02:48) leading silence on displayId=2 and paused cleanly upon detecting quiz/face-check modal.',
    };
  }

  const nextPixel = resolveAnchorPixel(skill.anchors[1]!, screen);
  return {
    frame: mkFrame(
      2,
      screen,
      true,
      skill.targetPackage,
      '后台副屏播放中 · 第 05 节 分布式事务',
      ['displayId:2', 'physical_display_0:undisturbed', 'PlaybackAudioAnalyzer:skipped_168s_02m48s', 'quiz_guard:clear', 'chapter:advanced'],
      skill.anchors,
      'Running inside 720x1280 background VirtualDisplay (displayId=2); skipped 168s (02:48) silence and advanced chapter.',
      { app: skill.targetPackage, trackTitle: 'Chapter 05 · Distributed Transactions', playing: true, leadingSilenceSkippedSec: COURSE_SILENCE_SKIPPED_SEC },
    ),
    executedSteps: [...baseSteps, { ...skill.steps[3]!, outcome: 'ok' }, { ...skill.steps[4]!, resolvedPixel: nextPixel, outcome: 'ok' }],
    summary: 'Executed course_watch inside displayId=2 (720x1280 background VirtualDisplay, physical screen undisturbed), skipped 168s (02:48) leading audio silence via PlaybackAudioAnalyzer, and advanced chapter.',
  };
}

function simulateSmartShopping(options: SimulateMobileScenarioOptions): MobileScenarioSimulationResult {
  const screen = resolveScreen(options.targetScreen);
  const skill = PRESET_SKILLS[2]!;
  const itemQuery = options.customQuery?.trim() || '无线机械键盘 双模热插拔';
  const cartPixel = resolveAnchorPixel(skill.anchors[1]!, screen);

  const rawApproval = createHardwareApprovalRequest({
    runId: 'run_smart_shopping_handoff',
    action: 'commerce.checkout_handoff',
    detail: `Cashier checkout fence reached for "${itemQuery}" (best net SKU: PDD ¥239 vs JD ¥246 / Taobao ¥249). Transferring cashier to physical display 0 for human fingerprint payment.`,
    risk: 'critical',
    signer: 'StrongBox_EC_P256',
  });
  const pendingApproval = options.strongBoxSigned ? signHardwareApproval(rawApproval, true) : rawApproval;
  const receiptNote = options.strongBoxSigned
    ? 'StrongBox handoff receipt verified; final biometric/password entry remains strictly human-only on display 0.'
    : 'Awaiting StrongBox_EC_P256 commerce.checkout_handoff signature and human fingerprint payment on display 0.';

  return {
    frame: mkFrame(
      0,
      screen,
      Boolean(options.shizukuArmed),
      'com.xunmeng.pinduoduo',
      `收银台硬围栏移交 · ${itemQuery}`,
      ['dump_id:compact_only', 'raw_xml:none', 'Taobao:¥249(券后)', 'JD:¥246(Plus)', 'PDD:¥239(最优加购)', 'checkout_handoff_fence:hard_blocked', 'handoff:display_0_human_fingerprint'],
      skill.anchors,
      `Cashier auto-click hard-blocked by checkout_handoff_fence. ${receiptNote}`,
    ),
    executedSteps: [
      { ...skill.steps[0]!, params: { platforms: 'taobao,jd,pdd', query: itemQuery }, outcome: 'ok' },
      { ...skill.steps[1]!, params: { rawXmlDumped: false, taobaoNet: 249, jdNet: 246, pddNet: 239, selectedPlatform: 'pdd' }, outcome: 'ok' },
      { ...skill.steps[2]!, resolvedPixel: cartPixel, outcome: 'ok' },
      { ...skill.steps[3]!, params: { handoffDisplayId: 0, autoPayBlocked: true, humanBiometricOnly: true, handoffReceiptVerified: Boolean(options.strongBoxSigned) }, outcome: 'blocked_for_approval' },
    ],
    pendingApproval,
    summary: `Compared compact dump_id SKU prices across Taobao/JD/PDD for "${itemQuery}", added best SKU (¥239) to cart, and hard-blocked automated payment at checkout_handoff_fence. ${receiptNote}`,
  };
}

function simulateTermuxDevops(options: SimulateMobileScenarioOptions): MobileScenarioSimulationResult {
  const screen = resolveScreen(options.targetScreen);
  const skill = PRESET_SKILLS[3]!;
  const command = options.customQuery?.trim() || 'git status --short && node --version';
  const taskDigest = sha256Hex(`termux:${command}`);
  const taskEndpoint = `127.0.0.1:18765/v1/tasks/tsk_${taskDigest.slice(0, 12)}`;
  const taskParams = { command, sha256: taskDigest, timeoutSec: TERMUX_TIMEOUT_SEC, maxOutputBytes: TERMUX_MAX_OUTPUT_BYTES };
  const pairedAndSigned = Boolean(options.strongBoxSigned) && options.termuxPaired !== false;

  if (!pairedAndSigned) {
    return {
      frame: mkFrame(
        0,
        screen,
        false,
        skill.targetPackage,
        'Termux Companion · Hardware Gate Locked',
        ['loopback:127.0.0.1:18765', 'gate:StrongBox_EC_P256', 'timeout:45s', 'cap:32KiB'],
        skill.anchors,
        'Termux command blocked pending pairing and per-command StrongBox_EC_P256 approval.',
      ),
      executedSteps: [
        { ...skill.steps[0]!, outcome: options.termuxPaired === false ? 'blocked_for_approval' : 'ok' },
        { ...skill.steps[1]!, target: taskEndpoint, params: taskParams, outcome: 'blocked_for_approval' },
      ],
      pendingApproval: createHardwareApprovalRequest({
        runId: 'run_termux_devops_exec',
        action: 'termux.exec',
        detail: `Authorize Termux loopback task (${command}) with 45s process-group timeout and 32 KiB output cap.`,
        risk: 'high',
        signer: 'StrongBox_EC_P256',
      }),
      summary: 'Blocked termux_devops execution: requires paired Termux companion and StrongBox_EC_P256 signature (45s timeout, 32 KiB cap).',
    };
  }

  return {
    frame: mkFrame(
      0,
      screen,
      true,
      skill.targetPackage,
      `Termux Companion · Completed tsk_${taskDigest.slice(0, 8)}`,
      ['loopback:127.0.0.1:18765', `idempotent_sha256:${taskDigest.slice(0, 16)}`, 'timeout:45s', 'output_cap:32KiB', 'exit_code:0'],
      skill.anchors,
      `Executed "${command}" in isolated Termux process group (45s timeout, 32 KiB cap).`,
    ),
    executedSteps: [
      { ...skill.steps[0]!, outcome: 'ok' },
      { ...skill.steps[1]!, target: taskEndpoint, params: taskParams, outcome: 'ok' },
    ],
    summary: `Executed "${command}" via paired Termux loopback ${taskEndpoint} under StrongBox signature (45s process-group timeout, 32 KiB cap).`,
  };
}

/**
 * Executes step-by-step mobile automation across Osmat's 4 flagship scenarios.
 */
export function simulateMobileScenario(
  scenarioId: MobileScenarioId,
  options: SimulateMobileScenarioOptions = {},
): MobileScenarioSimulationResult {
  switch (scenarioId) {
    case 'music_switch':
      return simulateMusicSwitch(options);
    case 'course_watch':
      return simulateCourseWatch(options);
    case 'smart_shopping':
      return simulateSmartShopping(options);
    case 'termux_devops':
      return simulateTermuxDevops(options);
  }
}
