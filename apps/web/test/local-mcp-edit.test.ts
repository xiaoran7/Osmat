import { describe, expect, it } from 'vitest';
import { buildLocalMcpEntry, editLocalMcpJson, type LocalMcpDraft } from '../src/state/localMcpEdit';

const FILE = JSON.stringify({ note: 'keep', mcpServers: { a: { command: 'node', env: { K: 'v' }, enabled: false }, b: { url: 'https://example.com/mcp' } } });
const edited = (...args: Parameters<typeof editLocalMcpJson>) => {
  const res = editLocalMcpJson(...args);
  if (!res.ok) throw new Error(res.message);
  return JSON.parse(res.content) as { note?: string; mcpServers: Record<string, unknown> };
};
const draft: LocalMcpDraft = { name: 'x', transport: 'stdio', command: ' npx ', args: '-y\n\nC:\\My Files\n', url: '', pairs: 'TOKEN=a=b\n' };

describe('editLocalMcpJson', () => {
  it('switches a server on and off without losing its settings or the rest of the file', () => {
    const on = edited(FILE, { type: 'toggle', name: 'a', enabled: true }, true);
    expect(on).toEqual({ note: 'keep', mcpServers: { a: { command: 'node', env: { K: 'v' } }, b: { url: 'https://example.com/mcp' } } });
    expect(edited(JSON.stringify(on), { type: 'toggle', name: 'a', enabled: false }, true).mcpServers.a).toEqual({ command: 'node', env: { K: 'v' }, disabled: true });
  });

  it('adds and removes one server', () => {
    expect(Object.keys(edited(FILE, { type: 'add', name: ' c ', entry: { command: 'node' } }, true).mcpServers)).toEqual(['a', 'b', 'c']);
    expect(Object.keys(edited(FILE, { type: 'remove', name: 'a' }, true).mcpServers)).toEqual(['b']);
  });

  it('handles a file that switches off a global server by name alone', () => {
    const file = JSON.stringify({ mcpServers: { off: { timeoutMs: 5000, disabled: true }, a: { command: 'node' } } });
    expect(edited(file, { type: 'toggle', name: 'a', enabled: false }, true).mcpServers).toEqual({ off: { timeoutMs: 5000, disabled: true }, a: { command: 'node', disabled: true } });
    expect(edited(file, { type: 'toggle', name: 'off', enabled: true }, true).mcpServers).toEqual({ a: { command: 'node' } });
    expect(edited(file, { type: 'remove', name: 'off' }, true).mcpServers).toEqual({ a: { command: 'node' } });
  });

  it('refuses a taken name, a missing server, an invalid entry and a broken file', () => {
    expect(editLocalMcpJson(FILE, { type: 'add', name: 'a', entry: { command: 'node' } }, true)).toMatchObject({ ok: false, message: expect.stringContaining('already exists') });
    expect(editLocalMcpJson(FILE, { type: 'remove', name: 'gone' }, true).ok).toBe(false);
    expect(editLocalMcpJson(FILE, { type: 'add', name: 'c', entry: { url: 'ftp://example.com' } }, true).ok).toBe(false);
    expect(editLocalMcpJson('{', { type: 'remove', name: 'a' }, true).ok).toBe(false);
  });
});

describe('buildLocalMcpEntry', () => {
  it('reads arguments, variables and headers line by line', () => {
    expect(buildLocalMcpEntry(draft, true)).toEqual({ ok: true, entry: { command: 'npx', args: ['-y', 'C:\\My Files'], env: { TOKEN: 'a=b' } } });
    expect(buildLocalMcpEntry({ ...draft, transport: 'http', url: 'https://example.com/mcp', pairs: 'Authorization: Bearer x:y' }, true))
      .toEqual({ ok: true, entry: { url: 'https://example.com/mcp', headers: { Authorization: 'Bearer x:y' } } });
  });

  it('names a malformed line without repeating it', () => {
    const res = buildLocalMcpEntry({ ...draft, pairs: 'A=1\nsk-secret' }, true);
    expect(res).toMatchObject({ ok: false, message: expect.stringContaining('line 2') });
    expect(JSON.stringify(res)).not.toContain('sk-secret');
  });
});
