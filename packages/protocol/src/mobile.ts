/**
 * Android Mobile Privilege Tiers, Hardware Approvals, and Trace Induction Fast-Path Skills.
 * Combines Hermes Mobile's StrongBox/Shizuku/MediaSession safety kernel with ClawMobile's Trace Induction.
 */

export type MobilePrivilegeStage =
  | 'tier0_intent_media'       // MediaSessionManager TransportControls, DeepLinks, Solum Notification Spool
  | 'tier1_assist_foreground'  // VoiceInteractionService AssistStructure (zero AccessibilityService banking risk!)
  | 'tier2_shizuku_vscreen'    // Shizuku / Zero-install ADB uid=2000 + 720x1280 background VirtualDisplay
  | 'tier3_seccomp_python'     // Isolated Android CPython 3.11 process with RLIMIT_AS + Seccomp-BPF
  | 'tier4_termux_companion';  // Paired loopback Termux CLI environment (git, curl, ssh, node, python)

export type CapabilityAvailability =
  | 'available'
  | 'armed'
  | 'setup_required'
  | 'hardware_locked'
  | 'unavailable';

export interface MobileCapabilityDescriptor {
  stage: MobilePrivilegeStage;
  name: string;
  summary: string;
  status: CapabilityAvailability;
  requiresStrongBox: boolean;
  backgroundCapable: boolean;
  antiRiskSafe: boolean; // True when avoiding AccessibilityService banking triggers
  details: string;
}

export type MobileScenarioId =
  | 'music_switch'      // 切音乐 / 搜歌点播
  | 'course_watch'      // 后台副屏刷课 + 静音检测
  | 'smart_shopping'    // 多平台比价 + 加购 + 支付硬围栏移交
  | 'termux_devops';    // Termux 本地开发诊断与提权脚本

export interface MobileScreenAnchor {
  role: 'launcher' | 'search_trigger' | 'text_input' | 'submit_action' | 'list_item' | 'checkout_fence';
  label: string;
  xNorm: number; // Resolution-independent [0, 1] coordinate (fixes ClawMobile pixel baking bug)
  yNorm: number;
  stability: 'static' | 'semi_static' | 'contextual';
}

export interface FastPathBatchStep {
  index: number;
  op:
    | 'media_transport'
    | 'open_deeplink'
    | 'assert_app_state'
    | 'ui_compact_query'
    | 'tap_norm_anchor'
    | 'swipe_norm_vector'
    | 'type_parameter'
    | 'audio_silence_watch'
    | 'termux_exec'
    | 'checkout_handoff_fence';
  target: string;
  params?: Record<string, string | number | boolean>;
  postcondition: string;
  risk: 'low' | 'medium' | 'high' | 'critical';
}

export interface InducedMobileSkill {
  skillId: string;
  scenarioId: MobileScenarioId;
  name: string;
  targetPackage: string;
  minimumStage: MobilePrivilegeStage;
  fastPathEligible: boolean;
  confidence: number;
  parameters: string[];
  anchors: MobileScreenAnchor[];
  steps: FastPathBatchStep[];
  boundedRepairRule: string;
}

export interface HardwareApprovalRequest {
  approvalId: string;
  runId: string;
  action: string;
  detail: string;
  risk: 'medium' | 'high' | 'critical';
  signer: 'StrongBox_EC_P256' | 'TEE_EC_P256' | 'Desktop_Owner_Confirm';
  status: 'pending' | 'approved' | 'declined';
  createdAt: string;
  signatureHex?: string;
}

export interface VirtualDisplayFrame {
  displayId: number;
  width: number;
  height: number;
  dpi: number;
  armed: boolean;
  foregroundPackage: string;
  foregroundTitle: string;
  compactUiKeywords: string[];
  activeAnchors: MobileScreenAnchor[];
  audioState?: {
    app: string;
    trackTitle?: string;
    playing: boolean;
    leadingSilenceSkippedSec?: number;
  };
  statusBanner: string;
}
