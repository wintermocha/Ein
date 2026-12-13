import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRequest, resolveChecked } from '../.github/scripts/ein-review-resolver-3.mjs';

const date = '2026-12-07T12:00:00Z';
const snapshot = { pr: 142, head: 'a'.repeat(40), base: 'b'.repeat(40), thread: 'PRRT_thread',
  comments: ['PRRC_root', 'PRRC_middle', 'PRRC_last'].map(id => ({ id, updatedAt: date })) };
const bot = {login: 'ein-reviewer-3[bot]', databaseId: 367179613};
const human = {login: 'wintermocha', databaseId: 13357256};
function example() {
  return { id: snapshot.thread, isResolved: false,
    pullRequest: { number: snapshot.pr, state: 'OPEN', isDraft: false, headRefOid: snapshot.head,
      baseRefOid: snapshot.base, repository: { nameWithOwner: 'wintermocha/Ein' } },
    comments: { totalCount: 3, nodes: snapshot.comments.map((c, i) => ({ ...c, author: i ? human : bot })) } };
}
function api(node, result = { id: snapshot.thread, isResolved: true, resolvedBy: bot }) {
  const writes = [];
  const statements = [];
  return { writes, statements, call: async (statement, vars) => {
    statements.push(statement);
    assert.deepEqual(vars, {id: snapshot.thread});
    if (statement.startsWith('query')) return {node};
    writes.push(vars.id);
    return {resolveReviewThread: {thread: result}};
  } };
}

test('strict request accepts exactly the reviewed snapshot', () => {
  assert.deepEqual(parseRequest(JSON.stringify(snapshot)), snapshot);
  for (const x of [{ ...snapshot, pr: '142' }, { ...snapshot, repo: 'other' },
    { ...snapshot, comments: null }, { ...snapshot, comments: [{ id: 'x', updatedAt: date }] },
    { ...snapshot, comments: [snapshot.comments[0], snapshot.comments[0]] }])
    assert.throws(() => parseRequest(JSON.stringify(x)));
});
test('resolves exactly one bot-authored thread and verifies the bot identity', async () => {
  const m = api(example());
  assert.equal(await resolveChecked(snapshot, m.call), 'resolved-by-bot');
  assert.deepEqual(m.writes, [snapshot.thread]);
  // resolvedBy is concretely User in the schema; a Bot fragment there is invalid.
  for (const statement of m.statements) {
    assert.match(statement, /resolvedBy\{login databaseId\}/);
    assert.doesNotMatch(statement, /resolvedBy\{login \.\.\. on Bot/);
  }
});
test('refuses other authors, repository, PR, head, base, drafts and closed PRs', async () => {
  for (const mutate of [t => t.comments.nodes[0].author = human, t => t.pullRequest.repository.nameWithOwner = 'other/Ein',
    t => t.pullRequest.number++, t => t.pullRequest.headRefOid = 'c'.repeat(40), t => t.pullRequest.baseRefOid = 'd'.repeat(40),
    t => t.pullRequest.isDraft = true, t => t.pullRequest.state = 'MERGED']) {
    const t = example(); mutate(t);
    const m = api(t);
    await assert.rejects(resolveChecked(snapshot, m.call), /snapshot changed/);
    assert.equal(m.writes.length, 0);
  }
});
test('refuses an edited middle comment, a reply after review and a reordered discussion', async () => {
  for (const mutate of [t => t.comments.nodes[1].updatedAt = '2026-12-07T12:01:00Z',
    t => t.comments.totalCount++, t => t.comments.nodes.reverse()]) {
    const t = example(); mutate(t);
    const m = api(t);
    await assert.rejects(resolveChecked(snapshot, m.call), /snapshot changed/);
    assert.equal(m.writes.length, 0);
  }
});
test('preserves previously resolved threads and their recorded actor', async () => {
  for (const [actor, status] of [[human, 'already-resolved'], [bot, 'already-resolved-by-bot']]) {
    const m = api({ ...example(), isResolved: true, resolvedBy: actor });
    assert.equal(await resolveChecked(snapshot, m.call), status);
    assert.equal(m.writes.length, 0);
  }
});
test('never reports success for a wrong actor, wrong thread or unresolved response', async () => {
  for (const output of [{ id: snapshot.thread, isResolved: true, resolvedBy: human },
    { id: 'PRRT_other', isResolved: true, resolvedBy: bot }, { id: snapshot.thread, isResolved: false, resolvedBy: bot }]) {
    const m = api(example(), output);
    await assert.rejects(resolveChecked(snapshot, m.call), /Cannot verify/);
    assert.equal(m.writes.length, 1);
  }
});

test('comments snapshot is optional: omitted or empty resolves from the lookup alone', async () => {
  const { comments, ...bare } = snapshot;
  assert.deepEqual(parseRequest(JSON.stringify(bare)), bare);
  assert.deepEqual(parseRequest(JSON.stringify({ ...bare, comments: [] })), { ...bare, comments: [] });
  for (const request of [bare, { ...bare, comments: [] }]) {
    const m = api(example());
    assert.equal(await resolveChecked(request, m.call), 'resolved-by-bot');
    assert.deepEqual(m.writes, [snapshot.thread]);
  }
});
test('without a snapshot, other authors and head changes are still refused', async () => {
  const { comments, ...bare } = snapshot;
  for (const mutate of [t => t.comments.nodes[0].author = human,
    t => t.pullRequest.headRefOid = 'c'.repeat(40), t => t.pullRequest.isDraft = true,
    t => t.comments.totalCount = 51]) {
    const t = example(); mutate(t);
    const m = api(t);
    await assert.rejects(resolveChecked(bare, m.call), /snapshot changed/);
    assert.equal(m.writes.length, 0);
  }
});
