/**
 * Windows PowerShell & CMD Mutation Guard Helper (`collab-shell-windows.ts`).
 * - Pure isomorphic TS (zero `node:*` or DOM imports)
 * - Unwraps `powershell` / `pwsh` / `cmd` nested invocations and extracts mutating targets
 * - Detects PowerShell file-mutating cmdlets/aliases, CMD file mutators, and .NET IO calls
 * Author: Tanner
 */

export interface ShellToken {
  value: string;
  quoted: boolean;
  dynamic: boolean;
  hasGlob: boolean;
}

export interface MutationExtraction {
  mutating: boolean;
  rule: string;
  targets: ShellToken[];
  unparseable?: string;
  nestedScript?: string;
  cwdPrefix?: string;
  cwdTokens?: ShellToken[];
}

const NO_MUTATION: MutationExtraction = { mutating: false, rule: '', targets: [] };

const PS_SINGLE_TARGET_WRITERS = new Set([
  'set-content',
  'sc',
  'add-content',
  'ac',
  'clear-content',
  'clc',
  'out-file',
  'export-csv',
  'export-clixml',
  'set-item',
  'si',
  'clear-item',
  'cli',
  'set-itemproperty',
  'sp',
  'clear-itemproperty',
  'clp',
  'new-itemproperty',
  'remove-itemproperty',
  'rename-itemproperty',
]);

const PS_VALUE_FLAGS = new Set([
  '-value',
  '-encoding',
  '-delimiter',
  '-width',
  '-itemtype',
  '-type',
  '-filter',
  '-include',
  '-exclude',
  '-erroraction',
  '-ea',
  '-warningaction',
  '-wa',
  '-informationaction',
  '-credential',
  '-stream',
  '-tail',
  '-totalcount',
  '-head',
  '-readcount',
  '-depth',
  '-compressionlevel',
  '-method',
  '-uri',
  '-headers',
  '-body',
  '-contenttype',
  '-timeoutsec',
  '-workingdirectory',
  '-argumentlist',
  '-variable',
]);

export const OPAQUE_INTERPRETER_RULES: ReadonlySet<string> = new Set([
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
]);

export function isOpaqueInterpreterRule(rule: string): boolean {
  return OPAQUE_INTERPRETER_RULES.has(rule);
}

type PsExecSwitchKind = 'encoded' | 'file' | 'command' | 'no_value' | 'value';

interface PsExecSwitchSpec {
  readonly name: string;
  readonly kind: PsExecSwitchKind;
  readonly aliases?: readonly string[];
}

const PS_EXEC_SWITCHES: readonly PsExecSwitchSpec[] = [
  { name: 'encodedcommand', kind: 'encoded', aliases: ['e', 'ec', 'enc'] },
  { name: 'encodedarguments', kind: 'encoded', aliases: ['ea'] },
  { name: 'file', kind: 'file', aliases: ['f'] },
  { name: 'command', kind: 'command', aliases: ['c'] },
  { name: 'noprofile', kind: 'no_value', aliases: ['nop'] },
  { name: 'nologo', kind: 'no_value', aliases: ['nol'] },
  { name: 'noninteractive', kind: 'no_value', aliases: ['noni'] },
  { name: 'noexit', kind: 'no_value', aliases: ['noe'] },
  { name: 'sta', kind: 'no_value' },
  { name: 'mta', kind: 'no_value' },
  { name: 'login', kind: 'no_value', aliases: ['l'] },
  { name: 'interactive', kind: 'no_value', aliases: ['i'] },
  { name: 'importsystemmodules', kind: 'no_value' },
  { name: 'help', kind: 'no_value', aliases: ['?', 'h'] },
  { name: 'executionpolicy', kind: 'value', aliases: ['ep'] },
  { name: 'windowstyle', kind: 'value', aliases: ['w'] },
  { name: 'inputformat', kind: 'value', aliases: ['if'] },
  { name: 'outputformat', kind: 'value', aliases: ['of'] },
  { name: 'version', kind: 'value', aliases: ['v'] },
  { name: 'configurationname', kind: 'value' },
  { name: 'settingsfile', kind: 'value' },
  { name: 'workingdirectory', kind: 'value', aliases: ['wd'] },
];

const PS_EXEC_EXACT_SWITCHES: ReadonlyMap<string, PsExecSwitchKind> = new Map(
  PS_EXEC_SWITCHES.flatMap((spec) => [
    [spec.name, spec.kind] as const,
    ...(spec.aliases ?? []).map((alias) => [alias, spec.kind] as const),
  ]),
);

function resolvePowerShellSwitch(key: string): PsExecSwitchKind | 'ambiguous' | 'unknown' {
  if (!key) return 'unknown';
  const exact = PS_EXEC_EXACT_SWITCHES.get(key);
  if (exact) return exact;
  const matches = PS_EXEC_SWITCHES.filter((spec) => spec.name.startsWith(key));
  if (matches.length === 0) return 'unknown';
  if (matches.length === 1) return matches[0]!.kind;
  if (matches.every((spec) => spec.kind === 'encoded')) return 'encoded';
  return 'ambiguous';
}

const DOTNET_IO_MUTATION_RE =
  /\[(?:system\.)?io\.(?:file|directory|fileinfo|directoryinfo|streamwriter|filestream)\]::(?:writealltext|writealllines|writeallbytes|appendalltext|appendalllines|create|createtext|delete|move|copy|replace|openwrite|createdirectory|setattributes|setcreationtime|setlastwritetime|new)\b/i;

const DOTNET_IO_WRITER_TYPE_RE = /^(?:system\.)?io\.(?:streamwriter|filestream|fileinfo|directoryinfo)$/i;
const CMD_SWITCH_RE = /^\/(?:[a-z](?::[^\s]*)?|-[a-z])$/i;
const ROBOCOPY_SWITCH_RE = /^\/[a-z0-9][a-z0-9+-]*(?::[^\s]*)?$/i;
const WINDOWS_ENV_VAR_RE = /%[^%\s]+%/;

function makeWinMutation(rule: string, targets: ShellToken[], unparseable?: string): MutationExtraction {
  return {
    mutating: true,
    rule,
    targets,
    ...(unparseable ? { unparseable } : {}),
  };
}

function joinWinRel(prefix: string, target: string): string {
  const p = prefix.trim().replaceAll('\\', '/').replace(/\/+$/, '');
  const t = target.trim().replaceAll('\\', '/');
  if (!p) return t;
  if (!t || t.startsWith('/') || /^[a-z]:/i.test(t)) return t;
  return `${p}/${t}`;
}

function resolveRenameSibling(src: ShellToken, newName: ShellToken): ShellToken {
  const normNew = newName.value.trim().replaceAll('\\', '/');
  if (!normNew || normNew.includes('/') || /^[a-z]:/i.test(normNew)) return newName;
  const normSrc = src.value.trim().replaceAll('\\', '/');
  const lastSlash = normSrc.lastIndexOf('/');
  if (lastSlash < 0) return newName;
  return {
    ...newName,
    value: `${normSrc.slice(0, lastSlash)}/${normNew}`,
  };
}

function splitCommaTargets(tokens: readonly ShellToken[]): ShellToken[] {
  const out: ShellToken[] = [];
  for (const tok of tokens) {
    if (!tok.quoted && tok.value.includes(',')) {
      for (const part of tok.value.split(',')) {
        const trimmed = part.trim();
        if (trimmed) {
          out.push({
            value: trimmed,
            quoted: false,
            dynamic: tok.dynamic || WINDOWS_ENV_VAR_RE.test(trimmed),
            hasGlob: tok.hasGlob || /[*?[]/.test(trimmed),
          });
        }
      }
    } else {
      out.push(tok);
    }
  }
  return out;
}

function joinTokensAsScript(tokens: readonly ShellToken[]): string {
  return tokens
    .map((t) => {
      if (!t.quoted && !/[\s;|&<>()"']/.test(t.value)) return t.value;
      if (!t.dynamic && !t.value.includes("'")) return `'${t.value}'`;
      return `"${t.value.replaceAll('"', '\\"')}"`;
    })
    .join(' ');
}

interface ParsedPsArgs {
  pos: ShellToken[];
  paths: ShellToken[];
  destination?: ShellToken;
  newName?: ShellToken;
  name?: ShellToken;
  outFile?: ShellToken;
  hasOutFileFlag: boolean;
  hasVariableFlag: boolean;
}

function matchesPsParamPrefix(rawKey: string, full: string, minLen: number): boolean {
  return rawKey.length >= minLen && full.startsWith(rawKey);
}

function parsePowerShellArgs(args: readonly ShellToken[], allowShortFilePath = false): ParsedPsArgs {
  const pos: ShellToken[] = [];
  const paths: ShellToken[] = [];
  let destination: ShellToken | undefined;
  let newName: ShellToken | undefined;
  let name: ShellToken | undefined;
  let outFile: ShellToken | undefined;
  let hasOutFileFlag = false;
  let hasVariableFlag = false;
  let endOpts = false;

  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!;
    const v = tok.value;
    if (!endOpts && v === '--') {
      endOpts = true;
      continue;
    }
    if (!endOpts && !tok.quoted && v.startsWith('-') && v.length > 1) {
      const sepIdx = v.search(/[:=]/);
      const rawKey = (sepIdx >= 0 ? v.slice(0, sepIdx) : v).toLowerCase();
      const inlineVal = sepIdx >= 0 ? v.slice(sepIdx + 1) : undefined;
      const takeVal = (): ShellToken | undefined => {
        if (inlineVal !== undefined) {
          return {
            value: inlineVal,
            quoted: false,
            dynamic: tok.dynamic || inlineVal.includes('$') || WINDOWS_ENV_VAR_RE.test(inlineVal),
            hasGlob: /[*?[]/.test(inlineVal),
          };
        }
        return i + 1 < args.length ? args[++i]! : undefined;
      };

      if (
        rawKey === '-path' ||
        matchesPsParamPrefix(rawKey, '-literalpath', 4) ||
        matchesPsParamPrefix(rawKey, '-filepath', allowShortFilePath ? 2 : 5)
      ) {
        const val = takeVal();
        if (val) paths.push(val);
        continue;
      }
      if (matchesPsParamPrefix(rawKey, '-destinationpath', 5)) {
        destination = takeVal();
        continue;
      }
      if (matchesPsParamPrefix(rawKey, '-newname', 4)) {
        newName = takeVal();
        continue;
      }
      if (rawKey === '-name') {
        name = takeVal();
        continue;
      }
      if (matchesPsParamPrefix(rawKey, '-outfile', 5)) {
        hasOutFileFlag = true;
        outFile = takeVal();
        continue;
      }
      if (matchesPsParamPrefix(rawKey, '-variable', 4)) {
        hasVariableFlag = true;
        takeVal();
        continue;
      }
      if (PS_VALUE_FLAGS.has(rawKey)) {
        if (inlineVal === undefined && i + 1 < args.length) i += 1;
        continue;
      }
      continue;
    }
    pos.push(tok);
  }

  return { pos, paths, destination, newName, name, outFile, hasOutFileFlag, hasVariableFlag };
}

function parseCmdArgs(args: readonly ShellToken[]): ShellToken[] {
  const pos: ShellToken[] = [];
  for (const tok of args) {
    if (!tok.quoted && CMD_SWITCH_RE.test(tok.value)) continue;
    pos.push(tok);
  }
  return pos;
}

export function isWindowsEnvDynamic(value: string): boolean {
  return WINDOWS_ENV_VAR_RE.test(value);
}

export function isWindowsCdCommand(cmd: string): boolean {
  return cmd === 'chdir' || cmd === 'set-location' || cmd === 'sl' || cmd === 'pushd' || cmd === 'push-location';
}

export function extractWindowsCdTarget(cmd: string, args: readonly ShellToken[]): ShellToken | undefined {
  if (cmd === 'cd' || cmd === 'chdir') {
    let idx = 0;
    while (idx < args.length && !args[idx]!.quoted && args[idx]!.value.toLowerCase() === '/d') idx += 1;
    return args[idx];
  }
  const parsed = parsePowerShellArgs(args);
  return parsed.paths[0] ?? parsed.pos[0];
}

export function hasPowerShellNamedPathParam(args: readonly ShellToken[]): boolean {
  return args.some((t) => {
    if (t.quoted || !t.value.startsWith('-') || t.value.length <= 1) return false;
    const sepIdx = t.value.search(/[:=]/);
    const rawKey = (sepIdx >= 0 ? t.value.slice(0, sepIdx) : t.value).toLowerCase();
    return (
      rawKey === '-path' ||
      rawKey === '-name' ||
      matchesPsParamPrefix(rawKey, '-literalpath', 4) ||
      matchesPsParamPrefix(rawKey, '-filepath', 5) ||
      matchesPsParamPrefix(rawKey, '-destinationpath', 5)
    );
  });
}

export function hasDotNetFileMutation(tokens: readonly ShellToken[]): boolean {
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (!tok.quoted && DOTNET_IO_MUTATION_RE.test(tok.value)) return true;
    if (!tok.quoted && tok.value.toLowerCase() === 'new-object') {
      for (let j = i + 1; j < tokens.length; j += 1) {
        if (DOTNET_IO_WRITER_TYPE_RE.test(tokens[j]!.value.trim())) return true;
      }
    }
  }
  return false;
}

function isDynamicScriptToken(tok: ShellToken): boolean {
  return (
    (tok.dynamic && (!tok.quoted || /^\s*\$/.test(tok.value))) ||
    (!tok.quoted && WINDOWS_ENV_VAR_RE.test(tok.value)) ||
    /^\s*%[^%\s]+%/.test(tok.value)
  );
}

function inspectPowerShellScriptTokens(tokens: readonly ShellToken[], label: string): MutationExtraction {
  if (tokens.length === 0) return makeWinMutation('inline_powershell', [], `${label} missing script argument.`);
  const first = tokens[0]!;
  if (tokens.length === 1 && first.value === '-') {
    return makeWinMutation('inline_powershell', [], `${label} - reads script from stdin and is blocked fail-closed.`);
  }
  if (isDynamicScriptToken(first)) {
    return makeWinMutation('inline_powershell', [], `${label} uses dynamic script expansion.`);
  }
  if (tokens.length === 1) {
    return { mutating: false, rule: 'inline_powershell', targets: [], nestedScript: first.value };
  }
  return { mutating: false, rule: 'inline_powershell', targets: [], nestedScript: joinTokensAsScript(tokens) };
}

function inspectPowerShellInterpreter(cmd: string, args: readonly ShellToken[]): MutationExtraction {
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!;
    const raw = tok.value;
    if (raw === '-') {
      return makeWinMutation('inline_powershell', [], `${cmd} - reads script from stdin and is blocked fail-closed.`);
    }
    if ((raw.startsWith('-') || raw.startsWith('/')) && raw.length > 1) {
      const body = raw.slice(1);
      const colonIdx = body.indexOf(':');
      const key = (colonIdx >= 0 ? body.slice(0, colonIdx) : body).toLowerCase();
      const inlineVal = colonIdx >= 0 ? body.slice(colonIdx + 1) : undefined;
      const kind = resolvePowerShellSwitch(key);
      if (kind === 'encoded') {
        return makeWinMutation('inline_powershell_encoded', [], `${cmd} -EncodedCommand cannot be statically inspected and is blocked fail-closed.`);
      }
      if (kind === 'file') {
        return makeWinMutation('inline_powershell_file', [], `${cmd} -File executes an external script and is blocked fail-closed.`);
      }
      if (kind === 'command') {
        const trailing = args.slice(i + 1);
        if (inlineVal !== undefined) {
          if (!inlineVal.trim()) {
            return makeWinMutation('inline_powershell', [], `${cmd} -Command missing script argument.`);
          }
          const inlineTok: ShellToken = {
            value: inlineVal,
            quoted: tok.quoted,
            dynamic: tok.dynamic || inlineVal.includes('$') || WINDOWS_ENV_VAR_RE.test(inlineVal),
            hasGlob: tok.hasGlob || /[*?[]/.test(inlineVal),
          };
          return inspectPowerShellScriptTokens([inlineTok, ...trailing], `${cmd} -Command`);
        }
        return inspectPowerShellScriptTokens(trailing, `${cmd} -Command`);
      }
      if (kind === 'no_value') {
        if (inlineVal !== undefined) {
          return makeWinMutation('inline_powershell', [], `${cmd} switch "${raw}" does not accept an inline value and is blocked fail-closed.`);
        }
        continue;
      }
      if (kind === 'value') {
        if (inlineVal !== undefined) {
          if (!inlineVal.trim()) {
            return makeWinMutation('inline_powershell', [], `${cmd} switch "${raw}" is missing its value and is blocked fail-closed.`);
          }
          continue;
        }
        if (i + 1 >= args.length) {
          return makeWinMutation('inline_powershell', [], `${cmd} switch "${raw}" is missing its value and is blocked fail-closed.`);
        }
        i += 1;
        continue;
      }
      return makeWinMutation(
        'inline_powershell',
        [],
        `${cmd} uses ${kind === 'ambiguous' ? 'an ambiguous' : 'an unrecognized'} CLI switch ("${raw}") and is blocked fail-closed.`,
      );
    }
    return inspectPowerShellScriptTokens(args.slice(i), cmd);
  }
  return NO_MUTATION;
}

function inspectCmdInterpreter(args: readonly ShellToken[]): MutationExtraction {
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!;
    const low = tok.value.toLowerCase();
    if (low.startsWith('/c') || low.startsWith('/k') || low.startsWith('/r')) {
      const suffix = tok.value.slice(2);
      const trailing = args.slice(i + 1);
      const rest: ShellToken[] =
        suffix.length > 0
          ? [
              {
                value: suffix,
                quoted: tok.quoted,
                dynamic: tok.dynamic || WINDOWS_ENV_VAR_RE.test(suffix),
                hasGlob: tok.hasGlob || /[*?[]/.test(suffix),
              },
              ...trailing,
            ]
          : trailing;
      if (rest.length === 0 || (rest.length === 1 && !rest[0]!.value.trim())) {
        return makeWinMutation('inline_cmd', [], 'cmd /c missing command argument.');
      }
      if (isDynamicScriptToken(rest[0]!)) {
        return makeWinMutation('inline_cmd', [], 'cmd /c uses dynamic command expansion.');
      }
      if (rest.length === 1) {
        return { mutating: false, rule: 'inline_cmd', targets: [], nestedScript: rest[0]!.value };
      }
      return { mutating: false, rule: 'inline_cmd', targets: [], nestedScript: joinTokensAsScript(rest) };
    }
  }
  return NO_MUTATION;
}

export function inspectWindowsCommandMutation(
  cmd: string,
  args: readonly ShellToken[],
  viaXargs: boolean,
): MutationExtraction | null {
  if (cmd === 'powershell' || cmd === 'pwsh') return inspectPowerShellInterpreter(cmd, args);
  if (cmd === 'cmd') return inspectCmdInterpreter(args);

  if (cmd === 'invoke-expression' || cmd === 'iex' || cmd === 'start-process' || cmd === 'saps' || cmd === 'start') {
    return makeWinMutation(`ps_${cmd}`, [], `${cmd} executes dynamic or external commands and is blocked fail-closed.`);
  }

  if (PS_SINGLE_TARGET_WRITERS.has(cmd)) {
    const parsed = parsePowerShellArgs(args);
    const rawTargets = parsed.paths.length > 0 ? parsed.paths : parsed.pos.length > 0 ? [parsed.pos[0]!] : [];
    const targets = splitCommaTargets(rawTargets);
    return makeWinMutation(
      `ps_${cmd}`,
      targets,
      targets.length === 0 || viaXargs ? `${cmd} has dynamic or missing target path.` : undefined,
    );
  }

  if (cmd === 'tee-object') {
    const parsed = parsePowerShellArgs(args, true);
    const rawTargets = parsed.paths.length > 0 ? parsed.paths : parsed.pos.length > 0 ? [parsed.pos[0]!] : [];
    if (rawTargets.length === 0 && parsed.hasVariableFlag && !viaXargs) return NO_MUTATION;
    const targets = splitCommaTargets(rawTargets).filter((t) => {
      const low = t.value.trim().toLowerCase();
      return low !== '$null' && low !== 'nul' && low !== 'null';
    });
    return makeWinMutation(
      'ps_tee-object',
      targets,
      targets.length === 0 || viaXargs ? 'Tee-Object has dynamic or missing target file path.' : undefined,
    );
  }

  if (cmd === 'new-item' || cmd === 'ni' || cmd === 'md' || (cmd === 'mkdir' && hasPowerShellNamedPathParam(args))) {
    const parsed = parsePowerShellArgs(args);
    let targets: ShellToken[] = [];
    if (parsed.paths.length > 0 && parsed.name) {
      const base = parsed.paths[0]!;
      targets = [
        {
          value: joinWinRel(base.value, parsed.name.value),
          quoted: base.quoted && parsed.name.quoted,
          dynamic: base.dynamic || parsed.name.dynamic,
          hasGlob: base.hasGlob || parsed.name.hasGlob,
        },
      ];
    } else if (parsed.paths.length > 0) {
      targets = splitCommaTargets(parsed.paths);
    } else if (parsed.name) {
      targets = [parsed.name];
    } else if (parsed.pos.length > 0) {
      targets = splitCommaTargets([parsed.pos[0]!]);
    }
    return makeWinMutation(
      `ps_${cmd}`,
      targets,
      targets.length === 0 || viaXargs ? `${cmd} has dynamic or missing target path.` : undefined,
    );
  }

  if (cmd === 'remove-item' || cmd === 'ri' || (cmd === 'rm' && hasPowerShellNamedPathParam(args))) {
    const parsed = parsePowerShellArgs(args);
    const targets = splitCommaTargets(parsed.paths.length > 0 ? parsed.paths : parsed.pos);
    return makeWinMutation(
      `ps_${cmd}`,
      targets,
      targets.length === 0 || viaXargs ? `${cmd} has dynamic or missing target path.` : undefined,
    );
  }

  if (cmd === 'copy-item' || cmd === 'cpi' || (cmd === 'cp' && hasPowerShellNamedPathParam(args))) {
    const parsed = parsePowerShellArgs(args);
    const dest = parsed.destination ?? (parsed.pos.length >= 2 ? parsed.pos[1] : undefined);
    const targets = dest ? [dest] : [];
    return makeWinMutation(
      `ps_${cmd}`,
      targets,
      targets.length === 0 || viaXargs ? `${cmd} has dynamic or missing destination path.` : undefined,
    );
  }

  if (cmd === 'move-item' || cmd === 'mi' || (cmd === 'mv' && hasPowerShellNamedPathParam(args))) {
    const parsed = parsePowerShellArgs(args);
    const sources = parsed.paths.length > 0 ? splitCommaTargets(parsed.paths) : parsed.pos.length >= 1 ? [parsed.pos[0]!] : [];
    const dest = parsed.destination ?? (parsed.paths.length > 0 ? parsed.pos[0] : parsed.pos[1]);
    const targets = dest ? [...sources, dest] : sources;
    return makeWinMutation(
      `ps_${cmd}`,
      targets,
      sources.length === 0 || !dest || viaXargs ? `${cmd} has dynamic or incomplete source/destination paths.` : undefined,
    );
  }

  if (cmd === 'rename-item' || cmd === 'rni') {
    const parsed = parsePowerShellArgs(args);
    const src = parsed.paths[0] ?? parsed.pos[0];
    const newName = parsed.newName ?? (parsed.paths.length > 0 ? parsed.pos[0] : parsed.pos[1]);
    if (!src || !newName || viaXargs) {
      return makeWinMutation(`ps_${cmd}`, [], `${cmd} has dynamic or incomplete source/newName paths.`);
    }
    return makeWinMutation(`ps_${cmd}`, [src, resolveRenameSibling(src, newName)]);
  }

  if (cmd === 'expand-archive' || cmd === 'compress-archive') {
    const parsed = parsePowerShellArgs(args);
    const dest = parsed.destination ?? (parsed.pos.length >= 2 ? parsed.pos[1] : undefined);
    return makeWinMutation(
      `ps_${cmd}`,
      dest ? [dest] : [],
      !dest || viaXargs ? `${cmd} has dynamic or missing destination path.` : undefined,
    );
  }

  if (cmd === 'invoke-webrequest' || cmd === 'iwr' || cmd === 'invoke-restmethod' || cmd === 'irm') {
    const parsed = parsePowerShellArgs(args);
    if (!parsed.hasOutFileFlag) return NO_MUTATION;
    return makeWinMutation(
      `ps_${cmd}_outfile`,
      parsed.outFile ? [parsed.outFile] : [],
      !parsed.outFile || viaXargs ? `${cmd} -OutFile has dynamic or missing target path.` : undefined,
    );
  }

  if (cmd === 'del' || cmd === 'erase' || cmd === 'rd') {
    const pos = parseCmdArgs(args);
    return makeWinMutation(`cmd_${cmd}`, pos, pos.length === 0 || viaXargs ? `${cmd} has dynamic or missing target paths.` : undefined);
  }

  if (cmd === 'copy' || cmd === 'xcopy') {
    const pos = parseCmdArgs(args);
    const dest = pos.length >= 2 ? [pos[pos.length - 1]!] : [];
    return makeWinMutation(
      `cmd_${cmd}`,
      dest,
      dest.length === 0 || viaXargs ? `${cmd} has dynamic or incomplete destination path.` : undefined,
    );
  }

  if (cmd === 'robocopy') {
    const pos: ShellToken[] = [];
    let movesSource = false;
    for (const tok of args) {
      if (!tok.quoted && ROBOCOPY_SWITCH_RE.test(tok.value)) {
        const low = tok.value.toLowerCase();
        if (low === '/mov' || low === '/move') movesSource = true;
        continue;
      }
      pos.push(tok);
    }
    const targets = pos.length >= 2 ? (movesSource ? [pos[0]!, pos[1]!] : [pos[1]!]) : [];
    return makeWinMutation(
      'cmd_robocopy',
      targets,
      targets.length === 0 || viaXargs
        ? movesSource
          ? 'robocopy has dynamic or incomplete source/destination paths.'
          : 'robocopy has dynamic or incomplete destination path.'
        : undefined,
    );
  }

  if (cmd === 'move') {
    const pos = parseCmdArgs(args);
    return makeWinMutation(
      'cmd_move',
      pos,
      pos.length < 2 || viaXargs ? 'move has dynamic or incomplete source/destination paths.' : undefined,
    );
  }

  if (cmd === 'ren' || cmd === 'rename') {
    const pos = parseCmdArgs(args);
    if (pos.length < 2 || viaXargs) return makeWinMutation('cmd_ren', [], 'rename has dynamic or incomplete source/destination paths.');
    return makeWinMutation('cmd_ren', [pos[0]!, resolveRenameSibling(pos[0]!, pos[1]!)]);
  }

  if (cmd === 'attrib' || cmd === 'icacls' || cmd === 'mklink') {
    return makeWinMutation(`cmd_${cmd}`, [], `${cmd} mutates filesystem metadata/links and is blocked fail-closed.`);
  }

  return null;
}
