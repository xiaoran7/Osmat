import { expect, it } from 'vitest';
import { runningActivity } from '../src/lib/turnActivity';

it('tracks the current foreground operation and clears at completion or a new turn', () => {
  const shell = { kind: 'tool', title: 'exec_command', command: 'git status', status: 'running' };
  expect(runningActivity([shell])).toBe('command');
  expect(runningActivity([{ ...shell, command: 'python3 check.py' }])).toBe('python');
  expect(runningActivity([{ name: 'apply_patch', status: 'running' }])).toBe('edit');
  expect(runningActivity([{ ...shell, status: 'completed' }])).toBeUndefined();
  expect(runningActivity([shell, { kind: 'user' }, { ...shell, background: true }])).toBeUndefined();
});
