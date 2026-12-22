/**
 * Osmat v2.5.2 — Built-in Osma Native Agent Tools for Dovet Relay v2 (`dovet-agent-tools.ts`).
 * - Exposes `dovet_deliver`, `dovet_inbox`, `dovet_pull`, and `dovet_rooms` directly to `runAdaptiveAgentLoop`
 *   when Dovet plugin and `enableAgentTools` are enabled.
 * - Enforces workspace jail + unbypassable security fence + final-artifact sidecar guard.
 * - Composes cleanly alongside Magpie MCP tools via `composeExtraToolRuntimes`.
 * Author: Tanner
 */
import type { DovetChannelAccent, DovetChannelKind, DovetMessageMeta, HarnessDecision, WireToolSchema } from '@osmat/protocol';
import { initializeLoopToolSurface } from '@osmat/harness';
import { DovetRelayClient, DovetRelayError, describeFetchError } from '@osmat/plugins';
import type { DovetPluginStore } from './dovet-plugin-store.js';
import { createProxyAwareServerFetch } from './outbound-http.js';
import { deliverWorkspaceFileViaDovet, pullDovetFileToWorkspace } from './routes-dovet-plugin.js';

export type ExtraToolExecutor = (call: {
  name: string;
  input: Record<string, unknown>;
}) => Promise<{ ok: boolean; content: string; isError?: boolean } | null>;

export interface ExtraToolRuntime {
  runtimeId?: string;
  tools: WireToolSchema[];
  execute: ExtraToolExecutor;
}

export interface ExtraToolCollision {
  originalName: string;
  exposedName: string;
  runtimeIndex: number;
  runtimeId: string;
  firstRuntimeIndex: number;
  firstRuntimeId: string;
}

function sanitizeRuntimeScope(raw: string | undefined, runtimeIndex: number): string {
  const cleaned = (raw ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || `rt${runtimeIndex + 1}`;
}

export function composeExtraToolRuntimes(
  runtimes: Array<ExtraToolRuntime | null | undefined>,
): {
  extraTools?: WireToolSchema[];
  extraToolExecutor?: ExtraToolExecutor;
  collisions: ExtraToolCollision[];
} {
  const active = runtimes.filter((r): r is ExtraToolRuntime => Boolean(r && r.tools.length > 0));
  if (active.length === 0) return { collisions: [] };

  const extraTools: WireToolSchema[] = [];
  const collisions: ExtraToolCollision[] = [];
  const ownerByExposedName = new Map<string, { originalName: string; execute: ExtraToolExecutor }>();
  const firstOwnerByOriginal = new Map<string, { runtimeIndex: number; runtimeId: string }>();

  for (let runtimeIndex = 0; runtimeIndex < active.length; runtimeIndex += 1) {
    const rt = active[runtimeIndex]!;
    const runtimeId = sanitizeRuntimeScope(rt.runtimeId, runtimeIndex);
    for (const tool of rt.tools) {
      let exposedName = tool.name;
      if (ownerByExposedName.has(exposedName)) {
        const first = firstOwnerByOriginal.get(tool.name) ?? { runtimeIndex: 0, runtimeId: 'rt1' };
        let candidate = `${tool.name}__${runtimeId}`;
        let suffix = 2;
        while (ownerByExposedName.has(candidate)) {
          candidate = `${tool.name}__${runtimeId}_${suffix}`;
          suffix += 1;
        }
        exposedName = candidate;
        collisions.push({
          originalName: tool.name,
          exposedName,
          runtimeIndex,
          runtimeId,
          firstRuntimeIndex: first.runtimeIndex,
          firstRuntimeId: first.runtimeId,
        });
      } else {
        firstOwnerByOriginal.set(tool.name, { runtimeIndex, runtimeId });
      }
      ownerByExposedName.set(exposedName, { originalName: tool.name, execute: rt.execute });
      extraTools.push(exposedName === tool.name ? tool : { ...tool, name: exposedName });
    }
  }

  const extraToolExecutor: ExtraToolExecutor = async (call) => {
    const binding = ownerByExposedName.get(call.name);
    if (!binding) return null;
    return binding.execute(
      binding.originalName === call.name ? call : { ...call, name: binding.originalName },
    );
  };
  return { extraTools, extraToolExecutor, collisions };
}

export function pruneSessionAllowedTools(params: {
  allowedTools: readonly string[] | undefined;
  tieredTools: boolean;
  extraTools?: WireToolSchema[];
  extraToolExecutor?: ExtraToolExecutor;
  decision: HarnessDecision;
  adbDevicesCount?: number;
}): { pruned: string[]; changed: boolean } {
  const current = params.allowedTools;
  if (!current || current.length === 0) return { pruned: [], changed: false };
  const planned = initializeLoopToolSurface({
    options: {
      tieredTools: params.tieredTools,
      extraTools: params.extraTools,
      extraToolExecutor: params.extraToolExecutor,
    },
    decision: params.decision,
    surface: params.decision.executionPlane === 'phone-direct-api' ? 'android' : 'desktop',
    adbConnected: (params.adbDevicesCount ?? 0) > 0,
    subagentDepth: 0,
    readonlySubagent: false,
  });
  const available = new Set([...planned.activeTools, ...planned.deferredToolPool].map((t) => t.name));
  const pruned = current.filter((name) => available.has(name));
  return { pruned, changed: pruned.length !== current.length };
}

export function buildDovetAgentToolsRuntime(params: {
  dovetPluginStore?: DovetPluginStore;
  workspaceRoot: string;
  sessionId: string;
  dataDir?: string | null;
  fetchImpl?: typeof fetch;
}): ExtraToolRuntime | null {
  const store = params.dovetPluginStore;
  if (!store) return null;
  const raw = store.getRawConfig();
  if (!raw.enabled || raw.enableAgentTools === false) return null;
  const eff = store.resolveEffectiveConnection();
  if (!eff.serverUrl) return null;

  const tools: WireToolSchema[] = [
    {
      name: 'dovet_deliver',
      description:
        'Deliver a single final usable artifact (`path`, workspace-relative, e.g. .apk/.docx/.pdf/.png) and/or a concise conclusion (`text`) to the user via Dovet Relay v2 (default room="osmat"). Only deliver final user-facing artifacts; sidecar noise (SHA256SUMS/.log/.map) and secrets (.env/keys) are guarded.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative path of the single final artifact file to send.' },
          text: { type: 'string', description: 'Concise text conclusion or link (avoid duplicating file summary).' },
          room: { type: 'string', description: 'Target room slug (default "osmat"; use "default" for general device clipboard).' },
          summary: { type: 'string', description: 'Short card label (<= 32 chars, e.g. "v2.5.2 Android APK").' },
          allowSidecar: { type: 'boolean', description: 'Set true ONLY when user explicitly asked for checksums/logs.' },
          role: { type: 'string', description: 'Optional multi-agent meeting role tag.' },
          round: { type: 'number', description: 'Optional multi-agent meeting round number.' },
          replyTo: { type: 'number', description: 'Optional Dovet message ID being replied to.' },
        },
      },
    },
    {
      name: 'dovet_inbox',
      description:
        'List recent messages and files shared from the user phone/desktop or other agents in Dovet (default room="osmat"; use "default" for general device clipboard or "*" for all rooms).',
      inputSchema: {
        type: 'object',
        properties: {
          room: { type: 'string', description: 'Room slug (default "osmat", "default", or "*").' },
          limit: { type: 'number', description: 'Number of recent messages (1-50, default 15).' },
        },
      },
    },
    {
      name: 'dovet_pull',
      description:
        'Download a file message from Dovet into the current workspace (.dovet-inbox/<filename> by default) so you can inspect it with read_file or shell tools.',
      inputSchema: {
        type: 'object',
        properties: {
          messageId: { type: 'number', description: 'Dovet file message ID from dovet_inbox.' },
          room: { type: 'string', description: 'Room slug containing the message (default "osmat", or "default").' },
          targetPath: { type: 'string', description: 'Optional workspace-relative destination file path.' },
        },
        required: ['messageId'],
      },
    },
    {
      name: 'dovet_rooms',
      description: 'List Dovet channels/rooms or create a new custom / multi-agent meeting channel.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'create'], description: 'Operation: list (default) or create.' },
          room: { type: 'string', description: 'New room slug when action=create (e.g. "meeting-arch").' },
          title: { type: 'string', description: 'Display title for the new channel.' },
          kind: { type: 'string', enum: ['agent', 'meeting', 'custom'], description: 'Channel category.' },
          subtitle: { type: 'string', description: 'Short channel description.' },
          accent: { type: 'string', enum: ['blue', 'osmanthus', 'emerald', 'violet', 'amber'] },
        },
      },
    },
  ];

  const execute: ExtraToolExecutor = async (call) => {
    if (!call.name.startsWith('dovet_')) return null;
    const client = new DovetRelayClient({
      serverUrl: eff.serverUrl,
      authCode: eff.authCode,
      defaultSender: eff.senderId,
      defaultSenderName: eff.senderName,
      fetchImpl: createProxyAwareServerFetch(params.fetchImpl),
    });

    try {
      if (call.name === 'dovet_deliver') {
        const filePath = typeof call.input.path === 'string' ? call.input.path.trim() : '';
        const text = typeof call.input.text === 'string' ? call.input.text.trim() : '';
        if (!filePath && !text) {
          return {
            ok: false,
            isError: true,
            content: JSON.stringify({ ok: false, code: 'DOVET_EMPTY_PAYLOAD', message: 'Provide either `path` or `text`.' }),
          };
        }
        const room = typeof call.input.room === 'string' ? call.input.room : eff.defaultRoom;
        const summary = typeof call.input.summary === 'string' ? call.input.summary.trim().slice(0, 64) : undefined;
        const allowSidecar = call.input.allowSidecar === true;
        const extraMeta: DovetMessageMeta = {
          kind: 'delivery',
          source: 'osmat-agent',
          sessionId: params.sessionId,
          ...(summary ? { summary } : {}),
          ...(typeof call.input.role === 'string' && call.input.role.trim() ? { role: call.input.role.trim().slice(0, 48) } : {}),
          ...(typeof call.input.round === 'number' && Number.isFinite(call.input.round) ? { round: call.input.round } : {}),
          ...(typeof call.input.replyTo === 'number' && Number.isFinite(call.input.replyTo) ? { replyTo: call.input.replyTo } : {}),
        };

        const out: Record<string, unknown> = { ok: true, room };
        if (text) {
          const textRes = await client.sendText({ text, room, meta: extraMeta });
          out.room = textRes.room;
          out.textMessageId = textRes.textMessageId;
        }
        if (filePath) {
          const fileRes = await deliverWorkspaceFileViaDovet({
            client,
            workspaceRoot: params.workspaceRoot,
            filePath,
            room,
            summary,
            sessionId: params.sessionId,
            allowSidecar,
          });
          out.room = fileRes.room;
          out.fileMessageId = fileRes.fileMessageId;
          out.fileName = fileRes.fileName;
          out.fileSize = fileRes.fileSize;
          out.cache = fileRes.cache;
        }
        return { ok: true, isError: false, content: JSON.stringify(out) };
      }

      if (call.name === 'dovet_inbox') {
        const room = typeof call.input.room === 'string' ? call.input.room : eff.defaultRoom;
        const limit = typeof call.input.limit === 'number' && Number.isFinite(call.input.limit)
          ? Math.max(1, Math.min(50, Math.floor(call.input.limit)))
          : 15;
        const page = await client.listMessages({ room, limit });
        const compact = page.items.map((m) => ({
          id: m.id,
          type: m.type,
          room: m.room,
          sender: m.sender,
          ...(m.senderName ? { senderName: m.senderName } : {}),
          ...(m.type === 'file' ? { name: m.name, size: m.size } : { text: (m.text ?? '').slice(0, 320) }),
          ...(m.meta?.summary ? { summary: m.meta.summary } : {}),
          time: m.time,
        }));
        return {
          ok: true,
          isError: false,
          content: JSON.stringify({ ok: true, room: page.room, count: compact.length, total: page.total, items: compact }).slice(0, 14_000),
        };
      }

      if (call.name === 'dovet_pull') {
        const messageId = Number(call.input.messageId);
        const room = typeof call.input.room === 'string' ? call.input.room : eff.defaultRoom;
        const targetPath = typeof call.input.targetPath === 'string' ? call.input.targetPath : undefined;
        const pulled = await pullDovetFileToWorkspace({
          client,
          workspaceRoot: params.workspaceRoot,
          messageId,
          room,
          targetPath,
          dataDir: params.dataDir,
        });
        return {
          ok: true,
          isError: false,
          content: JSON.stringify(pulled).slice(0, 16_000),
        };
      }

      if (call.name === 'dovet_rooms') {
        const action = call.input.action === 'create' ? 'create' : 'list';
        if (action === 'create') {
          const room = typeof call.input.room === 'string' ? call.input.room.trim() : '';
          if (!room) {
            return { ok: false, isError: true, content: JSON.stringify({ ok: false, code: 'DOVET_INVALID_ROOM', message: '`room` slug is required.' }) };
          }
          const channel = await client.upsertChannel(room, {
            title: typeof call.input.title === 'string' ? call.input.title : room,
            kind: (typeof call.input.kind === 'string' ? call.input.kind : 'meeting') as DovetChannelKind,
            subtitle: typeof call.input.subtitle === 'string' ? call.input.subtitle : '',
            accent: (typeof call.input.accent === 'string' ? call.input.accent : 'emerald') as DovetChannelAccent,
          });
          return { ok: true, isError: false, content: JSON.stringify({ ok: true, channel }) };
        }
        const [rooms, channels] = await Promise.all([client.listRooms(), client.listChannels()]);
        return { ok: true, isError: false, content: JSON.stringify({ ok: true, rooms, channels }).slice(0, 12_000) };
      }

      return null;
    } catch (err) {
      const payload = err instanceof DovetRelayError
        ? { ok: false, code: err.code, ...(err.causeCode ? { causeCode: err.causeCode } : {}), message: err.message }
        : (() => {
            const info = describeFetchError(err);
            return { ok: false, code: 'DOVET_TOOL_ERROR', causeCode: info.code, message: info.detail };
          })();
      return { ok: false, isError: true, content: JSON.stringify(payload) };
    }
  };

  return { tools, execute };
}
