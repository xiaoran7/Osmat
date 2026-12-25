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

const PS_EXEC_NO_VALUE_FLAGS = new Set([
  '-noprofile',
  '-nop',
  '-nologo',
  '-nol',
  '-noninteractive',
  '-noni',
  '-noexit',
  '-noe',
  '-sta',
  '-mta',
  '-login',
  '-l',
  '-help',
  '-?',
]);

const PS_EXEC_VALUE_FLAGS = new Set([
  '-executionpolicy',
  '-ep',
  '-windowstyle',
  '-w',
  '-inputformat',
  '-if',
  '-outputformat',
  '-of',
  '-version',
  '-v',
  '-configurationname',
  '-settingsfile',
  '-workingdirectory',
  '-wd',
]);

const DOTNET_IO_MUTATION_RE =
  /\[(?:system\.)?io\.(?:file|directory|fileinfo|directoryinfo|streamwriter|filestream)\]::(?:writealltext|writealllines|writeallbytes|appendalltext|appendalllines|create|createtext|delete|move|copy|replace|openwrite|createdirectory|setattributes|setcreationtime|setlastwritetime|new)\b/i;

const DOTNET_IO_WRITER_TYPE_RE = /^(?:system\.)?io\.(?:streamwriter|filestream|fileinfo|directoryinfo)$/i;
const CMD_SWITCH_RE = /^\/(?:[a-z](?::[^\s]*)?|-[a-z])$/i;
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

function parsePowerShellArgs(args: readonly ShellToken[]): ParsedPsArgs {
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

      if (rawKey === '-path' || rawKey === '-literalpath' || rawKey === '-filepath') {
        const val = takeVal();
        if (val) paths.push(val);
        continue;
      }
      if (rawKey === '-destination' || rawKey === '-destinationpath') {
        destination = takeVal();
        continue;
      }
      if (rawKey === '-newname') {
        newName = takeVal();
        continue;
      }
      if (rawKey === '-name') {
        name = takeVal();
        continue;
      }
      if (rawKey === '-outfile') {
        hasOutFileFlag = true;
        outFile = takeVal();
        continue;
      }
      if (rawKey === '-variable') {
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
    if (t.quoted) return false;
    const low = t.value.toLowerCase();
    return (
      low === '-path' ||
      low.startsWith('-path:') ||
      low === '-literalpath' ||
      low.startsWith('-literalpath:') ||
      low === '-destination' ||
      low.startsWith('-destination:') ||
      low === '-name' ||
      low.startsWith('-name:')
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

function inspectPowerShellInterpreter(cmd: string, args: readonly ShellToken[]): MutationExtraction {
  for (let i = 0; i < args.length; i += 1) {
    const raw = args[i]!.value;
    const low = raw.toLowerCase();
    if (!args[i]!.quoted && low.startsWith('-')) {
      if (low === '-encodedcommand' || low === '-enc' || low === '-ec' || low === '-e' || low.startsWith('-encodedc')) {
        return makeWinMutation('inline_powershell_encoded', [], `${cmd} -EncodedCommand cannot be statically inspected and is blocked fail-closed.`);
      }
      if (low === '-file' || low === '-f') {
        return makeWinMutation('inline_powershell_file', [], `${cmd} -File executes an external script and is blocked fail-closed.`);
      }
      if (low === '-command' || low === '-c') {
        const rest = args.slice(i + 1);
        if (rest.length === 0) return makeWinMutation('inline_powershell', [], `${cmd} -Command missing script argument.`);
        if (rest.length === 1) {
          const scriptTok = rest[0]!;
          if (scriptTok.dynamic && (!scriptTok.quoted || /^\s*\$/.test(scriptTok.value))) {
            return makeWinMutation('inline_powershell', [], `${cmd} -Command uses dynamic script expansion.`);
          }
          return { mutating: false, rule: 'inline_powershell', targets: [], nestedScript: scriptTok.value };
        }
        return { mutating: false, rule: 'inline_powershell', targets: [], nestedScript: joinTokensAsScript(rest) };
      }
      if (PS_EXEC_NO_VALUE_FLAGS.has(low)) continue;
      if (PS_EXEC_VALUE_FLAGS.has(low)) {
        i += 1;
        continue;
      }
      continue;
    }
    const rest = args.slice(i);
    if (rest.length === 1) {
      const scriptTok = rest[0]!;
      if (scriptTok.dynamic && (!scriptTok.quoted || /^\s*\$/.test(scriptTok.value))) {
        return makeWinMutation('inline_powershell', [], `${cmd} uses dynamic script expansion.`);
      }
      return { mutating: false, rule: 'inline_powershell', targets: [], nestedScript: scriptTok.value };
    }
    return { mutating: false, rule: 'inline_powershell', targets: [], nestedScript: joinTokensAsScript(rest) };
  }
  return NO_MUTATION;
}

function inspectCmdInterpreter(args: readonly ShellToken[]): MutationExtraction {
  for (let i = 0; i < args.length; i += 1) {
    const low = args[i]!.value.toLowerCase();
    if (!args[i]!.quoted && (low === '/c' || low === '/k' || low === '/r')) {
      const rest = args.slice(i + 1);
      if (rest.length === 0) return makeWinMutation('inline_cmd', [], 'cmd /c missing command argument.');
      if (rest.length === 1) {
        const scriptTok = rest[0]!;
        if (
          (scriptTok.dynamic && (!scriptTok.quoted || /^\s*\$/.test(scriptTok.value))) ||
          (!scriptTok.quoted && WINDOWS_ENV_VAR_RE.test(scriptTok.value))
        ) {
          return makeWinMutation('inline_cmd', [], 'cmd /c uses dynamic command expansion.');
        }
        return { mutating: false, rule: 'inline_cmd', targets: [], nestedScript: scriptTok.value };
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
    const parsed = parsePowerShellArgs(args);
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

  if (cmd === 'copy' || cmd === 'xcopy' || cmd === 'robocopy') {
    const pos = parseCmdArgs(args);
    const dest = pos.length >= 2 ? [pos[cmd === 'robocopy' ? 1 : pos.length - 1]!] : [];
    return makeWinMutation(
      `cmd_${cmd}`,
      dest,
      dest.length === 0 || viaXargs ? `${cmd} has dynamic or incomplete destination path.` : undefined,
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
