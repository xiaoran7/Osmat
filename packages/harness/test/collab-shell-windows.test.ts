/**
 * Regression tests for unified Windows interpreter & PowerShell prefix-flag guard (`collab-shell-windows.ts`).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import { detectDestructiveGitCommand } from '../src/collab-guards.js';
import { OPAQUE_INTERPRETER_RULES, isOpaqueInterpreterRule } from '../src/collab-shell-windows.js';

const AUTH_SCOPE = { allowGlobs: ['src/auth.ts'] };
const B64_PAYLOAD = 'UwBlAHQALQBDAG8AbgB0AGUAbgB0ACAAcwByAGMALwBvAHQAaABlAHIALgB0AHMAIAAiAHAAdwBuACIA';

describe('Windows interpreter & PowerShell prefix-flag guard', () => {
  it('blocks all 10 PowerShell abbreviation, colon-attached, and slash-prefix flag variants across all 3 modes', () => {
    const variants = [
      `powershell -en ${B64_PAYLOAD}`,
      `powershell -enco ${B64_PAYLOAD}`,
      `powershell -encoded ${B64_PAYLOAD}`,
      `pwsh -en ${B64_PAYLOAD}`,
      `powershell -enc:${B64_PAYLOAD}`,
      `powershell /EncodedCommand ${B64_PAYLOAD}`,
      'powershell -fi scripts/mutate.ps1',
      'powershell -fil scripts/mutate.ps1',
      'powershell -File:mutate.ps1',
      'powershell /File scripts/mutate.ps1',
    ];

    for (const cmd of variants) {
      const readonlyRes = detectDestructiveGitCommand(cmd, 'readonly');
      expect(readonlyRes.blocked, `readonly: ${cmd}`).toBe(true);
      expect(readonlyRes.code, `readonly: ${cmd}`).toBe('READONLY_MODE');

      const scopedRes = detectDestructiveGitCommand(cmd, 'scoped_shared', AUTH_SCOPE);
      expect(scopedRes.blocked, `scoped_shared: ${cmd}`).toBe(true);
      expect(scopedRes.code, `scoped_shared: ${cmd}`).toBe('OUT_OF_SCOPE');

      const worktreeRes = detectDestructiveGitCommand(cmd, 'isolated_worktree');
      expect(worktreeRes.blocked, `isolated_worktree: ${cmd}`).toBe(true);
      expect(worktreeRes.code, `isolated_worktree: ${cmd}`).toBe('DESTRUCTIVE_GIT_BLOCKED');
    }
  });

  it('blocks all 8 Windows dynamic and opaque interpreter invocations in isolated_worktree mode', () => {
    const bypassCommands = [
      `powershell -EncodedCommand ${B64_PAYLOAD}`,
      `pwsh -enc ${B64_PAYLOAD}`,
      'powershell -File scripts/mutate.ps1',
      'powershell -Command $CMD',
      'iex $CMD',
      'Invoke-Expression $CMD',
      'Start-Process git -ArgumentList "push"',
      'cmd /c %CMD%',
    ];

    for (const cmd of bypassCommands) {
      const res = detectDestructiveGitCommand(cmd, 'isolated_worktree');
      expect(res.blocked, cmd).toBe(true);
      expect(res.code, cmd).toBe('DESTRUCTIVE_GIT_BLOCKED');
    }

    // Aliases and additional opaque forms also fail closed in isolated_worktree
    for (const cmd of [
      'saps git -ArgumentList "push"',
      'start git push',
      `pwsh -EncodedArguments ${B64_PAYLOAD}`,
      `pwsh -ea:${B64_PAYLOAD}`,
      'powershell -Command:$CMD',
      'powershell -Command -',
      'cmd /c "%CMD%"',
      'powershell -NoProfile -Command "iex $CMD"',
    ]) {
      const res = detectDestructiveGitCommand(cmd, 'isolated_worktree');
      expect(res.blocked, cmd).toBe(true);
      expect(res.code, cmd).toBe('DESTRUCTIVE_GIT_BLOCKED');
    }
  });

  it('fails closed on unrecognized, ambiguous, or malformed PowerShell CLI switches across all 3 modes', () => {
    const invalidSwitchCommands = [
      'powershell -UnknownFlag "Get-Content src/auth.ts"',
      'pwsh /BogusSwitch "Get-Content src/auth.ts"',
      'powershell -co "Get-Content src/auth.ts"',
      'powershell -no "Get-Content src/auth.ts"',
      'powershell -s "Get-Content src/auth.ts"',
      'powershell -in "Get-Content src/auth.ts"',
      'powershell -NoProfile:true -Command "Get-Content src/auth.ts"',
      'powershell -ExecutionPolicy',
      'powershell -ExecutionPolicy: -Command "Get-Content src/auth.ts"',
      'powershell -Command:',
      'powershell -',
    ];

    for (const cmd of invalidSwitchCommands) {
      const readonlyRes = detectDestructiveGitCommand(cmd, 'readonly');
      expect(readonlyRes.blocked, `readonly: ${cmd}`).toBe(true);
      expect(readonlyRes.code, `readonly: ${cmd}`).toBe('READONLY_MODE');

      const scopedRes = detectDestructiveGitCommand(cmd, 'scoped_shared', AUTH_SCOPE);
      expect(scopedRes.blocked, `scoped_shared: ${cmd}`).toBe(true);
      expect(scopedRes.code, `scoped_shared: ${cmd}`).toBe('OUT_OF_SCOPE');

      const worktreeRes = detectDestructiveGitCommand(cmd, 'isolated_worktree');
      expect(worktreeRes.blocked, `isolated_worktree: ${cmd}`).toBe(true);
      expect(worktreeRes.code, `isolated_worktree: ${cmd}`).toBe('DESTRUCTIVE_GIT_BLOCKED');
    }
  });

  it('extracts and recursively inspects -Command:<script> and /Command forms', () => {
    // Out-of-scope mutation via -Command: and /Command is blocked
    for (const cmd of [
      'powershell -Command:"Set-Content src/other.ts bad"',
      'powershell /Command "Set-Content src/other.ts bad"',
      'pwsh -c:"Remove-Item src/other.ts"',
      'powershell -NoProfile -ExecutionPolicy:Bypass -Com "Out-File src/other.ts"',
    ]) {
      const readonlyRes = detectDestructiveGitCommand(cmd, 'readonly');
      expect(readonlyRes.blocked, `readonly: ${cmd}`).toBe(true);
      expect(readonlyRes.code, `readonly: ${cmd}`).toBe('READONLY_MODE');

      const scopedRes = detectDestructiveGitCommand(cmd, 'scoped_shared', AUTH_SCOPE);
      expect(scopedRes.blocked, `scoped_shared: ${cmd}`).toBe(true);
      expect(scopedRes.code, `scoped_shared: ${cmd}`).toBe('OUT_OF_SCOPE');
    }

    // Destructive git inside /Command or -Command: is caught in isolated_worktree
    for (const cmd of [
      'powershell /Command "git push origin main"',
      'powershell -Command:"git push --force"',
    ]) {
      const res = detectDestructiveGitCommand(cmd, 'isolated_worktree');
      expect(res.blocked, cmd).toBe(true);
      expect(res.code, cmd).toBe('DESTRUCTIVE_GIT_BLOCKED');
    }
  });

  it('preserves safe static PowerShell and CMD commands', () => {
    for (const cmd of [
      'powershell -NoProfile -Command "Get-Content src/auth.ts"',
      'powershell /NoProfile /Command "Get-Content src/auth.ts"',
      'powershell -ExecutionPolicy:Bypass -Command:"Get-Content src/auth.ts"',
      'powershell -nop -ep Bypass -c "Get-Content src/auth.ts"',
      'cmd /c "dir src"',
    ]) {
      expect(detectDestructiveGitCommand(cmd, 'readonly').blocked, `readonly: ${cmd}`).toBe(false);
      expect(detectDestructiveGitCommand(cmd, 'scoped_shared', AUTH_SCOPE).blocked, `scoped_shared: ${cmd}`).toBe(false);
      expect(detectDestructiveGitCommand(cmd, 'isolated_worktree').blocked, `isolated_worktree: ${cmd}`).toBe(false);
    }

    for (const cmd of [
      'powershell -Command "Set-Content src/auth.ts ok"',
      'powershell -Command:"Set-Content src/auth.ts ok"',
      'powershell /Command "Set-Content src/auth.ts ok"',
    ]) {
      expect(detectDestructiveGitCommand(cmd, 'scoped_shared', AUTH_SCOPE).blocked, `scoped_shared: ${cmd}`).toBe(false);
      expect(detectDestructiveGitCommand(cmd, 'isolated_worktree').blocked, `isolated_worktree: ${cmd}`).toBe(false);
    }
  });

  it('exports a unified OPAQUE_INTERPRETER_RULES classifier covering Unix and Windows rules', () => {
    for (const rule of [
      'inline_shell',
      'inline_eval',
      'inline_trap',
      'inline_powershell_encoded',
      'inline_powershell_file',
      'inline_powershell',
      'inline_cmd',
      'ps_iex',
      'ps_invoke-expression',
      'ps_start-process',
      'ps_saps',
      'ps_start',
    ]) {
      expect(OPAQUE_INTERPRETER_RULES.has(rule), rule).toBe(true);
      expect(isOpaqueInterpreterRule(rule), rule).toBe(true);
    }
    expect(isOpaqueInterpreterRule('ps_set-content')).toBe(false);
    expect(isOpaqueInterpreterRule('shell_rm')).toBe(false);
  });

  it('blocks compact cmd /c, /k, and /r bypass forms while preserving safe static invocations', () => {
    const allowedScope = { allowGlobs: ['allowed/**'] };

    for (const cmd of [
      'cmd /cdel protected/secret.txt',
      'cmd /k"echo x > protected/out.txt"',
      'cmd /r"del protected/secret.txt"',
      'cmd /C"del protected/secret.txt"',
      'cmd /c%CMD%',
      'cmd /c"%CMD%"',
    ]) {
      const readonlyRes = detectDestructiveGitCommand(cmd, 'readonly');
      expect(readonlyRes.blocked, `readonly: ${cmd}`).toBe(true);
      expect(readonlyRes.code, `readonly: ${cmd}`).toBe('READONLY_MODE');

      const scopedRes = detectDestructiveGitCommand(cmd, 'scoped_shared', allowedScope);
      expect(scopedRes.blocked, `scoped_shared: ${cmd}`).toBe(true);
      expect(scopedRes.code, `scoped_shared: ${cmd}`).toBe('OUT_OF_SCOPE');
    }

    for (const cmd of ['cmd /c"git push --force"', 'cmd /k"git push origin main"', 'cmd /c%CMD%', 'cmd /c"%CMD%"']) {
      const worktreeRes = detectDestructiveGitCommand(cmd, 'isolated_worktree');
      expect(worktreeRes.blocked, `isolated_worktree: ${cmd}`).toBe(true);
      expect(worktreeRes.code, `isolated_worktree: ${cmd}`).toBe('DESTRUCTIVE_GIT_BLOCKED');
    }

    for (const cmd of ['cmd /c"dir src"', 'cmd /c"git status"']) {
      expect(detectDestructiveGitCommand(cmd, 'readonly').blocked, `readonly: ${cmd}`).toBe(false);
      expect(detectDestructiveGitCommand(cmd, 'scoped_shared', allowedScope).blocked, `scoped_shared: ${cmd}`).toBe(false);
      expect(detectDestructiveGitCommand(cmd, 'isolated_worktree').blocked, `isolated_worktree: ${cmd}`).toBe(false);
    }
  });

  it('blocks abbreviated PowerShell file-output and path flags without misclassifying safe flags', () => {
    const allowedScope = { allowGlobs: ['allowed/**'] };

    for (const cmd of [
      'iwr https://example.com -OutF protected/out.txt',
      'irm https://example.com -OutF:protected/out.txt',
      'Invoke-WebRequest https://example.com -outfi protected/out.txt',
      'Tee-Object -Variable v -File:protected/out.txt',
      'Tee-Object -Var v -f protected/out.txt',
      'Out-File -File:protected/out.txt',
      'Set-Content -Lit protected/out.txt "data"',
      'rm -Lit protected/out.txt',
      'cp allowed/a.txt -Dest protected/b.txt',
      'mv allowed/a.txt -Dest:protected/b.txt',
      'Expand-Archive allowed/a.zip -DestP protected/dir',
      'Rename-Item allowed/a.txt -New ../protected/b.txt',
    ]) {
      const readonlyRes = detectDestructiveGitCommand(cmd, 'readonly');
      expect(readonlyRes.blocked, `readonly: ${cmd}`).toBe(true);
      expect(readonlyRes.code, `readonly: ${cmd}`).toBe('READONLY_MODE');

      const scopedRes = detectDestructiveGitCommand(cmd, 'scoped_shared', allowedScope);
      expect(scopedRes.blocked, `scoped_shared: ${cmd}`).toBe(true);
      expect(scopedRes.code, `scoped_shared: ${cmd}`).toBe('OUT_OF_SCOPE');
    }

    for (const cmd of ['iwr https://example.com -UseBasicParsing', 'Tee-Object -Variable v', 'Tee-Object -Var v']) {
      expect(detectDestructiveGitCommand(cmd, 'readonly').blocked, `readonly: ${cmd}`).toBe(false);
      expect(detectDestructiveGitCommand(cmd, 'scoped_shared', allowedScope).blocked, `scoped_shared: ${cmd}`).toBe(false);
    }

    for (const cmd of ['Remove-Item -Force src/auth.ts', 'Remove-Item -Filter *.log src/auth.ts']) {
      expect(detectDestructiveGitCommand(cmd, 'scoped_shared', AUTH_SCOPE).blocked, `scoped_shared: ${cmd}`).toBe(false);
    }
  });

  it('validates robocopy source and destination on /MOV and /MOVE while allowing in-scope /E copies', () => {
    const allowedScope = { allowGlobs: ['allowed/**'] };

    for (const cmd of [
      'robocopy protected allowed/sub /MOV',
      'robocopy protected allowed/sub /MOVE',
      'robocopy protected allowed/sub /mov /E',
      'robocopy /MOVE protected allowed/sub',
    ]) {
      const readonlyRes = detectDestructiveGitCommand(cmd, 'readonly');
      expect(readonlyRes.blocked, `readonly: ${cmd}`).toBe(true);
      expect(readonlyRes.code, `readonly: ${cmd}`).toBe('READONLY_MODE');

      const scopedRes = detectDestructiveGitCommand(cmd, 'scoped_shared', allowedScope);
      expect(scopedRes.blocked, `scoped_shared: ${cmd}`).toBe(true);
      expect(scopedRes.code, `scoped_shared: ${cmd}`).toBe('OUT_OF_SCOPE');
    }

    expect(detectDestructiveGitCommand('robocopy protected allowed/sub /E', 'scoped_shared', allowedScope).blocked).toBe(false);
    expect(detectDestructiveGitCommand('robocopy allowed/src allowed/sub /MOV', 'scoped_shared', allowedScope).blocked).toBe(false);
    expect(detectDestructiveGitCommand('robocopy protected allowed/sub /E', 'readonly').code).toBe('READONLY_MODE');
  });

  it('blocks opaque Windows interpreters and bare Windows shells inside find -exec while allowing static reads', () => {
    for (const cmd of [
      `find . -exec powershell -EncodedCommand ${B64_PAYLOAD} \\;`,
      'find . -exec pwsh -File scripts/run.ps1 \\;',
      'find . -exec cmd /c %CMD% \\;',
      'find . -exec Start-Process git -ArgumentList push \\;',
    ]) {
      const worktreeRes = detectDestructiveGitCommand(cmd, 'isolated_worktree');
      expect(worktreeRes.blocked, `isolated_worktree: ${cmd}`).toBe(true);
      expect(worktreeRes.code, `isolated_worktree: ${cmd}`).toBe('DESTRUCTIVE_GIT_BLOCKED');

      const readonlyRes = detectDestructiveGitCommand(cmd, 'readonly');
      expect(readonlyRes.blocked, `readonly: ${cmd}`).toBe(true);
      expect(readonlyRes.code, `readonly: ${cmd}`).toBe('READONLY_MODE');

      const scopedRes = detectDestructiveGitCommand(cmd, 'scoped_shared', AUTH_SCOPE);
      expect(scopedRes.blocked, `scoped_shared: ${cmd}`).toBe(true);
      expect(scopedRes.code, `scoped_shared: ${cmd}`).toBe('OUT_OF_SCOPE');
    }

    for (const cmd of ['find . -exec cmd \\;', 'find . -exec powershell \\;', 'find . -exec pwsh \\;']) {
      for (const mode of ['readonly', 'scoped_shared', 'isolated_worktree'] as const) {
        const res = detectDestructiveGitCommand(cmd, mode, mode === 'scoped_shared' ? AUTH_SCOPE : undefined);
        expect(res.blocked, `${mode}: ${cmd}`).toBe(true);
        expect(res.code, `${mode}: ${cmd}`).toBe('DESTRUCTIVE_GIT_BLOCKED');
      }
    }

    const safeFind = 'find . -exec powershell -Command "Get-Content src/auth.ts" \\;';
    expect(detectDestructiveGitCommand(safeFind, 'readonly').blocked).toBe(false);
    expect(detectDestructiveGitCommand(safeFind, 'scoped_shared', AUTH_SCOPE).blocked).toBe(false);
    expect(detectDestructiveGitCommand(safeFind, 'isolated_worktree').blocked).toBe(false);
  });
});
