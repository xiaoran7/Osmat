import type { OsmatPluginManifest } from '@osmat/protocol';

export function createHermesPluginManifest(enabled: boolean): OsmatPluginManifest {
  return {
    id: 'hermes-cloud',
    name: 'Hermes Cloud Durable Runtime',
    version: '0.3.0',
    category: 'cloud-runtime',
    enabled,
    status: enabled ? 'ready' : 'disabled',
    endpoint: 'http://127.0.0.1:8095/v1',
    description:
      '云端常驻长任务运行时，集成 AES-256-GCM 端到端加密 `ntfy` 唤醒推送与 Solum 通知分拣队列，手机息屏断网不丢进度。',
    capabilities: [
      'durable-background-runs',
      'ntfy-e2e-aes-gcm-wake',
      'solum-notification-triage',
      'checkpoint-handoff-resume',
    ],
    redlineNote:
      '移动端唤醒载荷全程端到端加密，高风险动作挂起等待本机 StrongBox 硬件签名后再恢复执行。',
  };
}

export function createMobileEdgePluginManifest(enabled: boolean): OsmatPluginManifest {
  return {
    id: 'mobile-edge',
    name: 'Osmat Android Edge Bridge',
    version: '0.3.0',
    category: 'mobile-edge',
    enabled,
    status: enabled ? 'ready' : 'disabled',
    endpoint: 'loopback://dev.tanner.osmat/bridge',
    description:
      '融合 MediaSession 零权限播控、Assist 前台结构树、Shizuku 720x1280 后台虚拟副屏、Termux 伴侣与 StrongBox 硬件门禁。',
    capabilities: [
      'mediasession-transport-deeplink',
      'shizuku-virtual-display-720x1280',
      'termux-loopback-cli',
      'strongbox-ec-p256-signer',
      'trace-induction-norm-anchors',
    ],
    redlineNote:
      '默认规避高风控无障碍服务；触及收银台、支付密码与转账确认页时强制触发硬围栏并移交物理主屏。',
  };
}

export function createMcpMemoryArtifactsPluginManifest(enabled: boolean): OsmatPluginManifest {
  return {
    id: 'mcp-memory-artifacts',
    name: 'MCP Memory · Artifacts · Vision Relay',
    version: '0.3.0',
    category: 'mcp-capability',
    enabled,
    status: enabled ? 'ready' : 'disabled',
    endpoint: 'mcp://magpie-suite/local',
    description:
      '提供跨会话长期记忆检索、自包含 HTML 交互产物发布，以及纯文本模型遇到截图时的多模态视觉防火墙转译桥。',
    capabilities: [
      'magpie-memory-recall',
      'interactive-html-artifacts',
      'multimodal-vision-looker-bridge',
    ],
  };
}
