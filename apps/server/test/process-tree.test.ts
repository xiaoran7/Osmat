import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { killProcessTreeSafe, resolveWindowsTaskkillPath } from '../src/process-tree.js';

afterEach(() => vi.restoreAllMocks());

it('prefers %SystemRoot%\\System32\\taskkill.exe when present and falls back to taskkill.exe', () => {
  expect(resolveWindowsTaskkillPath({ SystemRoot: 'D:\\Win' }, (p) => p === 'D:\\Win\\System32\\taskkill.exe')).toBe(
    'D:\\Win\\System32\\taskkill.exe',
  );
  expect(resolveWindowsTaskkillPath({}, (p) => p === 'C:\\Windows\\System32\\taskkill.exe')).toBe(
    'C:\\Windows\\System32\\taskkill.exe',
  );
  expect(resolveWindowsTaskkillPath({ SystemRoot: 'C:\\Windows' }, () => false)).toBe('taskkill.exe');
});

it('waits for the shell, child and grandchild to disappear before returning', async () => {
  const worker = `
    const child = require('node:child_process').spawn(process.execPath,
      ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    console.log(JSON.stringify([process.pid, child.pid]));
  `;
  const root = spawn(process.execPath, ['-e', `
    require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(worker)}], { stdio: 'inherit' });
  `], { detached: process.platform !== 'win32', windowsHide: true });
  try {
    const [data] = await once(root.stdout, 'data');
    const pids = [root.pid!, ...JSON.parse(String(data))];
    expect(pids).toHaveLength(3);
    for (const pid of pids) expect(process.kill(pid, 0)).toBe(true);
    await killProcessTreeSafe(root.pid!, root);
    for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
  } finally {
    if (root.exitCode === null && root.signalCode === null) await killProcessTreeSafe(root.pid!, root);
  }
});

it('propagates a denied POSIX group probe and reports a surviving group at the deadline', async () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: 'linux' });
  try {
    const kill = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 0) throw Object.assign(new Error('denied'), { code: pid < 0 ? 'EPERM' : 'ESRCH' });
      return true;
    });
    await expect(killProcessTreeSafe(123)).rejects.toMatchObject({ code: 'EPERM' });
    kill.mockImplementation((pid, signal) => {
      if (signal === 0 && pid > 0) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      return true;
    });
    vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValue(2501);
    await expect(killProcessTreeSafe(123)).rejects.toThrow(/Timed out/);
  } finally {
    Object.defineProperty(process, 'platform', originalPlatform);
  }
});
