const REPO = 'xiaoran7/Osmat';
const LABEL = 'queue:ready';
const MAX_FILES = 300;
const MAX_BATCH = 5;
const CHANGELOG = 'changelog.md';
const SHA = /^[0-9a-f]{40}$/i;
const validSha = v => typeof v === 'string' && SHA.test(v);
const validNumber = v => Number.isSafeInteger(v) && v > 0;

function hasReadyLabel(pr) {
  return Array.isArray(pr.labels) && pr.labels.some(x => x?.name === LABEL);
}

function candidateReason(pr, base) {
  if (!pr || !validNumber(pr.number)) return 'invalid PR number';
  if (pr.state !== 'open' || pr.draft !== false || !hasReadyLabel(pr)) return 'not open, non-draft, and queue:ready';
  if (pr.base?.ref !== 'main' || pr.base.sha !== base) return 'base pointer not current main';
  if (!validSha(pr.head?.sha)) return 'invalid head SHA';
  if (pr.mergeable !== true) return 'GitHub mergeability false or unknown';
  if (!Number.isInteger(pr.changed_files) || pr.changed_files < 1 || pr.changed_files > MAX_FILES)
    return 'changed-file count outside planner bounds';
  return null;
}

function pathKey(p) {
  if (typeof p !== 'string' || !p || /[\u0000-\u001f\u007f]/.test(p)) return null;
  // Conservative Windows and Unicode aliases; this can over-report conflicts.
  const k = p.normalize('NFC').replace(/\\/g, '/').toLowerCase();
  return k.split('/').some(part => !part || part === '.' || part === '..') ? null : k;
}

function changedPaths(files, expected) {
  if (!Array.isArray(files) || files.length !== expected) return null;
  const paths = new Set();
  for (const f of files) {
    const current = pathKey(f?.filename);
    if (!current || typeof f.status !== 'string') return null;
    paths.add(current);
    if (f.previous_filename != null || f.status === 'renamed') {
      const previous = pathKey(f.previous_filename);
      if (!previous) return null;
      paths.add(previous);
    }
  }
  return [...paths].sort();
}

function overlaps(a, b) {
  return a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
}

function firstFit(candidates) {
  const groups = [];
  const pathSets = [];
  for (const pr of candidates) {
    const sourcePaths = pr.paths.filter(p => p !== CHANGELOG);
    let index = pathSets.findIndex((set, i) => groups[i].length < MAX_BATCH && !sourcePaths.some(p => [...set].some(q => overlaps(p, q))));
    if (index < 0) {
      index = groups.length;
      groups.push([]);
      pathSets.push(new Set());
    }
    groups[index].push({number: pr.number, head: pr.head, changelog: pr.paths.includes(CHANGELOG)});
    for (const p of sourcePaths) pathSets[index].add(p);
  }
  return groups;
}

async function page(api, path, cap) {
  const result = [];
  for (let n = 1; n <= cap; n++) {
    const part = await api(path + (path.includes('?') ? '&' : '?') + 'per_page=100&page=' + n);
    if (!Array.isArray(part)) throw Error('Unexpected paginated metadata response');
    result.push(...part);
    if (part.length < 100) return result;
  }
  throw Error('Pagination safety bound reached; no partial plan');
}

async function exactPrCi(api, head) {
  const result = await api('/actions/workflows/ci.yml/runs?event=pull_request&head_sha=' + head + '&per_page=10');
  if (!Array.isArray(result.workflow_runs)) throw Error('Unexpected PR CI metadata');
  const latest = result.workflow_runs.find(r => r.head_sha === head && r.event === 'pull_request');
  return !!latest && validNumber(latest.id) && latest.status === 'completed' && latest.conclusion === 'success';
}

async function buildPlan(api, maxCandidates) {
  if (!Number.isInteger(maxCandidates) || maxCandidates < 1 || maxCandidates > 50)
    throw Error('max_candidates must be an integer 1–50');
  const getBase = async () => {
    const ref = await api('/git/ref/heads/main');
    const sha = ref.object?.sha;
    if (!validSha(sha)) throw Error('Invalid main reference');
    return sha;
  };
  const base = await getBase();
  const all = await page(api, '/pulls?state=open&base=main&sort=created&direction=asc', 20);
  const labelled = all.filter(hasReadyLabel);
  if (labelled.some(pr => !validNumber(pr.number))) throw Error('Invalid labelled PR metadata');
  const numbers = [...new Set(labelled.map(pr => pr.number))].sort((a,b) => a-b);
  const deferred = numbers.slice(maxCandidates);
  const candidates = [];
  const skipped = [];
  const seenHeads = new Set();

  for (const number of numbers.slice(0, maxCandidates)) {
    const pr = await api('/pulls/' + number);
    let reason = pr.number !== number ? 'PR number changed' : candidateReason(pr, base);
    const head = validSha(pr.head?.sha) ? pr.head.sha : null;
    if (reason) { skipped.push({number, head, reason}); continue; }

    // Files endpoint is metadata plus optional patch fields; only filename,
    // previous_filename and status are used. Never log or execute patch data.
    const files = await page(api, '/pulls/' + number + '/files', 4);
    const paths = changedPaths(files, pr.changed_files);
    if (!paths) {
      skipped.push({number, head, reason: 'incomplete or invalid file metadata'});
      continue;
    }
    const after = await api('/pulls/' + number);
    reason = after.number !== number ? 'PR number changed' : candidateReason(after, base);
    if (reason || after.head?.sha !== head || after.changed_files !== pr.changed_files) {
      skipped.push({number, head, reason: 'PR changed or no longer eligible while reading'});
      continue;
    }
    if (seenHeads.has(head)) {
      skipped.push({number, head, reason: 'duplicate head'});
      continue;
    }
    if (!await exactPrCi(api, head)) {
      skipped.push({number, head, reason: 'exact head PR CI missing, pending or unsuccessful'});
      continue;
    }
    seenHeads.add(head);
    candidates.push({number, head, paths});
  }

  // Final recheck catches movement of earlier candidates during the scan.
  const stable = [];
  for (const pr of candidates) {
    const current = await api('/pulls/' + pr.number);
    if (current.number !== pr.number || candidateReason(current, base) || current.head?.sha !== pr.head) {
      skipped.push({number: pr.number, head: pr.head, reason: 'PR changed before final snapshot'});
      continue;
    }
    if (!await exactPrCi(api, pr.head)) {
      skipped.push({number: pr.number, head: pr.head, reason: 'PR CI no longer successful'});
      continue;
    }
    stable.push(pr);
  }
  if (await getBase() !== base) throw Error('Main moved during scan; discard plan and run again');

  const result = await api('/actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=' + base + '&per_page=10');
  if (!Array.isArray(result.workflow_runs)) throw Error('Unexpected workflow-run metadata');
  const matching = result.workflow_runs.filter(r => r.head_sha === base && r.event === 'push' && r.head_branch === 'main');
  const latest = matching[0]; // GitHub lists newest first for this query
  const baseCi = latest && validNumber(latest.id)
    ? { id: latest.id, status: latest.status === 'completed' ? 'completed' : 'not completed',
        successful: latest.status === 'completed' && latest.conclusion === 'success' }
    : { id: null, status: 'no exact main push run found', successful: false };
  if (await getBase() !== base) throw Error('Main moved while reading CI; discard plan and run again');
  const groups = firstFit(stable);
  return {base, baseCi, scanned: all.length, labelled: numbers.length, groups, skipped, deferred};
}

function summary(plan) {
  const lines = [
    '# Static merge-queue plan (read-only)',
    'This is a **path-disjointness estimate**, NOT a merge-tree check, merge permission, CI result or approval.',
    'Snapshot main: `' + plan.base + '`',
    plan.baseCi.successful
      ? '**PREFILTER ONLY:** the exact base CI run reports success; combined validation is still required.'
      : '**HOLD:** the exact main push CI is missing, unfinished or unsuccessful. Groups are informational only;',
    'Base CI: ' + plan.baseCi.status + (plan.baseCi.id ? ' ([run](https://github.com/' + REPO + '/actions/runs/' + plan.baseCi.id + '))' : ''),
    'Scanned open PRs: ' + plan.scanned + '; queue:ready label: ' + plan.labelled,
    '',
    'Within each suggested group: up to 5 PRs; no known direct path overlap except root CHANGELOG.md (including rename and file/directory aliases). A shared CHANGELOG needs actual inspection and reconciliation; no auto-resolution.',
    'Cross-file semantics, actual Git conflicts, native checks and CI remain unverified. Groups are not a merge order.',
    '',
  ];
  plan.groups.forEach((group, i) => {
    lines.push('### Group ' + (i + 1));
    group.forEach(pr => lines.push('- [#' + pr.number + '](https://github.com/' + REPO + '/pull/' + pr.number + ') @ `' + pr.head + '`' + (pr.changelog ? ' (CHANGELOG: inspect)' : '')));
  });
  if (!plan.groups.length) lines.push('No eligible candidates in this scan.');
  lines.push('', '### Skipped');
  plan.skipped.forEach(pr => lines.push('- #' + pr.number + ' @ `' + (pr.head ?? 'unknown') + '`: ' + pr.reason));
  if (!plan.skipped.length) lines.push('None.');
  lines.push('', 'Deferred by candidate cap: ' + (plan.deferred.map(n => '#' + n).join(', ') || 'none') + '.');
  lines.push('', 'Recheck heads, base, reviews, protections and exact combined tests before any separate integration decision.');
  return lines.join('\n') + '\n';
}

async function selfTest() {
  const check = (yes, name) => { if (!yes) throw Error('self-test failed: ' + name); };
  const hash = n => n.toString(16).padStart(40, '0');
  const candidate = (number, paths) => ({number, head:hash(number), paths});
  const groups = firstFit([
    candidate(1, ['a/file']), candidate(2, ['b/file']),
    candidate(3, ['a']), candidate(4, ['c/file'])
  ]);
  check(JSON.stringify(groups.map(g => g.map(p => p.number))) === '[[1,2,4],[3]]', 'first fit and file/directory collision');
  check(pathKey('A\\B') === 'a/b' && pathKey('a/../b') === null, 'conservative paths');
  check(JSON.stringify(changedPaths([{filename:'new', previous_filename:'OLD', status:'renamed'}],1)) === '["new","old"]', 'rename both paths');
  check(changedPaths([{filename:'new', status:'renamed'}],1) === null, 'rename without old path fails closed');
  check(changedPaths([],1) === null, 'truncated files fail closed');

  const base = hash(999);
  const make = (number, extra={}) => ({
    number, state:'open', draft:false, labels:[{name:LABEL}],
    base:{ref:'main',sha:base}, head:{sha:hash(number)}, mergeable:true, changed_files:1, ...extra
  });
  function fixture({moveMain=false, ciConclusion='success', missingCi=false}={}) {
    const counts = new Map(); let refs = 0;
    const all = [make(1),make(2),make(3,{draft:true}),make(4,{mergeable:null}),
      make(5,{labels:[]}),make(6),make(7,{head:{sha:hash(1)}}),make(8),make(9),make(10)];
    return async path => {
      if (path === '/git/ref/heads/main') return {object:{sha:moveMain && refs++ ? hash(1000) : base}};
      if (path.startsWith('/actions/')) {
        if (path.includes('event=pull_request')) {
          const head = /[?&]head_sha=([0-9a-f]{40})/.exec(path)?.[1];
          return {workflow_runs:[{id:124,head_sha:head,event:'pull_request',status:'completed',conclusion:'success'}]};
        }
        return {workflow_runs:missingCi ? [] : [{id:123,head_sha:base,event:'push',head_branch:'main',status:'completed',conclusion:ciConclusion}]};
      }
      if (path.startsWith('/pulls?')) return all;
      const match = /^\/pulls\/(\d+)(\/files\?.*)?$/.exec(path);
      if (!match) throw Error('unexpected fixture path');
      const n = +match[1]; const pr = all.find(p=>p.number===n);
      if (match[2]) return n===6 ? [] : [{filename:n===2?'b':'a'+n,status:'modified'}];
      const seen = (counts.get(n) ?? 0)+1; counts.set(n,seen);
      // Simulate change during final snapshot for #8.
      return n===8 && seen>=3 ? {...pr,head:{sha:hash(800)}} : pr;
    };
  }
  const plan = await buildPlan(fixture(),8);
  check(JSON.stringify(plan.groups.flatMap(g=>g.map(x=>x.number)))==='[1,2,9]', 'stable labelled candidates only');
  check(JSON.stringify(plan.deferred)==='[10]', 'candidate cap');
  check(JSON.stringify(plan.skipped.map(x=>x.number).sort((a,b)=>a-b))==='[3,4,6,7,8]', 'draft, unknown, incomplete, duplicate, moving head');
  let stopped = false;
  try { await buildPlan(fixture({moveMain:true}),8); } catch (e) { stopped = e.message.includes('Main moved'); }
  check(stopped, 'moving main fails closed');
  stopped = false;
  try { await page(async()=>Array(100).fill({}), '/pulls', 1); } catch (e) { stopped = e.message.includes('Pagination'); }
  check(stopped, 'pagination bound fails closed');
  check(summary(plan).includes('NOT a merge-tree check') && summary(plan).includes(hash(1)), 'report labels and exact heads');
  check(plan.baseCi.successful, 'exact successful main CI');
  const held = await buildPlan(fixture({ciConclusion:'failure'}),8);
  check(!held.baseCi.successful && summary(held).includes('**HOLD:**'), 'failed main CI holds the plan');
  const missing = await buildPlan(fixture({missingCi:true}),8);
  check(!missing.baseCi.successful && summary(missing).includes('**HOLD:**'), 'missing main CI holds the plan');
  const capped = firstFit(Array.from({length: 7}, (_, i) => candidate(i + 1, ['unique'+i, CHANGELOG])));
  check(capped.length === 2 && capped[0].length === 5 && capped[1].length === 2, 'batch cap and changelog exception');
  check(capped[0].every(p => p.changelog) && summary({...plan, groups:capped}).includes('CHANGELOG: inspect'), 'changelog warning');
  const badPr = fixture();
  const blocked = await buildPlan(async path => path.includes('event=pull_request') && path.includes('head_sha='+hash(1)) ? {workflow_runs:[]} : badPr(path), 8);
  check(blocked.skipped.some(p=>p.number===1 && p.reason.includes('PR CI')), 'missing per-PR CI skips');
  return '17 synthetic checks passed (no network)';
}

// CLI: standard Node APIs only. Execute only from trusted main, not a PR checkout.
import { appendFileSync } from 'node:fs';

function apiClient(token) {
  return async path => {
    const response = await fetch('https://api.github.com/repos/' + REPO + path, {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: 'Bearer ' + token,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'osmat-read-only-merge-planner'
      },
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw Error('GitHub metadata request failed: HTTP ' + response.status);
    return response.json();
  };
}

try {
  if (process.argv[2] === '--self-test') {
    console.log(await selfTest());
  } else {
    if (process.argv.length !== 2) throw Error('Use no arguments, or --self-test');
    if (process.env.GITHUB_REPOSITORY !== REPO || process.env.GITHUB_REF !== 'refs/heads/main')
      throw Error('Only xiaoran7/Osmat main workflow runs are accepted');
    const token = process.env.GITHUB_TOKEN;
    if (!token) throw Error('Missing read-only GITHUB_TOKEN');
    const maxCandidates = Number(process.env.MAX_CANDIDATES ?? '20');
    const plan = await buildPlan(apiClient(token), maxCandidates);
    const report = summary(plan);
    console.log(report);
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, report, 'utf8');
  }
} catch (error) {
  console.error('No usable plan:', error instanceof Error ? error.message : 'unknown failure');
  process.exitCode = 1;
}
