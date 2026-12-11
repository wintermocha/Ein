import { sign } from 'node:crypto';
import { pathToFileURL } from 'node:url';

// Advisory PR status indicators only: checks are keyed on pr.head.sha and must NOT
// be enabled as mandatory GitHub Ruleset required status checks, because commit-keyed
// checks can be shared across PRs and cannot enforce per-PR conditions at merge time.
const repo = 'wintermocha/Ein';
const repoID = 1473262063;
const appID = 6091254;
const reviewers = [365796746, 365797059, 367179613];
const requiredApprovals = 2;
const reviewerIndex = review => review.user?.type === 'Bot'
  ? reviewers.indexOf(review.user.id) : -1;
const shaRE = /^[a-f0-9]{40}$/;
const nameFor = { main: 'ein/main-source', dev: 'ein/two-reviewer-approvals' };
const gateNames = Object.values(nameFor);
const gateNameSet = new Set(gateNames);
const interval = 12;
const maxPages = 20;
const recentLimit = 30;

// GitHub never dismisses an approval because of a later COMMENTED review, so a bot that
// corrects itself in a review body would otherwise keep counting. Only a COMMENTED review
// with a body on the current head voids it; the empty-body COMMENTED reviews GitHub creates
// for plain review-thread replies do not.
const voidingComment = (review, head) => review.state === 'COMMENTED' &&
  review.commit_id === head && typeof review.body === 'string' && review.body.trim() !== '';

export function hasApprovals(reviews, head) {
  const states = new Map();
  for (const review of reviews) {
    const reviewer = reviewerIndex(review);
    if (reviewer < 0) continue;
    if (review.state === 'PENDING' || (review.state === 'COMMENTED' && !voidingComment(review, head))) continue;
    if (!['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED', 'COMMENTED'].includes(review.state) ||
        !Number.isSafeInteger(review.id) || !Number.isFinite(Date.parse(review.submitted_at)) ||
        !shaRE.test(review.commit_id ?? '')) return false;
    // A review of some other commit is not a current approval. A newer decisive review,
    // dismissal or voiding comment can only block, not bless, this head. Reviews are
    // ordered by submitted_at with the id as tiebreaker, never by API response order.
    const old = states.get(reviewer);
    const date = Date.parse(review.submitted_at);
    if (!old || date > old.date || (date === old.date && review.id > old.id)) {
      states.set(reviewer, { date, id: review.id, state: review.state, commit: review.commit_id });
    }
  }
  let approvals = 0;
  for (const latest of states.values())
    if (latest.state === 'APPROVED' && latest.commit === head) approvals++;
  return approvals >= requiredApprovals;
}

function validHeadSHA(pr) {
  const head = pr.head?.sha;
  return shaRE.test(head ?? '') ? head : null;
}

export function observation(pr, reviews = []) {
  const base = pr.base?.ref;
  const head = validHeadSHA(pr);
  if (!Object.hasOwn(nameFor, base) || pr.base?.repo?.id !== repoID ||
      pr.state !== 'open' || !Number.isSafeInteger(pr.number) || !head) return null;
  const eligible = pr.draft === false && shaRE.test(pr.base?.sha ?? '') && head !== pr.base?.sha;
  const pass = eligible && (base === 'main'
    ? pr.head?.repo?.id === repoID && pr.head?.ref === 'dev'
    : hasApprovals(reviews, head));
  return { number: pr.number, base, sha: head, head, baseSHA: pr.base?.sha, pass };
}

export function plan(before, after) {
  const groups = new Map();
  for (const [index, observations] of [before, after].entries()) {
    for (const row of observations) {
      if (!row) continue;
      const name = nameFor[row.base];
      const key = name + ':' + row.sha;
      if (!groups.has(key)) groups.set(key, { name, sha: row.sha, key, cohorts: [[], []] });
      groups.get(key).cohorts[index].push(row);
    }
  }
  return Array.from(groups.values(), ({ cohorts: [a, b], ...group }) => ({
    ...group,
    // Share a single failed check across collisions, ever mint green only for
    // a stable, unique PR observed twice with the same head and base.
    pass: a.length === 1 && b.length === 1 && a[0].pass === true && b[0].pass === true &&
      a[0].number === b[0].number && a[0].head === b[0].head && a[0].baseSHA === b[0].baseSHA,
  })).sort((a, b) => Number(a.pass) - Number(b.pass) || a.key.localeCompare(b.key));
}

async function pages(api, route, member) {
  const all = [];
  for (let page = 1; page <= maxPages; page++) {
    const raw = await api(route + (route.includes('?') ? '&' : '?') + 'per_page=100&page=' + page);
    const items = member ? raw?.[member] : raw;
    if (!Array.isArray(items)) throw Error('Invalid GitHub listing');
    all.push(...items);
    if (items.length < 100) return all;
  }
  throw Error('GitHub listing exceeds the safe pagination budget');
}

async function read(api, staleSHAs = new Set()) {
  const result = [];
  for (const base of ['main', 'dev']) {
    const pulls = await pages(api, '/pulls?state=open&base=' + base);
    const unique = new Set();
    for (const { number } of pulls) {
      if (!Number.isSafeInteger(number) || number < 1 || unique.has(number)) throw Error('Invalid or unstable PR listing');
      unique.add(number);
      const pr = await api('/pulls/' + number);
      if (pr.number !== number) throw Error('Invalid PR response');
      if (pr.state !== 'open') {
        if (pr.base?.repo?.id === repoID) {
          const head = validHeadSHA(pr);
          if (head) staleSHAs.add(head);
        }
        continue;
      }
      if (pr.base?.ref !== base) {
        if (pr.base?.repo?.id === repoID) {
          const head = validHeadSHA(pr);
          if (head) {
            staleSHAs.add(head);
            result.push({ number: pr.number, base, sha: head, head: '', baseSHA: '', pass: false });
            if (Object.hasOwn(nameFor, pr.base?.ref)) {
              result.push({ number: pr.number, base: pr.base.ref, sha: head, head: '', baseSHA: '', pass: false });
            }
          }
        }
        continue;
      }
      const reviews = base === 'dev' ? await pages(api, '/pulls/' + number + '/reviews') : [];
      const row = observation(pr, reviews);
      if (!row) continue;
      for (const review of reviews) {
        if (reviewerIndex(review) >= 0 && review.state === 'APPROVED' &&
            shaRE.test(review.commit_id ?? '') && review.commit_id !== row.head) {
          staleSHAs.add(review.commit_id);
        }
      }
      result.push(row);
    }
  }
  return result;
}

async function readRecentSHAs(api, staleSHAs) {
  const items = await api('/pulls?state=all&sort=updated&direction=desc&per_page=' + recentLimit + '&page=1');
  if (!Array.isArray(items)) throw Error('Invalid GitHub listing');
  for (const pr of items) {
    if (pr?.base?.repo?.id !== repoID) continue;
    const sha = validHeadSHA(pr);
    if (sha) staleSHAs.add(sha);
  }
  return staleSHAs;
}

async function loadOwnChecks(api, target) {
  const checks = await pages(api, '/commits/' + target.sha + '/check-runs?filter=all&check_name=' +
    encodeURIComponent(target.name), 'check_runs');
  const ours = checks.filter(x => x?.app?.id === appID);
  if (ours.some(x => x.head_sha !== target.sha || x.name !== target.name ||
      x.external_id !== target.key || !Number.isSafeInteger(x.id))) throw Error('Conflicting check identity');
  return ours;
}

async function loadOwnChecksForSHA(api, sha) {
  const checks = await pages(api, '/commits/' + sha + '/check-runs?filter=all', 'check_runs');
  const ours = checks.filter(x => x?.app?.id === appID && gateNameSet.has(x.name));
  if (ours.some(x => x.head_sha !== sha || x.external_id !== x.name + ':' + sha || !Number.isSafeInteger(x.id))) {
    throw Error('Conflicting check identity');
  }
  return ours;
}

async function writeCheck(api, target, route, data, method) {
  const check = await api(route, data, method);
  if (check?.app?.id !== appID || check.head_sha !== target.sha || check.name !== target.name ||
      check.external_id !== target.key || check.status !== 'completed' || check.conclusion !== data.conclusion)
    throw Error('GitHub did not confirm the expected check result');
}

export async function reconcile(api) {
  const staleSHAs = new Set();
  const before = await read(api, staleSHAs);
  const after = await read(api, staleSHAs);
  const writes = plan(before, after);
  for (const gate of writes) {
    const ours = await loadOwnChecks(api, gate);
    const pass = gate.pass && ours.length <= 1;
    const conclusion = pass ? 'success' : 'failure';
    const output = {
      title: pass ? 'Ein merge policy observed (advisory)' : 'Ein merge policy not verified (advisory)',
      summary: pass
        ? 'Advisory check only (do not enable as a required ruleset check): one stable pull request satisfied the policy when checked.'
        : 'Advisory check only: at least one required condition was missing, ambiguous, or changed between reads.',
    };
    const value = { name: gate.name, external_id: gate.key, status: 'completed', conclusion, output };
    if (ours.length === 0) await writeCheck(api, gate, '/check-runs', { ...value, head_sha: gate.sha }, 'POST');
    for (const check of ours) {
      if (check.status !== 'completed' || check.conclusion !== conclusion) {
        await writeCheck(api, gate, '/check-runs/' + check.id, { ...value, completed_at: new Date().toISOString() }, 'PATCH');
      }
    }
  }
  const activeKeys = new Set(writes.map(gate => gate.key));
  await readRecentSHAs(api, staleSHAs);
  for (const sha of Array.from(staleSHAs).sort()) {
    if (gateNames.every(name => activeKeys.has(name + ':' + sha))) continue;
    const ours = await loadOwnChecksForSHA(api, sha);
    for (const check of ours) {
      const key = check.name + ':' + sha;
      if (activeKeys.has(key)) continue;
      if (check.status !== 'completed' || check.conclusion !== 'failure') {
        const target = { name: check.name, sha, key };
        const value = {
          name: target.name, external_id: target.key, status: 'completed', conclusion: 'failure',
          output: {
            title: 'Ein merge policy revoked (advisory)',
            summary: 'Advisory check revoked because no active open pull request currently holds this gate target.',
          },
        };
        await writeCheck(api, target, '/check-runs/' + check.id, { ...value, completed_at: new Date().toISOString() }, 'PATCH');
      }
    }
  }
  return writes.length;
}

async function github(path, token, body, method = body === undefined ? 'GET' : 'POST') {
  const res = await fetch('https://api.github.com' + path, {
    method, redirect: 'error', signal: AbortSignal.timeout(interval * 1000),
    headers: { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28', 'user-agent': 'ein-merge-gates',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) throw Error('GitHub request rejected (' + res.status + ')');
  return res.status === 204 ? null : res.json();
}

async function run() {
  const env = process.env;
  if (env.GITHUB_REPOSITORY !== repo || env.GITHUB_REPOSITORY_ID !== String(repoID) ||
      env.GITHUB_REF !== 'refs/heads/main' ||
      !['workflow_dispatch', 'workflow_run', 'schedule'].includes(env.GITHUB_EVENT_NAME) ||
      (env.GITHUB_EVENT_NAME === 'workflow_dispatch' && env.GITHUB_ACTOR !== 'wintermocha')) {
    throw Error('Invalid trusted workflow context');
  }
  const key = env.REVIEWER_APP_KEY;
  delete env.REVIEWER_APP_KEY;
  if (!key) throw Error('No protected App key');
  const now = Math.floor(Date.now() / 1000);
  const b64 = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const claim = b64({ alg: 'RS256', typ: 'JWT' }) + '.' + b64({ iat: now - 60, exp: now + 480, iss: String(appID) });
  const jwt = claim + '.' + sign('RSA-SHA256', Buffer.from(claim), key).toString('base64url');
  const install = await github('/repos/' + repo + '/installation', jwt);
  if (install.app_slug !== 'ein-reviewer-1' || install.app_id !== appID || install.account?.login !== 'wintermocha' ||
      install.repository_selection !== 'selected' || !Number.isSafeInteger(install.id)) throw Error('Unexpected installation');
  const grant = await github('/app/installations/' + install.id + '/access_tokens', jwt,
    { repository_ids: [repoID], permissions: { checks: 'write', pull_requests: 'read' } });
  if (typeof grant.token !== 'string' || !grant.token) throw Error('Missing installation grant');
  try {
    const want = { checks: 'write', pull_requests: 'read' };
    if (grant.permissions?.checks !== want.checks || grant.permissions.pull_requests !== want.pull_requests ||
        Object.entries(grant.permissions).some(([k, v]) => !Object.hasOwn(want, k) && !(k === 'metadata' && v === 'read')) ||
        !Array.isArray(grant.repositories) || grant.repositories.length !== 1 || grant.repositories[0].id !== repoID)
      throw Error('Unexpected grant scope');
    console.log('Reconciled %d check target(s).', await reconcile((path, data, method) =>
      github('/repos/' + repo + path, grant.token, data, method)));
  } finally {
    try { await github('/installation/token', grant.token, undefined, 'DELETE'); }
    catch { /* The installation token is short-lived and never logged. */ }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch(() => {
    console.error('Ein merge checks could not be fully reconciled; do not treat prior green as current.');
    process.exitCode = 1;
  });
}
