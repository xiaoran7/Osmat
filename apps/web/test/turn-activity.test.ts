import { expect, it } from 'vitest';
import { foldRemoteEvents } from '../src/lib/agenthubRemoteFold';
import { runningActivity, toolActivity } from '../src/lib/turnActivity';

it('tracks the current foreground operation and clears at completion or a new turn', () => {
  const shell = { kind: 'tool', title: 'exec_command', command: 'git status', status: 'running' };
  expect(runningActivity([shell])).toBe('git');
  expect(runningActivity([{ ...shell, command: 'python3 check.py' }])).toBe('python');
  expect(runningActivity([{ name: 'apply_patch', status: 'running' }])).toBe('edit');
  expect(runningActivity([{ ...shell, status: 'completed' }])).toBeUndefined();
  expect(runningActivity([shell, { kind: 'user' }, { ...shell, background: true }])).toBeUndefined();
});

it('identifies executables in local previews, remote JSON and paths without treating filenames as tools', () => {
  expect(toolActivity({ name: 'Bash', summary: 'echo ok' })).toBe('bash');
  expect(toolActivity({ title: 'exec_command', command: '{"cmd":"python3.12 -V"}' })).toBe('python');
  expect(toolActivity({ name: 'shell', summary: 'C:\\bin\\pwsh.exe -NoProfile' })).toBe('powershell');
  expect(toolActivity({ name: 'shell', summary: 'npm install' })).toBe('package');
  expect(toolActivity({ name: 'read_file', summary: 'git' })).toBe('read');
  expect(toolActivity({ name: 'mcp__figma__read' })).toBe('tool:FI');
  expect(toolActivity({ name: 'mcp__figma__read', summary: 'git status' })).toBe('tool:FI');
  expect(toolActivity({ title: 'Bash: rg README' })).toBe('search');
  expect(toolActivity({ name: 'exec_command', command: 'constructor' })).toBe('command');
});

it.each([
  [`/bin/bash -lc 'rg -n "query" apps/web'`, 'search'],
  ['bash -c "cd /repo && git diff --stat"', 'git'],
  ['cmd.exe /d /s /c "npm run build"', 'build'],
  ['"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -Command "Get-Content README.md"', 'read'],
  ['powershell.exe -NoLogo -NonInteractive -Command "Set-Location src; Select-String hello *.ts"', 'search'],
  ['pwsh -c "Set-Content hello.txt text"', 'edit'],
  ['env NODE_ENV=test npm --workspace @osmat/web run test:unit', 'test'],
  ['python3.12 -m pytest', 'test'],
  ['bash -lc "npx vitest run"', 'test'],
  [`bash -lc 'curl -s https://example.com'`, 'web'],
  ['bash -lc "echo git test"', 'bash'],
  ['bash -lc "python app.py"', 'python'],
  ['bash -lc "adb devices"', 'android'],
])('identifies the operation inside %s for native and remote calls', (command, expected) => {
  expect(toolActivity({ name: 'exec_shell', summary: command })).toBe(expected);
  expect(toolActivity({ title: '命令执行', command: JSON.stringify({ cmd: command }) })).toBe(expected);
});

it('only reports current foreground work or a visible answer, never background output or hidden thoughts', () => {
  const tool = { kind: 'tool', title: 'Bash', command: 'git diff', turnId: 'previous', status: 'running' };
  const assistant = { kind: 'assistant', text: 'Visible response', turnId: 'current' };
  expect(runningActivity([tool], 'current')).toBeUndefined();
  expect(runningActivity([tool, assistant], 'current')).toBe('reply');
  expect(runningActivity([assistant], 'next')).toBeUndefined();
  expect(runningActivity([{ ...assistant, phase: 'commentary' }])).toBeUndefined();
  expect(runningActivity([{ ...assistant, text: '<thinking>working' }])).toBeUndefined();
  expect(runningActivity([{ ...tool, output: 'Process running with session ID 15' }])).toBeUndefined();
  expect(runningActivity([{ ...tool, background: false, output: 'Process running with session ID 15' }])).toBe('git');
  expect(runningActivity([tool, { ...tool, command: 'rg word', background: true }])).toBe('git');
});

it('tracks the command in a folded workstation turn until the matching completion', () => {
  const event = (cursor: number, kind: string) => ({
    cursor, runner_id: 'runner',
    payload: { event: { kind, binding: { hub_session_id: 'session' }, raw: { params: {
      turnId: 'turn-1', item: { id: 'call-1', type: 'commandExecution', command: `/bin/bash -lc 'npm test'` },
    } } } },
  });
  const events = [event(1, 'item/started')];
  expect(runningActivity(foldRemoteEvents(events, 'session').items, 'turn-1')).toBe('test');
  events.push(event(2, 'item/completed'));
  expect(runningActivity(foldRemoteEvents(events, 'session').items, 'turn-1')).toBeUndefined();
});
