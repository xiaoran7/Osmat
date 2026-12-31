/**
 * Osmat v2.5.2 — Built-in Osma Native Agent Tools for Dovet Relay v2 (`dovet-agent-tools.ts`).
 * - Exposes `dovet_deliver`, `dovet_inbox`, `dovet_pull`, and `dovet_rooms` directly to `runAdaptiveAgentLoop`
 *   when Dovet plugin and `enableAgentTools` are enabled.
 * - Enforces workspace jail + unbypassable security fence + final-artifact sidecar guard.
 * - Composes cleanly alongside Magpie MCP tools via `composeExtraToolRuntimes`.
 * Author: Tanner
 */
import { randomUUID } from 'node:crypto';
import type { DovetChannelAccent, DovetChannelKind, DovetMessageMeta, WireToolSchema, WorkspaceOperations } from '@osmat/protocol';
import { DovetRelayClient, DovetRelayError, describeFetchError, normalizeDovetRoom, redactSecretsInErrorText } from '@osmat/plugins';
import { ArbiterWorkspaceOps } from './arbiter-workspace-ops.js';
import type { DovetPluginStore } from './dovet-plugin-store.js';
import {
  derivePartClientMessageId,
  getDovetSendDeduplicator,
  normalizeClientMessageId,
  reconcileDovetMessageByClientId,
} from './dovet-send-dedup.js';
import { createArbiterDovetWriteGuard, validateWorkspaceFileForDovet } from './dovet-workspace-bridge.js';
import { createProxyAwareServerFetch } from './outbound-http.js';
import { deliverWorkspaceFileViaDovet, pullDovetFileToWorkspace } from './routes-dovet-plugin.js';

export type ExtraToolExecutor = (
  call: {
    name: string;
    input: Record<string, unknown>;
  },
  options?: { signal?: AbortSignal },
) => Promise<{ ok: boolean; content: string; isError?: boolean } | null>;

export interface ExtraToolRuntime {
  runtimeId?: string;
  tools: WireToolSchema[];
  execute: ExtraToolExecutor;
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
): { extraTools?: WireToolSchema[]; extraToolExecutor?: ExtraToolExecutor } {
  const active = runtimes.filter((r): r is ExtraToolRuntime => Boolean(r && r.tools.length > 0));
  if (active.length === 0) return {};

  const extraTools: WireToolSchema[] = [];
  const ownerByExposedName = new Map<string, { originalName: string; execute: ExtraToolExecutor }>();

  for (let runtimeIndex = 0; runtimeIndex < active.length; runtimeIndex += 1) {
    const rt = active[runtimeIndex]!;
    const runtimeId = sanitizeRuntimeScope(rt.runtimeId, runtimeIndex);
    for (const tool of rt.tools) {
      let exposedName = tool.name;
      if (ownerByExposedName.has(exposedName)) {
        let candidate = `${tool.name}__${runtimeId}`;
        let suffix = 2;
        while (ownerByExposedName.has(candidate)) {
          candidate = `${tool.name}__${runtimeId}_${suffix}`;
          suffix += 1;
        }
        exposedName = candidate;
      }
      ownerByExposedName.set(exposedName, { originalName: tool.name, execute: rt.execute });
      extraTools.push(exposedName === tool.name ? tool : { ...tool, name: exposedName });
    }
  }

  const extraToolExecutor: ExtraToolExecutor = async (call, options) => {
    const binding = ownerByExposedName.get(call.name);
    if (!binding) return null;
    return binding.execute(
      binding.originalName === call.name ? call : { ...call, name: binding.originalName },
      options,
    );
  };
  return { extraTools, extraToolExecutor };
}

export function buildDovetAgentToolsRuntime(params: {
  dovetPluginStore?: DovetPluginStore;
  workspaceRoot: string;
  sessionId: string;
  dataDir?: string | null;
  fetchImpl?: typeof fetch;
  workspace?: WorkspaceOperations;
}): ExtraToolRuntime | null {
  const store = params.dovetPluginStore;
  if (!store) return null;
  const initialRaw = store.getRawConfig();
  if (!initialRaw.enabled || initialRaw.enableAgentTools === false) return null;
  const initialEff = store.resolveEffectiveConnection();
  if (!initialEff.serverUrl) return null;
  const writeGuard = params.workspace instanceof ArbiterWorkspaceOps
    ? createArbiterDovetWriteGuard(params.workspace)
    : undefined;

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
          clientMessageId: { type: 'string', description: 'Optional idempotency key for safe retries.' },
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

  const execute: ExtraToolExecutor = async (call, options) => {
    if (!call.name.startsWith('dovet_')) return null;
    const liveRaw = store.getRawConfig();
    if (!liveRaw.enabled) {
      return {
        ok: false,
        isError: true,
        content: JSON.stringify({ ok: false, code: 'DOVET_PLUGIN_DISABLED', message: 'Dovet plugin is disabled.' }),
      };
    }
    if (liveRaw.enableAgentTools === false) {
      return {
        ok: false,
        isError: true,
        content: JSON.stringify({ ok: false, code: 'DOVET_AGENT_TOOLS_DISABLED', message: 'Dovet agent tools are disabled.' }),
      };
    }
    const liveEff = store.resolveEffectiveConnection();
    if (!liveEff.serverUrl) {
      return {
        ok: false,
        isError: true,
        content: JSON.stringify({ ok: false, code: 'DOVET_NOT_CONFIGURED', message: 'Dovet relay serverUrl is not configured.' }),
      };
    }

    let partialTextMessageId: number | undefined;
    try {
      const client = new DovetRelayClient({
        serverUrl: liveEff.serverUrl,
        authCode: liveEff.authCode,
        defaultSender: liveEff.senderId,
        defaultSenderName: liveEff.senderName,
        fetchImpl: createProxyAwareServerFetch(params.fetchImpl),
      });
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
        const room = normalizeDovetRoom(typeof call.input.room === 'string' ? call.input.room : liveEff.defaultRoom, liveEff.defaultRoom);
        const summary = typeof call.input.summary === 'string' ? call.input.summary.trim().slice(0, 64) : undefined;
        const allowSidecar = call.input.allowSidecar === true;
        if (filePath) {
          validateWorkspaceFileForDovet(params.workspaceRoot, filePath, allowSidecar);
        }
        const explicitClientMsgId = normalizeClientMessageId(call.input.clientMessageId);
        const baseClientMsgId = explicitClientMsgId ?? `agent-${randomUUID()}`;
        const textClientMsgId = filePath ? derivePartClientMessageId(baseClientMsgId, ':text') : baseClientMsgId;
        const fileClientMsgId = text ? derivePartClientMessageId(baseClientMsgId, ':file') : baseClientMsgId;
        const meeting = {
          ...(typeof call.input.role === 'string' && call.input.role.trim() ? { role: call.input.role.trim().slice(0, 48) } : {}),
          ...(typeof call.input.round === 'number' && Number.isFinite(call.input.round) ? { round: call.input.round } : {}),
          ...(typeof call.input.replyTo === 'number' && Number.isFinite(call.input.replyTo) ? { replyTo: call.input.replyTo } : {}),
        };

        const dedup = getDovetSendDeduplicator(store);
        const out: Record<string, unknown> = { ok: true, room };
        if (text) {
          const meta: DovetMessageMeta = {
            kind: 'delivery',
            source: 'osmat-agent',
            sessionId: params.sessionId,
            clientMessageId: textClientMsgId,
            ...(summary ? { summary } : {}),
            ...meeting,
          };
          const sendTextTask = (signal?: AbortSignal) => client.sendText({ text, room, meta, signal });
          const textRes = explicitClientMsgId
            ? await dedup.run(
              { serverUrl: client.serverUrl, room, operation: 'text', clientMessageId: textClientMsgId },
              sendTextTask,
              () => reconcileDovetMessageByClientId({
                client,
                room,
                expectedType: 'text',
                clientMessageId: textClientMsgId,
                fallbackSender: liveEff.senderId,
                fallbackSenderName: liveEff.senderName,
              }),
              { signal: options?.signal },
            )
            : await sendTextTask(options?.signal);
          out.room = textRes.room;
          out.textMessageId = textRes.textMessageId;
          partialTextMessageId = textRes.textMessageId;
        }
        if (filePath) {
          const deliverFileTask = (signal?: AbortSignal) => deliverWorkspaceFileViaDovet({
            client,
            workspaceRoot: params.workspaceRoot,
            filePath,
            room,
            summary,
            meeting,
            sessionId: params.sessionId,
            clientMessageId: fileClientMsgId,
            allowSidecar,
            signal,
          });
          const fileRes = explicitClientMsgId
            ? await dedup.run(
              { serverUrl: client.serverUrl, room, operation: 'deliver-workspace-file', clientMessageId: fileClientMsgId },
              deliverFileTask,
              () => reconcileDovetMessageByClientId({
                client,
                room,
                expectedType: 'file',
                clientMessageId: fileClientMsgId,
                fallbackSender: liveEff.senderId,
                fallbackSenderName: liveEff.senderName,
              }),
              { signal: options?.signal },
            )
            : await deliverFileTask(options?.signal);
          out.room = fileRes.room;
          out.fileMessageId = fileRes.fileMessageId;
          out.fileName = fileRes.fileName;
          out.fileSize = fileRes.fileSize;
          out.cache = fileRes.cache;
        }
        return { ok: true, isError: false, content: JSON.stringify(out) };
      }

      if (call.name === 'dovet_inbox') {
        const room = typeof call.input.room === 'string' ? call.input.room : liveEff.defaultRoom;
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
        const encode = (items: typeof compact) => JSON.stringify({
          ok: true, room: page.room, count: items.length, total: page.total, truncated: items.length < page.items.length, items,
        });
        let content = encode(compact);
        let excess = content.length - 14_000;
        if (excess > 0) {
          const oldestFirst = [...compact].sort((a, b) => a.id - b.id);
          let start = 0;
          // Drop whole oldest messages, counting JSON escapes and the separating comma.
          while (excess > 0 && start < compact.length) {
            excess -= JSON.stringify(oldestFirst[start++]).length + 1;
          }
          const kept = new Set(oldestFirst.slice(start));
          content = encode(compact.filter(item => kept.has(item)));
        }
        return { ok: true, isError: false, content };
      }

      if (call.name === 'dovet_pull') {
        const messageId = Number(call.input.messageId);
        const room = typeof call.input.room === 'string' ? call.input.room : liveEff.defaultRoom;
        const targetPath = typeof call.input.targetPath === 'string' ? call.input.targetPath : undefined;
        const pulled = await pullDovetFileToWorkspace({
          client,
          workspaceRoot: params.workspaceRoot,
          messageId,
          room,
          targetPath,
          dataDir: params.dataDir,
          writeGuard,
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
      const liveSecrets = [liveEff.authCode, liveRaw.authCode].filter(Boolean);
      const basePayload = err instanceof DovetRelayError
        ? {
            ok: false,
            code: err.code,
            ...(err.causeCode ? { causeCode: err.causeCode } : {}),
            message: redactSecretsInErrorText(err.message, liveSecrets),
          }
        : (() => {
            const info = describeFetchError(err, undefined, liveEff.authCode);
            return {
              ok: false,
              code: 'DOVET_TOOL_ERROR',
              causeCode: info.code,
              message: redactSecretsInErrorText(info.detail, liveSecrets),
            };
          })();
      const payload = partialTextMessageId !== undefined
        ? { ...basePayload, textMessageId: partialTextMessageId }
        : basePayload;
      return { ok: false, isError: true, content: JSON.stringify(payload) };
    }
  };

  return { runtimeId: 'dovet', tools, execute };
}
