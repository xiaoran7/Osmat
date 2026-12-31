const REPO = process.env.GITHUB_REPOSITORY;
const BRANCH = process.env.BASE_BRANCH ?? 'main';
const CI = encodeURIComponent(process.env.QUEUE_CI ?? 'ci.yml');
const APPROVERS = (process.env.QUEUE_APPROVERS ?? '').toLowerCase().split(',').map(name => name.trim()).filter(Boolean);
const LABEL = 'queue:ready';
const MAX_FILES = 300;
const MAX_BATCH = 5;
const LOG_PATH = process.env.QUEUE_CHANGELOG ?? 'CHANGELOG.md';
const CHANGELOG = pathKey(LOG_PATH);
const SHA = /^[0-9a-f]{40}$/i;
const validSha = v => typeof v === 'string' && SHA.test(v);
const validNumber = v => Number.isSafeInteger(v) && v > 0;

function hasReadyLabel(pr) {
  return Array.isArray(pr.labels) && pr.labels.some(x => x?.name === LABEL);
}

function candidateReason(pr) {
  if (!pr || !validNumber(pr.number)) return 'invalid PR number';
  if (pr.state !== 'open' || pr.draft !== false || !hasReadyLabel(pr)) return 'not open, non-draft, and queue:ready';
  if (pr.base?.ref !== BRANCH || !validSha(pr.base.sha)) return 'wrong or unknown base';
  if (pr.head?.ref?.toLowerCase().startsWith('integration/')) return 'integration PRs cannot re-enter the queue';
  if (!validSha(pr.head?.sha)) return 'invalid head SHA';
  if (typeof pr.mergeable !== 'boolean') return 'mergeability pending; retry';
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
  if (new Set(files.map(file => file?.filename)).size !== expected) return null;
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

function sourceOverlap(left, right) {
  return left === right ? left !== CHANGELOG : left.startsWith(right + '/') || right.startsWith(left + '/');
}

function additiveLog(files) {
  const edits = files.filter(file => pathKey(file.filename) === CHANGELOG || pathKey(file.previous_filename) === CHANGELOG);
  return edits.length === 1 && edits[0].filename === LOG_PATH &&
    edits[0].status === 'modified' && !edits[0].previous_filename &&
    validNumber(edits[0].additions) && edits[0].deletions === 0;
}

async function checkBaseChanges(api, base, head, paths) {
  const comparison = await api(`/compare/${head}...${base}?per_page=1&page=1`);
  const files = comparison.files;
  const fork = comparison.merge_base_commit?.sha;
  if (comparison.base_commit?.sha !== head || !validSha(fork) || !Array.isArray(files) || files.length >= 300)
    return {reason: 'base diff unavailable or at GitHub file limit; inspect locally'};
  if (fork === head) return {reason: 'head already included in base'};
  const changed = changedPaths(files, files.length);
  if (!changed) return {reason: 'incomplete base file metadata'};
  const collisions = paths.filter(path => changed.some(other => sourceOverlap(path, other)));
  if (collisions.length) return {reason: `${collisions.length} non-log path(s) overlap newer base changes; review against current base`};
  const sharedLog = paths.includes(CHANGELOG) && changed.includes(CHANGELOG);
  if (sharedLog && !additiveLog(files)) return {reason: 'base also edits existing changelog content; reconcile separately'};
  return {sharedLog, oldBase: fork !== base};
}

function firstFit(candidates) {
  const groups = [];
  const pathSets = [];
  for (const pr of candidates) {
    let index = pathSets.findIndex((paths, group) => groups[group].length < MAX_BATCH &&
      !pr.paths.some(path => paths.some(other => sourceOverlap(path, other))));
    if (index < 0) {
      index = groups.length;
      groups.push([]);
      pathSets.push([]);
    }
    groups[index].push({number: pr.number, head: pr.head, oldBase: pr.oldBase, sharedLog: pr.sharedLog, changelog: pr.paths.includes(CHANGELOG)});
    pathSets[index].push(...pr.paths);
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

async function approved(api, number, head, approvers) {
  const reviews = await page(api, `/pulls/${number}/reviews`, 10);
  const decisions = new Map();
  for (const review of reviews) {
    const login = review.user?.login?.toLowerCase();
    if (approvers.includes(login) && ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state))
      decisions.set(login, review);
  }
  const latest = [...decisions.values()];
  return !latest.some(review => review.state === 'CHANGES_REQUESTED') &&
    latest.some(review => review.state === 'APPROVED' && review.commit_id === head);
}

async function exactPrCi(api, number, head) {
  const result = await api(`/actions/workflows/${CI}/runs?event=pull_request&head_sha=${head}&per_page=10`);
  if (!Array.isArray(result.workflow_runs)) throw Error('Unexpected PR CI metadata');
  const latest = result.workflow_runs.find(run => run.head_sha === head && run.event === 'pull_request' &&
    (!run.pull_requests?.length || run.pull_requests.some(pr => pr.number === number)));
  return !!latest && validNumber(latest.id) && latest.status === 'completed' && latest.conclusion === 'success' &&
    !!latest.pull_requests?.some(pr => pr.number === number && pr.head?.sha === head && pr.base?.ref === BRANCH);
}

async function buildPlan(api, maxCandidates, approvers = APPROVERS) {
  if (!Number.isInteger(maxCandidates) || maxCandidates < 1 || maxCandidates > 50)
    throw Error('max_candidates must be an integer 1–50');
  const getBase = async () => {
    const ref = await api('/git/ref/heads/' + BRANCH.split('/').map(encodeURIComponent).join('/'));
    const sha = ref.object?.sha;
    if (!validSha(sha)) throw Error('Invalid base reference');
    return sha;
  };
  const base = await getBase();
  const all = await page(api, `/pulls?state=open&base=${encodeURIComponent(BRANCH)}&sort=created&direction=asc`, 20);
  const labelled = all.filter(hasReadyLabel);
  if (labelled.some(pr => !validNumber(pr.number))) throw Error('Invalid labelled PR metadata');
  const numbers = [...new Set(labelled.map(pr => pr.number))].sort((a,b) => a-b);
  const deferred = [];
  const candidates = [];
  const skipped = [];
  const seenHeads = new Set();

  for (const number of numbers) {
    if (candidates.length >= maxCandidates) { deferred.push(number); continue; }
    const pr = await api('/pulls/' + number);
    const reason = pr.number !== number ? 'PR number changed' : candidateReason(pr);
    const head = validSha(pr.head?.sha) ? pr.head.sha : null;
    if (reason) { skipped.push({number, head, reason}); continue; }
    if (!await approved(api, number, head, approvers)) {
      skipped.push({number, head, reason: 'current head needs maintainer approval'});
      continue;
    }

    if (seenHeads.has(head)) {
      skipped.push({number, head, reason: 'duplicate head'});
      continue;
    }
    const files = await page(api, '/pulls/' + number + '/files', 4);
    const paths = changedPaths(files, pr.changed_files);
    if (!paths) {
      skipped.push({number, head, reason: 'incomplete or invalid file metadata'});
      continue;
    }
    if (paths.some(path => path.startsWith('.github/workflows/') || path.startsWith('.github/actions/'))) {
      skipped.push({number, head, reason: 'review CI changes separately from the batch they would validate'});
      continue;
    }
    if (paths.includes(CHANGELOG) && !additiveLog(files)) {
      skipped.push({number, head, reason: 'changelog is not additions-only; inspect separately'});
      continue;
    }
    const drift = await checkBaseChanges(api, base, head, paths);
    if (drift.reason || !pr.mergeable) {
      const conflict = drift.sharedLog ? 'GitHub conflict; only known overlap is changelog, inspect locally' : 'GitHub reports conflict';
      skipped.push({number, head, reason: drift.reason ?? conflict, sharedLog: drift.sharedLog});
      continue;
    }
    if (!await exactPrCi(api, number, head)) {
      skipped.push({number, head, reason: 'exact head PR CI missing, pending or unsuccessful'});
      continue;
    }
    seenHeads.add(head);
    candidates.push({number, head, paths, ...drift, fileCount: pr.changed_files});
  }

  // Final recheck catches movement of earlier candidates during the scan.
  const stable = [];
  for (const pr of candidates) {
    const current = await api('/pulls/' + pr.number);
    if (current.number !== pr.number || candidateReason(current) || !current.mergeable || current.head?.sha !== pr.head ||
        current.changed_files !== pr.fileCount) {
      skipped.push({number: pr.number, head: pr.head, reason: 'PR changed before final snapshot'});
      continue;
    }
    if (!await approved(api, pr.number, pr.head, approvers)) {
      skipped.push({number: pr.number, head: pr.head, reason: 'approval changed before final snapshot'});
      continue;
    }
    if (!await exactPrCi(api, pr.number, pr.head)) {
      skipped.push({number: pr.number, head: pr.head, reason: 'PR CI no longer successful'});
      continue;
    }
    stable.push({...pr, oldBase: pr.oldBase || current.base.sha !== base});
  }
  if (await getBase() !== base) throw Error('Main moved during scan; discard plan and run again');

  const result = await api(`/actions/workflows/${CI}/runs?branch=${encodeURIComponent(BRANCH)}&event=push&head_sha=${base}&per_page=10`);
  if (!Array.isArray(result.workflow_runs)) throw Error('Unexpected workflow-run metadata');
  const matching = result.workflow_runs.filter(r => r.head_sha === base && r.event === 'push' && r.head_branch === BRANCH);
  const latest = matching[0]; // GitHub lists newest first for this query
  const baseCi = latest && validNumber(latest.id)
    ? { id: latest.id, status: latest.status === 'completed' ? 'completed' : 'not completed',
        successful: latest.status === 'completed' && latest.conclusion === 'success' }
    : { id: null, status: 'no exact base push run found', successful: false };
  if (await getBase() !== base) throw Error('Main moved while reading CI; discard plan and run again');
  const groups = firstFit(stable);
  return {base, baseCi, scanned: all.length, labelled: numbers.length, groups, skipped, deferred};
}

function summary(plan) {
  const preview = heads => LOG_PATH === 'CHANGELOG.md'
    ? `Local preview (requires fetched commits): \`node scripts/preview-queue-changelog.mjs ${[plan.base, ...heads].join(' ')}\``
    : 'Inspect the configured changelog locally.';
  const lines = [
    '# Static merge-queue plan (read-only)',
    'This is a **path-disjointness estimate**, NOT a merge-tree check, merge permission, CI result or approval.',
    'Snapshot base: `' + plan.base + '`',
    plan.baseCi.successful
      ? '**PREFILTER ONLY:** the exact base CI run reports success; combined validation is still required.'
      : '**HOLD:** the exact base push CI is missing, unfinished or unsuccessful. Groups are informational only;',
    'Base CI: ' + plan.baseCi.status + (plan.baseCi.id ? ' ([run](https://github.com/' + REPO + '/actions/runs/' + plan.baseCi.id + '))' : ''),
    'Scanned open PRs: ' + plan.scanned + '; queue:ready label: ' + plan.labelled,
    '',
    'Within each suggested group: up to 5 PRs. Inspect shared changelogs manually. A different PR base requires Git preflight against the snapshot, not an automatic rebase.',
    'Cross-file semantics, actual Git conflicts, native checks and CI remain unverified. Groups are not a merge order.',
    '',
  ];
  plan.groups.forEach((group, i) => {
    lines.push('### Group ' + (i + 1));
    const logs = group.filter(pr => pr.changelog);
    if (logs.length > 1 || logs.some(pr => pr.sharedLog)) {
      lines.push('**HOLD:** shared changelog. Run Git preflight and reconcile entries before combined CI.');
      lines.push(preview(logs.map(pr => pr.head)));
    }
    group.forEach(pr => lines.push('- [#' + pr.number + '](https://github.com/' + REPO + '/pull/' + pr.number + ') @ `' + pr.head + '`' + (pr.oldBase ? ' (different base: preflight required)' : '') + (pr.changelog ? ' (CHANGELOG: inspect)' : '')));
  });
  if (!plan.groups.length) lines.push('No eligible candidates in this scan.');
  lines.push('', '### Skipped');
  plan.skipped.forEach(pr => {
    const diff = pr.head ? ` [Base changes](https://github.com/${REPO}/compare/${pr.head}...${plan.base})` : '';
    lines.push('- #' + pr.number + ' @ `' + (pr.head ?? 'unknown') + '`: ' + pr.reason + diff);
    if (pr.sharedLog) lines.push('  ' + preview([pr.head]));
  });
  if (!plan.skipped.length) lines.push('None.');
  lines.push('', 'Deferred by candidate cap: ' + (plan.deferred.map(n => '#' + n).join(', ') || 'none') + '.');
  lines.push('', 'Recheck heads, base, reviews, protections and exact combined tests before any separate integration decision.');
  return lines.join('\n') + '\n';
}

async function selfTest() {
  let checks = 0;
  const check = (yes, name) => { if (!yes) throw Error('self-test failed: ' + name); checks++; };
  const planFor = (api, limit = 3) => buildPlan(api, limit, ['maintainer']);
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
  const repeated = {filename:'shared', status:'modified'};
  check(changedPaths([repeated, repeated], 2) === null, 'duplicate file from moving pages');
  const logEdit = {filename:LOG_PATH, status:'modified', additions:1, deletions:0};
  check(additiveLog([logEdit]) && !additiveLog([{...logEdit, deletions:1}]) &&
    !additiveLog([{...logEdit, status:'renamed', previous_filename:'notes'}]), 'log exception is additions-only');
  check(sourceOverlap(CHANGELOG, CHANGELOG + '/nested'), 'log exception excludes directory aliases');

  const base = hash(999);
  const make = (number, extra={}) => ({
    number, state:'open', draft:false, labels:[{name:LABEL}],
    base:{ref:BRANCH,sha:base}, head:{sha:hash(number)}, mergeable:true, changed_files:1, ...extra
  });
  function fixture({moveMain=false, ciConclusion='success', missingCi=false, baseFiles=[], firstFiles, mergeable=true}={}) {
    const counts = new Map(); let refs = 0;
    const all = [make(1,{mergeable}),make(2,{base:{ref:BRANCH,sha:hash(900)}}),make(3,{draft:true}),make(4,{mergeable:null}),
      make(5,{labels:[]}),make(6),make(7,{head:{sha:hash(1)}}),make(8),make(9),make(10)];
    return async path => {
      if (path.startsWith('/git/ref/heads/')) return {object:{sha:moveMain && refs++ ? hash(1000) : base}};
      if (path.startsWith('/actions/')) {
        if (path.includes('event=pull_request')) {
          const head = /[?&]head_sha=([0-9a-f]{40})/.exec(path)?.[1];
          return {workflow_runs:[{id:124,head_sha:head,event:'pull_request',status:'completed',conclusion:'success',
            pull_requests:[{number:parseInt(head,16),head:{sha:head},base:{ref:BRANCH}}]}]};
        }
        return {workflow_runs:missingCi ? [] : [{id:123,head_sha:base,event:'push',head_branch:BRANCH,status:'completed',conclusion:ciConclusion}]};
      }
      if (path.startsWith('/pulls?')) return all;
      const comparison = /^\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})\?/.exec(path);
      if (comparison && comparison[2] === base) {
        const files = comparison[1] === hash(1) ? baseFiles : [];
        return {base_commit:{sha:comparison[1]}, merge_base_commit:{sha:files.length ? hash(900) : base}, files};
      }
      const reviews = /^\/pulls\/(\d+)\/reviews\?/.exec(path);
      if (reviews) return [{user:{login:'maintainer'},state:'APPROVED',commit_id:all[+reviews[1]-1].head.sha}];
      const match = /^\/pulls\/(\d+)(\/files\?.*)?$/.exec(path);
      if (!match) throw Error('unexpected fixture path');
      const n = +match[1]; const pr = all.find(p=>p.number===n);
      if (match[2] && n === 1 && firstFiles) return firstFiles;
      if (match[2]) return n===6 ? [] : [{filename:n===2?'b':'a'+n,status:'modified'}];
      const seen = (counts.get(n) ?? 0)+1; counts.set(n,seen);
      // Simulate change during final snapshot for #8.
      return n===8 && seen>=2 ? {...pr,head:{sha:hash(800)}} : pr;
    };
  }
  const plan = await planFor(fixture(),4);
  check(summary(plan).includes('different base: preflight required'), 'different base is visible');
  check((await planFor(fixture(),2)).deferred[0] === 3, 'eligible limit');
  check(!await exactPrCi(fixture(), 7, hash(1)), 'same SHA on another PR');
  const unbound = async path => {
    const result = await fixture()(path);
    result.workflow_runs.unshift({...result.workflow_runs[0], status:'in_progress', pull_requests:[]});
    return result;
  };
  check(!await exactPrCi(unbound, 1, hash(1)), 'unassociated new run cannot fall back to old success');
  check(candidateReason(make(11,{head:{sha:hash(11),ref:'integration/first'}}))?.includes('integration'), 'no recursive batches');
  const gateEdit = await planFor(fixture({firstFiles:[{filename:'notes', previous_filename:'.github/workflows/ci.yml', status:'renamed'}]}),1);
  check(gateEdit.skipped[0].reason.includes('CI changes'), 'workflow rename stays outside the batch');
  const newer = await planFor(fixture({baseFiles:[{filename:'other', previous_filename:'A1', status:'renamed'}]}),1);
  check(newer.skipped[0].reason.includes('overlap newer base') && newer.groups[0][0].number === 2,
    'base rename overlaps stale PR even with current base pointer; next candidate gets slot');
  const incomplete = await planFor(fixture({baseFiles:Array(300).fill(repeated)}),1);
  check(incomplete.skipped[0].reason.includes('file limit'), 'truncated comparisons cannot clear a candidate');
  const logOnly = {firstFiles:[logEdit], baseFiles:[logEdit]};
  const shared = await planFor(fixture(logOnly),1);
  check(shared.groups[0][0].oldBase && summary(shared).includes('**HOLD:** shared changelog'), 'actual fork and base both add logs');
  const conflict = await planFor(fixture({...logOnly,mergeable:false}),1);
  check(conflict.skipped[0].reason.includes('GitHub conflict') && conflict.groups[0][0].number === 2,
    'log overlap cannot override a GitHub conflict');
  const review = {user:{login:'maintainer'},state:'APPROVED',commit_id:hash(1)};
  for (const decisions of [[{...review,commit_id:hash(2)}],[review,{...review,state:'DISMISSED'}],
    [review,{...review,state:'CHANGES_REQUESTED'}],[{...review,user:{login:'outsider'}}]]) {
    check(!await approved(async () => decisions, 1, hash(1), ['maintainer']), 'invalid approval');
  }
  const withdrawn = fixture();
  let reads = 0;
  const revoked = await planFor(path => path.startsWith('/pulls/1/reviews?') && ++reads > 1 ? [] : withdrawn(path));
  check(revoked.skipped.some(pr => pr.number === 1 && pr.reason.includes('approval changed')), 'withdrawn approval');
  check(JSON.stringify(plan.groups.flatMap(g=>g.map(x=>x.number)))==='[1,2,9]', 'stable labelled candidates only');
  check(JSON.stringify(plan.deferred)==='[10]', 'candidate cap');
  check(JSON.stringify(plan.skipped.map(x=>x.number).sort((a,b)=>a-b))==='[3,4,6,7,8]', 'draft, unknown, incomplete, duplicate, moving head');
  let stopped = false;
  try { await planFor(fixture({moveMain:true})); } catch (e) { stopped = e.message.includes('Main moved'); }
  check(stopped, 'moving main fails closed');
  stopped = false;
  try { await page(async()=>Array(100).fill({}), '/pulls', 1); } catch (e) { stopped = e.message.includes('Pagination'); }
  check(stopped, 'pagination bound fails closed');
  check(summary(plan).includes('NOT a merge-tree check') && summary(plan).includes(hash(1)), 'report labels and exact heads');
  check(plan.baseCi.successful, 'exact successful main CI');
  const held = await planFor(fixture({ciConclusion:'failure'}));
  check(!held.baseCi.successful && summary(held).includes('**HOLD:**'), 'failed main CI holds the plan');
  const missing = await planFor(fixture({missingCi:true}));
  check(!missing.baseCi.successful && summary(missing).includes('**HOLD:**'), 'missing main CI holds the plan');
  const capped = firstFit(Array.from({length: 7}, (_, i) => candidate(i + 1, ['unique'+i, CHANGELOG])));
  check(capped.length === 2 && capped[0].length === 5 && capped[1].length === 2, 'batch cap and changelog exception');
  check(capped[0].every(p => p.changelog) && summary({...plan, groups:capped}).includes('CHANGELOG: inspect'), 'changelog warning');
  check(summary({...plan, groups:capped}).includes('**HOLD:** shared changelog'), 'shared changelog holds batch');
  const badPr = fixture();
  const blocked = await planFor(async path => path.includes('event=pull_request') && path.includes('head_sha='+hash(1)) ? {workflow_runs:[]} : badPr(path));
  check(blocked.skipped.some(p=>p.number===1 && p.reason.includes('PR CI')), 'missing per-PR CI skips');
  return `${checks} synthetic checks passed (no network)`;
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
        'User-Agent': 'read-only-merge-planner'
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
    if (!REPO || !APPROVERS.length || !CHANGELOG || process.env.GITHUB_REF !== `refs/heads/${BRANCH}`)
      throw Error('Expected default branch and configured repository, approvers and changelog');
    const token = process.env.GITHUB_TOKEN;
    if (!token) throw Error('Missing read-only GITHUB_TOKEN');
    const maxCandidates = Number(process.env.MAX_CANDIDATES ?? '20');
    const plan = await buildPlan(apiClient(token), maxCandidates);
    if (plan.base !== process.env.GITHUB_SHA) throw Error('Default branch moved since dispatch; rerun planner');
    const report = summary(plan);
    console.log(report);
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, report, 'utf8');
  }
} catch (error) {
  console.error('No usable plan:', error instanceof Error ? error.message : 'unknown failure');
  process.exitCode = 1;
}
