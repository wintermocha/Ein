import test from 'node:test';
import assert from 'node:assert/strict';
import { hasApprovals, observation, plan, reconcile } from '../.github/scripts/ein-merge-gates.mjs';

const repo = { id: 1473262063 };
const head = 'a'.repeat(40), merge = 'b'.repeat(40), base = 'c'.repeat(40), old = 'd'.repeat(40);
const alice = 365796746, bob = 365797059;
const review = (id, user, state = 'APPROVED', commit = head) => ({
  id, user: { id: user }, state, commit_id: commit, submitted_at: '2026-12-07T12:00:00Z',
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
  assert.equal(observation(pr('main', { mergeable: null })).pass, false);
  assert.equal(observation(pr('main', { merge_commit_sha: head })), null);
  assert.equal(observation(pr('main', { merge_commit_sha: base })), null);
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
});

test('grouping rejects shared SHA on same base and instability, never asks for the head', () => {
  const main = observation(pr());
  const dev = observation(pr('dev'), good);
  assert.deepEqual(plan([dev, main], [main, dev]).map(x => [x.name, x.sha, x.pass]),
    [['ein/main-source', merge, true], ['ein/two-reviewer-approvals', merge, true]]);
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
      return { app: { id: 6091254 }, head_sha: merge, ...data };
    }
    throw Error('unexpected fake URL');
  } };
}
const existing = (id = 13, conclusion = 'success') => ({
  id, name: 'ein/two-reviewer-approvals', status: 'completed', conclusion,
  external_id: 'ein/two-reviewer-approvals:' + merge, app: { id: 6091254 }, head_sha: merge,
});

test('live reconcile creates only on merge SHA; missing/ambiguous SHA never writes head fallback', async () => {
  const m = mock({ observed: pr('dev') });
  assert.equal(await reconcile(m.api), 1);
  assert.equal(m.writes[0].data.conclusion, 'success');
  assert.equal(m.writes[0].data.head_sha, merge);
  const no = mock({ observed: pr('dev', {merge_commit_sha: null}) });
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
