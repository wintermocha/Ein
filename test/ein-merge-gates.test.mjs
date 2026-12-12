import test from 'node:test';
import assert from 'node:assert/strict';
import { hasApprovals, observation, plan, reconcile } from '../.github/scripts/ein-merge-gates.mjs';

const repo = { id: 1473262063 };
const head = 'a'.repeat(40), merge = 'b'.repeat(40), base = 'c'.repeat(40), old = 'd'.repeat(40);
const alice = 365796746, bob = 365797059;
const carol = { id: 367179613, login: 'ein-reviewer-3[bot]', type: 'Bot' };
const review = (id, user, state = 'APPROVED', commit = head) => ({
  id, user: typeof user === 'object' ? user : { id: user, type: 'Bot' }, state, commit_id: commit,
  submitted_at: '2026-12-07T12:00:00Z',
});
const good = [review(1, alice), review(2, bob)];
const pr = (ref = 'main', opts = {}) => ({
  number: 7, head: { sha: head, repo, ref: 'dev' }, base: { sha: base, repo, ref },
  state: 'open', draft: false, mergeable: true, merge_commit_sha: merge, ...opts,
});

test('main only accepts same-repository dev; alias from fork blocked', () => {
  assert.equal(observation(pr()).pass, true);
  assert.equal(observation(pr('main', { head: { sha: head, ref: 'dev', repo: {id: 1} } })).pass, false);
  assert.equal(observation(pr('main', { head: { sha: head, ref: 'other', repo } })).pass, false);
  assert.equal(observation(pr('main', { draft: true })).pass, false);
  assert.equal(observation(pr('main', { mergeable: null, merge_commit_sha: null })).pass, true);
  assert.equal(observation(pr('main', { head: { sha: base, repo, ref: 'dev' } })).pass, false);
  assert.equal(observation(pr('main', { head: { sha: null, repo, ref: 'dev' } })), null);
  assert.equal(observation(pr('main', { head: { sha: 'invalid', repo, ref: 'dev' } })), null);
});

test('approvals require exact identities and same head; fresh decisive state wins', () => {
  assert.equal(hasApprovals(good, head), true);
  assert.equal(hasApprovals([review(1, alice), review(2, 3)], head), false);
  assert.equal(hasApprovals([review(1, alice), review(2, bob, 'APPROVED', old)], head), false);
  assert.equal(hasApprovals([review(4, alice, 'DISMISSED'), ...good], head), false);
  assert.equal(hasApprovals([review(4, alice, 'CHANGES_REQUESTED'), ...good], head), false);
  assert.equal(hasApprovals([review(4, alice, 'COMMENTED'), ...good], head), true);
  assert.equal(hasApprovals([review(4, alice, 'UNKNOWN'), ...good], head), false);
  assert.equal(observation(pr('dev'), good).pass, true);
  assert.equal(observation(pr('dev'), [good[0]]).pass, false);
  // Any two of the three reviewer bots approving the current head pass.
  assert.equal(hasApprovals([review(1, alice), review(2, carol)], head), true);
  assert.equal(hasApprovals([review(1, bob), review(2, carol)], head), true);
  assert.equal(hasApprovals([review(1, carol)], head), false);
  assert.equal(hasApprovals([review(1, alice), review(2, carol, 'APPROVED', old)], head), false);
  assert.equal(hasApprovals([review(3, carol, 'CHANGES_REQUESTED'),
    review(1, alice), review(2, bob)], head), true);
  assert.equal(hasApprovals([review(3, carol, 'DISMISSED'),
    review(1, alice), review(2, bob, 'APPROVED', old)], head), false);
  // Login alone never counts: fixed numeric ID and Bot type are both required.
  assert.equal(hasApprovals([review(1, alice),
    review(2, { id: 999, login: 'ein-reviewer-3[bot]', type: 'Bot' })], head), false);
  assert.equal(hasApprovals([review(1, alice),
    review(2, { id: carol.id, login: carol.login, type: 'User' })], head), false);
});

test('a later bodied COMMENTED review on the head voids that bot approval; thread replies do not', () => {
  const at = (n, r) => ({ ...r, submitted_at: `2026-12-07T12:00:0${n}Z` });
  const comment = (id, user, body, commit = head) => ({ ...review(id, user, 'COMMENTED', commit), body });
  // Approve -> correcting comment: the approval no longer counts, so alice + carol fail.
  assert.equal(hasApprovals([at(1, review(1, alice)), at(2, review(2, carol)),
    at(3, comment(3, alice, 'Do not merge before the P1 is fixed'))], head), false);
  // The same sequence delivered out of order is ordered by submitted_at, not array position.
  assert.equal(hasApprovals([at(3, comment(3, alice, 'Do not merge')), at(2, review(2, carol)),
    at(1, review(1, alice))], head), false);
  // Without a later comment the 2-of-3 path still passes, also with an earlier comment.
  assert.equal(hasApprovals([at(1, review(1, alice)), at(2, review(2, carol))], head), true);
  assert.equal(hasApprovals([at(1, comment(1, alice, 'Looks risky')), at(2, review(2, alice)),
    at(3, review(3, carol))], head), true);
  // Approve -> comment -> re-approve: the last approval counts.
  assert.equal(hasApprovals([at(1, review(1, alice)), at(2, comment(2, alice, 'Do not merge')),
    at(3, review(3, alice)), at(4, review(4, carol))], head), true);
  // Empty-body COMMENTED reviews (review-thread replies) and comments on other commits do not void.
  assert.equal(hasApprovals([at(1, review(1, alice)), at(2, review(2, carol)),
    at(3, comment(3, alice, ''))], head), true);
  assert.equal(hasApprovals([at(1, review(1, alice)), at(2, review(2, carol)),
    at(3, comment(3, alice, '  \n'))], head), true);
  assert.equal(hasApprovals([at(1, review(1, alice)), at(2, review(2, carol)),
    at(3, comment(3, alice, 'Do not merge', old))], head), true);
  // A comment from one bot never voids another bot's approval.
  assert.equal(hasApprovals([at(1, review(1, alice)), at(2, review(2, carol)),
    at(3, comment(3, bob, 'Do not merge'))], head), true);
});

test('grouping rejects shared head SHA on same base and instability', () => {
  const main = observation(pr());
  const dev = observation(pr('dev'), good);
  assert.deepEqual(plan([dev, main], [main, dev]).map(x => [x.name, x.sha, x.pass]),
    [['ein/main-source', head, true], ['ein/two-reviewer-approvals', head, true]]);
  assert.equal(plan([main, { ...main, number: 9 }], [main])[0].pass, false);
  assert.equal(plan([main], [{ ...main, number: 9 }])[0].pass, false);
  assert.equal(plan([main], [{ ...main, baseSHA: old }])[0].pass, false);
  assert.equal(plan([main], [{ ...main, pass: false }])[0].pass, false);
  assert.equal(plan([main], [])[0].pass, false);
});

function mock({ observed = pr(), reviewResults = good, existing = [], fail = false } = {}) {
  const writes = [];
  return { writes, api: async (route, data, method) => {
    if (route.startsWith('/pulls?')) return route.includes('base=' + observed.base.ref) ? [{number: observed.number}] : [];
    if (route.includes('/reviews?')) return reviewResults;
    if (route === '/pulls/' + observed.number) return observed;
    if (route.startsWith('/commits/')) {
      if (fail) throw Error('fake API denial');
      return { check_runs: existing };
    }
    if (route.startsWith('/check-runs')) {
      writes.push({ route, data, method });
      return { app: { id: 6091254 }, head_sha: head, ...data };
    }
    throw Error('unexpected fake URL');
  } };
}
const existing = (id = 13, conclusion = 'success') => ({
  id, name: 'ein/two-reviewer-approvals', status: 'completed', conclusion,
  external_id: 'ein/two-reviewer-approvals:' + head, app: { id: 6091254 }, head_sha: head,
});

test('live reconcile creates check-run on PR head SHA; missing/invalid head SHA never writes', async () => {
  const m = mock({ observed: pr('dev') });
  assert.equal(await reconcile(m.api), 1);
  assert.equal(m.writes[0].data.conclusion, 'success');
  assert.equal(m.writes[0].data.head_sha, head);
  assert.match(m.writes[0].data.output.title, /advisory/);
  assert.match(m.writes[0].data.output.summary, /Advisory check only/);
  const no = mock({ observed: pr('dev', { head: { sha: null, repo, ref: 'dev' } }) });
  assert.equal(await reconcile(no.api), 0);
  assert.equal(no.writes.length, 0);
});

test('reconcile downgrades own prior success after dismissal, leaves other Apps alone', async () => {
  const foreign = { ...existing(), app: { id: 999 }, id: 900 };
  const m = mock({ observed: pr('dev'), reviewResults: [good[0], review(5, bob, 'DISMISSED')], existing: [foreign, existing()] });
  assert.equal(await reconcile(m.api), 1);
  assert.equal(m.writes.length, 1);
  assert.equal(m.writes[0].method, 'PATCH');
  assert.equal(m.writes[0].route, '/check-runs/13');
  assert.equal(m.writes[0].data.conclusion, 'failure');
});

test('duplicate own checks cannot yield success; identity conflict and API failures never write', async () => {
  const inputs = { observed: pr('dev') };
  const m = mock({ ...inputs, existing: [existing(1), existing(2)] });
  assert.equal(await reconcile(m.api), 1);
  assert.deepEqual(m.writes.map(x => x.data.conclusion), ['failure', 'failure']);
  for (const extra of [{fail:true}, {existing:[{ ...existing(), external_id: '' }]}]) {
    const no = mock({ ...inputs, ...extra });
    await assert.rejects(reconcile(no.api));
    assert.equal(no.writes.length, 0);
  }
});

function multiMock({ listings, recentListings = () => [], detail, reviews = {}, checks = {} }) {
  const writes = [];
  const listCalls = { main: 0, dev: 0 };
  return {
    writes,
    api: async (route, data, method) => {
      if (route.startsWith('/pulls?state=all')) {
        return recentListings();
      }
      if (route.startsWith('/pulls?')) {
        const baseRef = route.includes('base=main') ? 'main' : 'dev';
        const pass = listCalls[baseRef]++;
        return listings(baseRef, pass).map(number => ({ number }));
      }
      const revMatch = route.match(/^\/pulls\/(\d+)\/reviews\?/);
      if (revMatch) return reviews[Number(revMatch[1])] ?? good;
      const prMatch = route.match(/^\/pulls\/(\d+)$/);
      if (prMatch) return detail(Number(prMatch[1]));
      const checkMatch = route.match(/^\/commits\/([a-f0-9]{40})\/check-runs\?/);
      if (checkMatch) {
        const wantName = new URL('https://x' + route).searchParams.get('check_name');
        const list = (checks[checkMatch[1]] ?? []).filter(c => !wantName || c.name === wantName);
        return { check_runs: list };
      }
      if (route.startsWith('/check-runs')) {
        writes.push({ route, data, method });
        return { app: { id: 6091254 }, head_sha: data.external_id.split(':')[1], ...data };
      }
      throw Error('unexpected fake URL: ' + route);
    },
  };
}

test('uncertain PR without valid head SHA leaves unrelated valid PR checks intact', async () => {
  const h1 = '1'.repeat(40), h2 = '2'.repeat(40);
  const devValid = pr('dev', { number: 10, head: { sha: h1, repo, ref: 'feat-10' } });
  const mainValid = pr('main', { number: 11, head: { sha: h2, repo, ref: 'dev' }, mergeable: null, merge_commit_sha: null });
  const devUncertain = pr('dev', { number: 12, head: { sha: null, repo, ref: 'feat-12' } });
  const m = multiMock({
    listings: ref => (ref === 'main' ? [11] : [10, 12]),
    detail: num => ({ 10: devValid, 11: mainValid, 12: devUncertain }[num]),
    reviews: { 10: [review(1, alice, 'APPROVED', h1), review(2, bob, 'APPROVED', h1)] },
    checks: {
      [h1]: [{
        id: 50, name: 'ein/two-reviewer-approvals', status: 'completed', conclusion: 'success',
        external_id: 'ein/two-reviewer-approvals:' + h1, app: { id: 6091254 }, head_sha: h1,
      }],
    },
  });
  assert.equal(await reconcile(m.api), 2);
  assert.equal(m.writes.length, 1);
  assert.equal(m.writes[0].method, 'POST');
  assert.equal(m.writes[0].data.head_sha, h2);
  assert.equal(m.writes[0].data.name, 'ein/main-source');
  assert.equal(m.writes[0].data.conclusion, 'success');
});

test('shared head SHA collision fails only the colliding SHA while distinct PR passes', async () => {
  const shared = '3'.repeat(40), clean = '4'.repeat(40);
  const m = multiMock({
    listings: ref => (ref === 'dev' ? [20, 21, 22] : []),
    detail: num => ({
      20: pr('dev', { number: 20, head: { sha: shared, repo, ref: 'feat-20' } }),
      21: pr('dev', { number: 21, head: { sha: shared, repo, ref: 'feat-21' } }),
      22: pr('dev', { number: 22, head: { sha: clean, repo, ref: 'feat-22' } }),
    }[num]),
    reviews: {
      20: [review(1, alice, 'APPROVED', shared), review(2, bob, 'APPROVED', shared)],
      21: [review(3, alice, 'APPROVED', shared), review(4, bob, 'APPROVED', shared)],
      22: [review(5, alice, 'APPROVED', clean), review(6, bob, 'APPROVED', clean)],
    },
  });
  assert.equal(await reconcile(m.api), 2);
  const bySHA = Object.fromEntries(m.writes.map(w => [w.data.head_sha, w.data.conclusion]));
  assert.deepEqual(bySHA, { [shared]: 'failure', [clean]: 'success' });
});

test('transient head SHA loss or base change fails only that SHA while other PRs succeed', async () => {
  const clean = '5'.repeat(40), vanishing = '6'.repeat(40), retargeted = '7'.repeat(40);
  const calls = { 31: 0, 32: 0 };
  const m = multiMock({
    listings: ref => (ref === 'dev' ? [30, 31, 32] : []),
    detail: num => {
      if (num === 30) return pr('dev', { number: 30, head: { sha: clean, repo, ref: 'feat-30' } });
      if (num === 31) {
        const count = calls[31]++;
        return pr('dev', { number: 31, head: { sha: count === 0 ? vanishing : null, repo, ref: 'feat-31' } });
      }
      if (num === 32) {
        const count = calls[32]++;
        return pr(count === 0 ? 'dev' : 'main', { number: 32, head: { sha: retargeted, repo, ref: 'dev' } });
      }
    },
    reviews: {
      30: [review(1, alice, 'APPROVED', clean), review(2, bob, 'APPROVED', clean)],
      31: [review(3, alice, 'APPROVED', vanishing), review(4, bob, 'APPROVED', vanishing)],
      32: [review(5, alice, 'APPROVED', retargeted), review(6, bob, 'APPROVED', retargeted)],
    },
  });
  assert.equal(await reconcile(m.api), 4);
  const byKey = Object.fromEntries(m.writes.map(w => [w.data.external_id, w.data.conclusion]));
  assert.deepEqual(byKey, {
    ['ein/two-reviewer-approvals:' + clean]: 'success',
    ['ein/two-reviewer-approvals:' + vanishing]: 'failure',
    ['ein/two-reviewer-approvals:' + retargeted]: 'failure',
    ['ein/main-source:' + retargeted]: 'failure',
  });
});

test('closed PRs (both merged and unmerged) revoke prior success while unchecked or already-failed checks stay untouched', async () => {
  const revokedDev = '8'.repeat(40), revokedMain = '9'.repeat(40), mergedDev = 'a'.repeat(39) + '1',
    mergedMain = 'a'.repeat(39) + '3', unchecked = 'a'.repeat(39) + '2', alreadyFailed = 'a'.repeat(39) + '4';
  const m = multiMock({
    listings: () => [],
    recentListings: () => [
      pr('dev', { number: 40, state: 'closed', merged_at: null, head: { sha: revokedDev, repo, ref: 'feat-40' } }),
      pr('dev', { number: 41, state: 'closed', merged_at: '2026-12-07T12:00:00Z', head: { sha: mergedDev, repo, ref: 'feat-41' } }),
      pr('dev', { number: 42, state: 'closed', merged_at: null, head: { sha: unchecked, repo, ref: 'feat-42' } }),
      pr('main', { number: 43, state: 'closed', merged_at: null, head: { sha: revokedMain, repo, ref: 'dev' } }),
      pr('main', { number: 44, state: 'closed', merged_at: '2026-12-07T12:05:00Z', head: { sha: mergedMain, repo, ref: 'dev' } }),
      pr('dev', { number: 45, state: 'closed', merged_at: null, head: { sha: alreadyFailed, repo, ref: 'feat-45' } }),
    ],
    detail: () => { throw Error('should not fetch closed PR details'); },
    checks: {
      [revokedDev]: [
        {
          id: 70, name: 'ein/two-reviewer-approvals', status: 'completed', conclusion: 'success',
          external_id: 'ein/two-reviewer-approvals:' + revokedDev, app: { id: 6091254 }, head_sha: revokedDev,
        },
        {
          id: 79, name: 'ein/two-reviewer-approvals', status: 'completed', conclusion: 'success',
          external_id: 'ein/two-reviewer-approvals:' + revokedDev, app: { id: 999 }, head_sha: revokedDev,
        },
      ],
      [revokedMain]: [{
        id: 71, name: 'ein/main-source', status: 'completed', conclusion: 'success',
        external_id: 'ein/main-source:' + revokedMain, app: { id: 6091254 }, head_sha: revokedMain,
      }],
      [mergedDev]: [{
        id: 72, name: 'ein/two-reviewer-approvals', status: 'completed', conclusion: 'success',
        external_id: 'ein/two-reviewer-approvals:' + mergedDev, app: { id: 6091254 }, head_sha: mergedDev,
      }],
      [mergedMain]: [{
        id: 73, name: 'ein/main-source', status: 'completed', conclusion: 'success',
        external_id: 'ein/main-source:' + mergedMain, app: { id: 6091254 }, head_sha: mergedMain,
      }],
      [alreadyFailed]: [{
        id: 74, name: 'ein/two-reviewer-approvals', status: 'completed', conclusion: 'failure',
        external_id: 'ein/two-reviewer-approvals:' + alreadyFailed, app: { id: 6091254 }, head_sha: alreadyFailed,
      }],
    },
  });
  assert.equal(await reconcile(m.api), 0);
  assert.deepEqual(m.writes.map(w => [w.method, w.route, w.data.conclusion]), [
    ['PATCH', '/check-runs/70', 'failure'],
    ['PATCH', '/check-runs/71', 'failure'],
    ['PATCH', '/check-runs/72', 'failure'],
    ['PATCH', '/check-runs/73', 'failure'],
  ]);
  for (const w of m.writes) {
    assert.match(w.data.output.title, /advisory/);
  }
});

test('closed or merged PR does not revoke active open PR check on same head SHA and base, only other base', async () => {
  const shared = 'b'.repeat(39) + '0';
  const m = multiMock({
    listings: ref => (ref === 'dev' ? [50] : []),
    recentListings: () => [
      pr('dev', { number: 51, state: 'closed', merged_at: '2026-12-07T12:00:00Z', head: { sha: shared, repo, ref: 'feat-51' } }),
      pr('main', { number: 52, state: 'closed', merged_at: null, head: { sha: shared, repo, ref: 'dev' } }),
    ],
    detail: num => pr('dev', { number: num, head: { sha: shared, repo, ref: 'feat-50' } }),
    reviews: { 50: [review(1, alice, 'APPROVED', shared), review(2, bob, 'APPROVED', shared)] },
    checks: {
      [shared]: [
        {
          id: 80, name: 'ein/main-source', status: 'completed', conclusion: 'success',
          external_id: 'ein/main-source:' + shared, app: { id: 6091254 }, head_sha: shared,
        },
        {
          id: 81, name: 'ein/two-reviewer-approvals', status: 'completed', conclusion: 'success',
          external_id: 'ein/two-reviewer-approvals:' + shared, app: { id: 6091254 }, head_sha: shared,
        },
      ],
    },
  });
  assert.equal(await reconcile(m.api), 1);
  assert.deepEqual(m.writes.map(w => [w.method, w.route, w.data.name, w.data.conclusion]), [
    ['PATCH', '/check-runs/80', 'ein/main-source', 'failure'],
  ]);
});

test('retargeted PR (closed or open, including non-protected base) revokes prior gate check from previous base', async () => {
  const closedRetarget = 'c'.repeat(39) + '0';
  const openOtherBase = 'c'.repeat(39) + '1';
  const openMainFromDev = 'c'.repeat(39) + '2';
  const m = multiMock({
    listings: ref => (ref === 'main' ? [62] : []),
    recentListings: () => [
      pr('main', { number: 60, state: 'closed', merged_at: null, head: { sha: closedRetarget, repo, ref: 'feat-60' } }),
      pr('feature-base', { number: 61, state: 'open', head: { sha: openOtherBase, repo, ref: 'feat-61' } }),
      pr('main', { number: 62, state: 'open', head: { sha: openMainFromDev, repo, ref: 'dev' } }),
    ],
    detail: num => pr('main', { number: num, head: { sha: openMainFromDev, repo, ref: 'dev' } }),
    checks: {
      [closedRetarget]: [{
        id: 90, name: 'ein/two-reviewer-approvals', status: 'completed', conclusion: 'success',
        external_id: 'ein/two-reviewer-approvals:' + closedRetarget, app: { id: 6091254 }, head_sha: closedRetarget,
      }],
      [openOtherBase]: [{
        id: 91, name: 'ein/two-reviewer-approvals', status: 'completed', conclusion: 'success',
        external_id: 'ein/two-reviewer-approvals:' + openOtherBase, app: { id: 6091254 }, head_sha: openOtherBase,
      }],
      [openMainFromDev]: [{
        id: 92, name: 'ein/two-reviewer-approvals', status: 'completed', conclusion: 'success',
        external_id: 'ein/two-reviewer-approvals:' + openMainFromDev, app: { id: 6091254 }, head_sha: openMainFromDev,
      }],
    },
  });
  assert.equal(await reconcile(m.api), 1);
  assert.deepEqual(m.writes.map(w => [w.method, w.route, w.data.name, w.data.head_sha ?? null, w.data.conclusion]), [
    ['POST', '/check-runs', 'ein/main-source', openMainFromDev, 'success'],
    ['PATCH', '/check-runs/90', 'ein/two-reviewer-approvals', null, 'failure'],
    ['PATCH', '/check-runs/91', 'ein/two-reviewer-approvals', null, 'failure'],
    ['PATCH', '/check-runs/92', 'ein/two-reviewer-approvals', null, 'failure'],
  ]);
});

test('superseded approved commit on open dev PR revokes prior success after synchronize', async () => {
  const oldSHA = 'd'.repeat(39) + '0', newSHA = 'd'.repeat(39) + '1';
  const draftOldSHA = 'd'.repeat(39) + '2', draftNewSHA = 'd'.repeat(39) + '3';
  const m = multiMock({
    listings: ref => (ref === 'dev' ? [70, 71] : []),
    detail: num => (num === 70
      ? pr('dev', { number: 70, head: { sha: newSHA, repo, ref: 'feat-70' } })
      : pr('dev', { number: 71, draft: true, head: { sha: draftNewSHA, repo, ref: 'feat-71' } })),
    reviews: {
      70: [review(1, alice, 'APPROVED', oldSHA), review(2, bob, 'APPROVED', oldSHA)],
      71: [review(3, alice, 'APPROVED', draftOldSHA)],
    },
    checks: {
      [oldSHA]: [{
        id: 100, name: 'ein/two-reviewer-approvals', status: 'completed', conclusion: 'success',
        external_id: 'ein/two-reviewer-approvals:' + oldSHA, app: { id: 6091254 }, head_sha: oldSHA,
      }],
      [draftOldSHA]: [{
        id: 101, name: 'ein/two-reviewer-approvals', status: 'completed', conclusion: 'success',
        external_id: 'ein/two-reviewer-approvals:' + draftOldSHA, app: { id: 6091254 }, head_sha: draftOldSHA,
      }],
    },
  });
  assert.equal(await reconcile(m.api), 2);
  assert.deepEqual(m.writes.map(w => [w.method, w.route, w.data.head_sha ?? null, w.data.conclusion]), [
    ['POST', '/check-runs', newSHA, 'failure'],
    ['POST', '/check-runs', draftNewSHA, 'failure'],
    ['PATCH', '/check-runs/100', null, 'failure'],
    ['PATCH', '/check-runs/101', null, 'failure'],
  ]);
});
