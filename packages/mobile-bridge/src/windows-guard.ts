import type {
  WindowsActionKind,
  WindowsDesktopEvaluation,
  WindowsWindowClass,
} from '@osmat/protocol';

export interface EvaluateWindowsDesktopActionParams {
  targetExe: string;
  windowClass: WindowsWindowClass;
  action: WindowsActionKind;
  deliveryPreference: 'auto' | 'background_post' | 'foreground';
  targetElevated?: boolean;
  isSelfProcessOrTerminal?: boolean;
  isPasswordField?: boolean;
}

export const FLOOR_JOB_ISOLATION_POLICY =
  'JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE (no BREAKAWAY_OK, windowsHide=true)' as const;

export const PROTECTED_VAULT_OR_UAC_EXECUTABLES = [
  'keepassxc.exe',
  'keepass.exe',
  'consent.exe',
  'logonui.exe',
  '1password.exe',
  'bitwarden.exe',
  'credentialuibroker.exe',
  'smartscreen.exe',
  'enpass.exe',
  'dashlane.exe',
  'nordpass.exe',
  'protonpass.exe',
  'roboform.exe',
  'keeper.exe',
  'bioiso.exe',
  'ngciso.exe',
  'pinentry.exe',
  'pinentry-w32.exe',
  'git-credential-manager.exe',
  'ssh-askpass.exe',
  'msmpeng.exe',
  'securityhealthui.exe',
  'securityhealthsystray.exe',
  'lsass.exe',
] as const;

export const SELF_OSMAT_BINARIES = [
  'osmat.exe',
  'osmat-desktop.exe',
  'osmat-win-driver.exe',
  'osmat-runner.exe',
  'agenthub-runner.exe',
] as const;

const PROTECTED_EXE_SET = new Set<string>(PROTECTED_VAULT_OR_UAC_EXECUTABLES);
const SELF_OSMAT_BINARY_SET = new Set<string>(SELF_OSMAT_BINARIES);

const SILENT_DROP_WINDOW_CLASSES = new Set<WindowsWindowClass>([
  'Chrome_WidgetWin_1',
  'WinUIDesktopWin32WindowClass',
  'HwndWrapper',
  'CASCADIA_HOSTING_WINDOW_CLASS',
]);

function normalizeExeBasename(targetExe: string): string {
  const trimmed = targetExe.trim().replace(/^["']+|["']+$/g, '').trim();
  if (!trimmed) return '';
  const parts = trimmed.split(/[\\/]/);
  const base = (parts.at(-1) ?? trimmed).trim().toLowerCase();
  if (!base || base === '.exe') return '';
  return base.endsWith('.exe') ? base : `${base}.exe`;
}

/**
 * Clean-room Win32 11-Stage Safety Gate & Non-Focus-Stealing TargetTraits Router.
 * Enforces fail-closed blocking on password vaults, UAC/system security surfaces,
 * SelfSet terminal/agent windows, unverified process identities, UIPI integrity mismatches,
 * and corrupt/dropped background PostMessageW calls before routing across L0 CDP, L1 UIA,
 * or L2 Two-Hop SendInput.
 */
export function evaluateWindowsDesktopAction(
  params: EvaluateWindowsDesktopActionParams,
): WindowsDesktopEvaluation {
  const exeBasename = normalizeExeBasename(params.targetExe);
  const auditLogPolicy: WindowsDesktopEvaluation['auditLogPolicy'] =
    Boolean(params.isPasswordField) || params.action === 'read_password'
      ? 'password_zero_hash_length_only'
      : 'length_and_sha256';

  if (
    PROTECTED_EXE_SET.has(exeBasename) ||
    params.windowClass === 'ProtectedVaultWindow'
  ) {
    return {
      allowed: false,
      blockedStage: 'Gate4_ProtectedVaultOrUac',
      selectedRoute: 'BLOCKED_FAIL_CLOSED',
      twoHopBarrierRequired: false,
      floorJobIsolation: FLOOR_JOB_ISOLATION_POLICY,
      auditLogPolicy,
      explanation:
        `Fail-closed at Gate 4: ${params.targetExe} (${params.windowClass}) is a protected credential vault, UAC Secure Desktop, or LSA logon surface.`,
    };
  }

  if (params.action === 'read_password') {
    return {
      allowed: false,
      blockedStage: 'Gate4_ProtectedVaultOrUac',
      selectedRoute: 'BLOCKED_FAIL_CLOSED',
      twoHopBarrierRequired: false,
      floorJobIsolation: FLOOR_JOB_ISOLATION_POLICY,
      auditLogPolicy: 'password_zero_hash_length_only',
      explanation:
        `Fail-closed at Gate 4: reading password field plaintext (${params.targetExe}) is unconditionally prohibited.`,
    };
  }

  if (params.isSelfProcessOrTerminal === true || SELF_OSMAT_BINARY_SET.has(exeBasename)) {
    return {
      allowed: false,
      blockedStage: 'Gate4_SelfSetPromptInjection',
      selectedRoute: 'BLOCKED_FAIL_CLOSED',
      twoHopBarrierRequired: false,
      floorJobIsolation: FLOOR_JOB_ISOLATION_POLICY,
      auditLogPolicy,
      explanation:
        `Fail-closed at Gate 4 SelfSet guard: ${params.targetExe} belongs to Osmat's own process tree or attached terminal, blocking recursive self-prompt injection.`,
    };
  }

  if (!exeBasename || exeBasename === 'unknown.exe') {
    return {
      allowed: false,
      blockedStage: 'Gate4_UnverifiedProcessIdentity',
      selectedRoute: 'BLOCKED_FAIL_CLOSED',
      twoHopBarrierRequired: false,
      floorJobIsolation: FLOOR_JOB_ISOLATION_POLICY,
      auditLogPolicy,
      explanation:
        `Fail-closed at Gate 4: unable to verify target executable (${params.targetExe.trim() || 'empty'}).`,
    };
  }

  if (params.targetElevated === true) {
    return {
      allowed: false,
      blockedStage: 'Gate5_UipiIntegrityMismatch',
      selectedRoute: 'BLOCKED_FAIL_CLOSED',
      twoHopBarrierRequired: false,
      floorJobIsolation: FLOOR_JOB_ISOLATION_POLICY,
      auditLogPolicy,
      explanation:
        `Fail-closed at Gate 5 UIPI check: ${params.targetExe} runs at High/System Integrity; Medium-Integrity desktop automation cannot cross Windows UIPI safely.`,
    };
  }

  if (
    params.deliveryPreference === 'background_post' &&
    params.action === 'modifier_chord'
  ) {
    return {
      allowed: false,
      blockedStage: 'Gate7_PostedChordCorruption',
      selectedRoute: 'BLOCKED_FAIL_CLOSED',
      twoHopBarrierRequired: false,
      floorJobIsolation: FLOOR_JOB_ISOLATION_POLICY,
      auditLogPolicy,
      explanation:
        'Fail-closed at Gate 7: Win32 PostMessageW does not update thread keyboard modifier state via GetKeyState, corrupting chords such as Ctrl+K into literal \'k\'.',
    };
  }

  if (
    params.deliveryPreference === 'background_post' &&
    SILENT_DROP_WINDOW_CLASSES.has(params.windowClass)
  ) {
    return {
      allowed: false,
      blockedStage: 'Gate7_SilentDropFramework',
      selectedRoute: 'BLOCKED_FAIL_CLOSED',
      twoHopBarrierRequired: false,
      floorJobIsolation: FLOOR_JOB_ISOLATION_POLICY,
      auditLogPolicy,
      explanation:
        `Fail-closed at Gate 7: ${params.windowClass} silently drops unfocused background PostMessageW input; use auto TargetTraits routing (L0 CDP / L1 UIA) or explicit L2 foreground delivery.`,
    };
  }

  if (params.deliveryPreference === 'foreground') {
    return {
      allowed: true,
      selectedRoute: 'L2_Foreground_TwoHopBarrier_SendInput',
      twoHopBarrierRequired: true,
      floorJobIsolation: FLOOR_JOB_ISOLATION_POLICY,
      auditLogPolicy,
      explanation:
        `Explicit foreground delivery on ${params.targetExe}: requires Two-Hop HWND/focus barrier (GetForegroundWindow + GetGUIThreadInfo) immediately before SendInput.`,
    };
  }

  if (params.windowClass === 'Chrome_WidgetWin_1') {
    return {
      allowed: true,
      selectedRoute: 'L0_CDP_DOM_Ref',
      twoHopBarrierRequired: false,
      floorJobIsolation: FLOOR_JOB_ISOLATION_POLICY,
      auditLogPolicy,
      explanation:
        `Non-focus-stealing L0 route for ${params.targetExe} (Chrome_WidgetWin_1): dispatches action '${params.action}' via DevTools DOM ref without moving physical cursor or focus.`,
    };
  }

  if (
    params.windowClass === 'WinUIDesktopWin32WindowClass' ||
    params.windowClass === 'HwndWrapper'
  ) {
    return {
      allowed: true,
      selectedRoute: 'L1_UIA_InvokePattern_PrintWindow',
      twoHopBarrierRequired: false,
      floorJobIsolation: FLOOR_JOB_ISOLATION_POLICY,
      auditLogPolicy,
      explanation:
        `Non-focus-stealing L1 route for ${params.targetExe} (${params.windowClass}): uses UI Automation InvokePattern/ValuePattern + PrintWindow PW_RENDERFULLCONTENT.`,
    };
  }

  if (params.windowClass === 'Win32ClassicDialog') {
    if (
      params.deliveryPreference === 'auto' &&
      (params.action === 'modifier_chord' || params.action === 'type_text')
    ) {
      return {
        allowed: true,
        selectedRoute: 'L2_Foreground_TwoHopBarrier_SendInput',
        twoHopBarrierRequired: true,
        floorJobIsolation: FLOOR_JOB_ISOLATION_POLICY,
        auditLogPolicy,
        explanation:
          `Classic Win32 '${params.action}' on ${params.targetExe} escalates to L2 Foreground Two-Hop Barrier + SendInput to preserve keyboard state integrity.`,
      };
    }

    return {
      allowed: true,
      selectedRoute: 'L1_UIA_InvokePattern_PrintWindow',
      twoHopBarrierRequired: false,
      floorJobIsolation: FLOOR_JOB_ISOLATION_POLICY,
      auditLogPolicy,
      explanation:
        `Non-focus-stealing L1 route for classic Win32 control '${params.action}' on ${params.targetExe} via UIA InvokePattern + PrintWindow.`,
    };
  }

  // Remaining class in 'auto': CASCADIA_HOSTING_WINDOW_CLASS (external non-SelfSet terminal)
  return {
    allowed: true,
    selectedRoute: 'L2_Foreground_TwoHopBarrier_SendInput',
    twoHopBarrierRequired: true,
    floorJobIsolation: FLOOR_JOB_ISOLATION_POLICY,
    auditLogPolicy,
    explanation:
      `External terminal (${params.windowClass}) requires L2 Foreground Two-Hop Barrier + SendInput because unfocused console hosting drops synthetic background messages.`,
  };
}
