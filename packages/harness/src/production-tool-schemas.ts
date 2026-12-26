import type { WireToolSchema } from '@osmat/protocol';
import { buildUnifiedDiffPatch, type UnifiedDiffOptions, type UnifiedDiffResult } from './unified-diff.js';

export { buildUnifiedDiffPatch, type UnifiedDiffOptions, type UnifiedDiffResult };

/**
 * Schemas and glob matcher for Osmat v2.0 production tools.
 * Browser & Node isomorphic TypeScript (zero `node:*` imports).
 * Author: Tanner
 */

const GLOB_REGEX_CACHE = new Map<string, RegExp>();
const MAX_GLOB_CACHE = 256;

function compileGlobSegment(segment: string): string {
  const parts: string[] = [];
  let i = 0;
  while (i < segment.length) {
    const ch = segment[i]!;
    if (ch === '*') {
      if (segment[i + 1] === '*') {
        if (segment[i + 2] === '/') {
          parts.push('(?:.*/)?');
          i += 3;
        } else {
          parts.push('.*');
          i += 2;
        }
      } else {
        parts.push('[^/]*');
        i += 1;
      }
    } else if (ch === '?') {
      parts.push('[^/]');
      i += 1;
    } else if (ch === '{') {
      let depth = 1;
      let altStart = i + 1;
      const alts: string[] = [];
      let closeIdx = -1;
      for (let j = i + 1; j < segment.length; j += 1) {
        const inner = segment[j]!;
        if (inner === '{') {
          depth += 1;
        } else if (inner === '}') {
          depth -= 1;
          if (depth === 0) {
            alts.push(segment.slice(altStart, j));
            closeIdx = j;
            break;
          }
        } else if (inner === ',' && depth === 1) {
          alts.push(segment.slice(altStart, j));
          altStart = j + 1;
        }
      }
      if (closeIdx !== -1) {
        parts.push(`(?:${alts.map((alt) => compileGlobSegment(alt)).join('|')})`);
        i = closeIdx + 1;
      } else {
        parts.push('\\{');
        i += 1;
      }
    } else if (
      ch === '.' || ch === '+' || ch === '^' || ch === '$' ||
      ch === '(' || ch === ')' || ch === '|' || ch === '[' || ch === ']' || ch === '\\'
    ) {
      parts.push(`\\${ch}`);
      i += 1;
    } else {
      parts.push(ch);
      i += 1;
    }
  }
  return parts.join('');
}

export function normalizeSearchSubPath(subPath?: string): string {
  if (!subPath) return '';
  const normalized = subPath
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^\/+/, '')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+|\/+$/g, '');
  return normalized === '.' ? '' : normalized;
}

export function globToRegExp(globPattern: string): RegExp {
  const cached = GLOB_REGEX_CACHE.get(globPattern);
  if (cached) return cached;

  const norm = globPattern.replace(/\\/g, '/').trim().replace(/^(?:\.\/)+/, '');
  const compiled = new RegExp(`^${compileGlobSegment(norm)}$`);
  if (GLOB_REGEX_CACHE.size >= MAX_GLOB_CACHE) {
    const oldest = GLOB_REGEX_CACHE.keys().next().value;
    if (oldest !== undefined) GLOB_REGEX_CACHE.delete(oldest);
  }
  GLOB_REGEX_CACHE.set(globPattern, compiled);
  return compiled;
}

export const PRODUCTION_CODEMODE_DTS = [
  'declare const tools: {',
  '  list_files(args?: { subPath?: string }): Promise<Array<{ path: string; sizeBytes: number }>>;',
  '  glob_files(args: { pattern: string; subPath?: string }): Promise<{ files: string[] }>;',
  '  grep_search(args: { query: string; isRegex?: boolean; subPath?: string; maxResults?: number }): Promise<{ matches: Array<{ path: string; line: number; text: string }>; truncated: boolean }>;',
  '  read_file(args: { path: string; offsetLine?: number; offsetByte?: number; limitLines?: number; withHashlines?: boolean }): Promise<{ ok: boolean; path: string; content: string; totalLines: number; startLine: number; truncated: boolean; nextOffsetLine?: number; nextOffsetByte?: number; readToken?: string }>;',
  '  write_file(args: { path: string; content: string; readToken?: string }): Promise<{ ok: boolean; path: string; bytesWritten: number }>;',
  '  edit_file(args: { path: string; oldText?: string; newText: string; startAnchor?: string; endAnchor?: string; readToken?: string }): Promise<{ ok: boolean; path: string }>;',
  '  web_fetch(args: { url: string; maxChars?: number }): Promise<{ ok: boolean; url: string; status?: number; content: string }>;',
  '  memory_read(args?: { target?: "MEMORY.md" | "USER.md" }): Promise<{ ok: boolean; entries: string[] }>;',
  '};',
].join('\n');

export function buildSearchToolSchemas(): WireToolSchema[] {
  return [
    {
      name: 'glob_files',
      description: 'Match workspace file paths using a glob pattern (e.g. "**/*.ts", "src/**/*.{ts,tsx}").',
      inputSchema: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Glob pattern to match relative file paths.' },
          subPath: { type: 'string', description: 'Optional relative subdirectory to scope the search.' },
        },
        required: ['pattern'],
      },
    },
    {
      name: 'grep_search',
      description: 'Search file contents across the workspace by plain substring or regular expression.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Substring or regex pattern to search for.' },
          isRegex: { type: 'boolean', description: 'Treat query as a regular expression when true.' },
          subPath: { type: 'string', description: 'Optional relative subdirectory scope.' },
          maxResults: { type: 'number', description: 'Maximum number of matching lines (default 50).' },
        },
        required: ['query'],
      },
    },
    {
      name: 'code_outline',
      description: 'Extract top-level symbols (functions, classes, interfaces, types, structs, traits) and line numbers from a workspace source file without reading the entire file.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative workspace file path to outline.' },
        },
        required: ['path'],
      },
    },
    {
      name: 'symbol_search',
      description: 'Search symbol declarations (functions, classes, types, interfaces, structs) across workspace source files by name.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Symbol name or substring to match.' },
          subPath: { type: 'string', description: 'Optional relative subdirectory scope.' },
          maxResults: { type: 'number', description: 'Maximum matching symbols (default 40).' },
        },
        required: ['query'],
      },
    },
  ];
}

export function buildToolSearchSchema(): WireToolSchema {
  return {
    name: 'tool_search',
    description: 'Search and dynamically activate deferred host/device/workflow tools by keyword (append-only, preserves prompt cache).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keyword matching deferred tool names or capabilities (e.g. "desktop", "phone", "skill", "todo").' },
      },
      required: ['query'],
    },
  };
}

export function buildExtendedDeviceAndStateSchemas(): WireToolSchema[] {
  return [
    {
      name: 'termux_exec',
      description: 'Execute a non-interactive command via Android Termux, Shizuku uid=2000 shell, or builtin shell.',
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Command line to execute (no interactive prompts or sleep loops).' },
          cwd: { type: 'string', description: 'Optional working directory.' },
          engine: { type: 'string', enum: ['termux', 'shizuku-shell', 'builtin-shell'], description: 'Target engine.' },
        },
        required: ['command'],
      },
    },
    {
      name: 'phone_screen_launch',
      description: 'Launch an Android app package on the main screen or an isolated Shizuku VirtualDisplay.',
      inputSchema: {
        type: 'object',
        properties: {
          packageName: { type: 'string', description: 'Android application package name.' },
          displayMode: { type: 'string', enum: ['main_screen', 'virtual_display'], description: 'Target surface.' },
        },
        required: ['packageName'],
      },
    },
    {
      name: 'phone_screen_observe',
      description: 'Observe the active Android display UI hierarchy, indexed interactive elements, and optional screenshot.',
      inputSchema: {
        type: 'object',
        properties: {
          displayId: { type: 'number', description: 'Optional display ID (0 for main screen, >0 for virtual display).' },
          includeScreenshot: { type: 'boolean', description: 'Whether to include a visual frame when supported.' },
        },
      },
    },
    {
      name: 'phone_screen_act',
      description: 'Execute batched UI actions (e.g. ["tap #3", "type \\"机械键盘\\"", "key enter"]); pauses at CashierHardFence.',
      inputSchema: {
        type: 'object',
        properties: {
          actions: { type: 'array', items: { type: 'string' }, description: 'Ordered UI action DSL commands.' },
          displayId: { type: 'number', description: 'Optional target display ID.' },
        },
        required: ['actions'],
      },
    },
    {
      name: 'android_media_control',
      description: 'Control Android MediaSession playback without touching or waking the screen.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['status', 'play_pause', 'next', 'previous', 'volume_up', 'volume_down'] },
        },
        required: ['action'],
      },
    },
    {
      name: 'desktop_inspect',
      description: 'Inspect Windows desktop top-level HWNDs, UIA accessibility nodes (@e1..@eN), or PrintWindow screenshots without stealing focus.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list_windows', 'inspect_uia', 'capture_window'] },
          hwnd: { type: 'string', description: 'Target window handle when action is inspect_uia or capture_window.' },
        },
        required: ['action'],
      },
    },
    {
      name: 'desktop_act',
      description: 'Actuate a safety-checked Windows desktop window via UIA Invoke/Value patterns, focus, click, or SendInput keys (blocks vaults/UAC/passwords).',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['focus_window', 'invoke_uia', 'set_value_uia', 'click_point', 'scroll_point', 'drag_point', 'send_keys'] },
          hwnd: { type: 'string', description: 'Target window handle (decimal string from desktop_inspect).' },
          refId: { type: 'string', description: 'UIA node ref from inspect_uia, e.g. "@e3".' },
          automationId: { type: 'string', description: 'Optional UIA AutomationId selector.' },
          name: { type: 'string', description: 'Optional UIA element Name selector.' },
          value: { type: 'string', description: 'Required for set_value_uia. Use an empty string only to clear the field.' },
          x: { type: 'number', description: 'Screen X coordinate inside hwnd for click_point, scroll_point, or drag_point.' },
          y: { type: 'number', description: 'Screen Y coordinate inside hwnd for click_point, scroll_point, or drag_point.' },
          toX: { type: 'number', description: 'Target screen X coordinate inside hwnd for drag_point.' },
          toY: { type: 'number', description: 'Target screen Y coordinate inside hwnd for drag_point.' },
          deltaY: { type: 'number', description: 'Vertical wheel notches for scroll_point (positive=up, negative=down).' },
          deltaX: { type: 'number', description: 'Horizontal wheel notches for scroll_point (positive=right, negative=left).' },
          button: { type: 'string', enum: ['left', 'right', 'double'], description: 'Mouse button for click_point.' },
          keys: { type: 'string', description: 'Required non-empty text or hotkey chord for send_keys.' },
          mode: { type: 'string', enum: ['text', 'hotkey'], description: 'send_keys mode (default text).' },
        },
        required: ['action', 'hwnd'],
      },
    },
    {
      name: 'todo_write',
      description: 'Update the structured session task checklist (`pending`, `in_progress`, `completed`).',
      inputSchema: {
        type: 'object',
        properties: {
          todos: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
              },
              required: ['id', 'title', 'status'],
            },
          },
        },
        required: ['todos'],
      },
    },
    {
      name: 'memory_manage',
      description: 'Read, add, patch, or remove bounded declarative notes in MEMORY.md (2200 chars) or USER.md (1375 chars).',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['read', 'add', 'patch', 'remove'] },
          target: { type: 'string', enum: ['MEMORY.md', 'USER.md'] },
          query: { type: 'string', description: 'Optional keyword filter for read.' },
          content: { type: 'string', description: 'Declarative fact to add or replacement text for patch.' },
          oldText: { type: 'string', description: 'Existing text snippet to match when patching or removing.' },
        },
        required: ['action', 'target'],
      },
    },
    {
      name: 'skill_view',
      description: 'Load the full Markdown playbook for an available skill by skillId. Files the playbook mentions are under the returned `directory`; read or run them with a shell command, since file tools only reach the workspace.',
      inputSchema: {
        type: 'object',
        properties: { skillId: { type: 'string', description: 'Skill identifier from <available_skills>.' } },
        required: ['skillId'],
      },
    },
    {
      name: 'skill_manage',
      description: 'List, create, patch, toggle, or delete reusable SKILL.md playbooks (scanned for safety).',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'create', 'patch', 'toggle', 'delete'] },
          id: { type: 'string' },
          name: { type: 'string' },
          category: { type: 'string', enum: ['mobile', 'code', 'desktop', 'devops', 'custom'] },
          summary: { type: 'string' },
          content: { type: 'string' },
          enabled: { type: 'boolean', description: 'Enable or disable the skill (used with toggle or patch).' },
          autoLoad: { type: 'boolean', description: 'Whether to auto-load full skill content in prompts.' },
          requiresTools: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional tool names required for this skill (pass [] on patch to clear).',
          },
        },
        required: ['action'],
      },
    },
    {
      name: 'web_fetch',
      description: 'Fetch an HTTP/HTTPS documentation or API URL and return bounded text content.',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'HTTP/HTTPS URL to fetch.' },
          maxChars: { type: 'number', description: 'Maximum characters to return (default 16000).' },
        },
        required: ['url'],
      },
    },
    {
      name: 'web_search',
      description: 'Search the public web for up-to-date documentation, issues, or facts and return ranked URLs and snippets.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query string.' },
          maxResults: { type: 'number', description: 'Maximum results to return (default 6, max 12).' },
        },
        required: ['query'],
      },
    },
    {
      name: 'delegate_subagent',
      description: 'Delegate an independent research or implementation subtask to a focused child Osmat subagent with isolated context.',
      inputSchema: {
        type: 'object',
        properties: {
          role: { type: 'string', description: 'Short specialist role label, e.g. "Codebase Researcher".' },
          task: { type: 'string', description: 'Clear task prompt and expected concise return format.' },
          readonly: { type: 'boolean', description: 'When true (default), subagent runs read-only and may execute in parallel.' },
          subPath: { type: 'string', description: 'Optional relative directory hint to focus the subagent.' },
        },
        required: ['role', 'task'],
      },
    },
  ];
}
