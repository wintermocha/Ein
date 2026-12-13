import test from 'node:test';
import assert from 'node:assert/strict';
import { markerFor, parseRequest, replyChecked } from '../.github/scripts/ein-review-replier-3.mjs';

const date = '2026-12-07T12:00:00Z';
const snapshot = { pr: 142, head: 'a'.repeat(40), base: 'b'.repeat(40), thread: 'PRRT_thread',
  comments: [{ id: 'PRRC_root', updatedAt: date }, { id: 'PRRC_reply', updatedAt: date }],
  body: '수정 후에도 같은 문제가 남아 있습니다.' };
const bot = { login: 'ein-reviewer-3[bot]', databaseId: 367179613 };
const human = { login: 'wintermocha', databaseId: 13357256 };
function example() {
  return { id: snapshot.thread, isResolved: false,
    pullRequest: { number: snapshot.pr, state: 'OPEN', isDraft: false, headRefOid: snapshot.head,
      baseRefOid: snapshot.base, repository: { nameWithOwner: 'wintermocha/Ein' } },
    comments: { totalCount: 2, nodes: snapshot.comments.map((c, i) => (
      { ...c, body: 'comment', author: i ? human : bot })) } };
}
function api(node, result) {
  const writes = [];
  return { writes, call: async (statement, vars) => {
    if (statement.startsWith('query')) return { node };
    writes.push(vars);
    return { addPullRequestReviewThreadReply: { comment: result ??
      { id: 'PRRC_new', body: vars.body, author: bot } } };
  } };
}

test('strict request accepts exactly the reviewed snapshot and body', () => {
  assert.deepEqual(parseRequest(JSON.stringify(snapshot)), snapshot);
  for (const x of [{ ...snapshot, body: ' ' }, { ...snapshot, body: 'x ein-reply-3:fake' },
    { ...snapshot, repo: 'other' }, { ...snapshot, comments: null }, { ...snapshot, comments: [] },
    { pr: snapshot.pr, head: snapshot.head, base: snapshot.base, thread: snapshot.thread, body: snapshot.body },
    { ...snapshot, comments: [{ updatedAt: date }] }])
    assert.throws(() => parseRequest(JSON.stringify(x)));
});
test('replies to an unchanged bot-authored thread with a dedupe marker', async () => {
  const m = api(example());
  assert.equal(await replyChecked(snapshot, m.call), 'replied-by-bot');
  assert.equal(m.writes.length, 1);
  assert.equal(m.writes[0].id, snapshot.thread);
  assert.ok(m.writes[0].body.includes(markerFor(snapshot)));
});
test('does not reply twice for the same snapshot', async () => {
  const t = example();
  t.comments.totalCount++;
  t.comments.nodes.push({ id: 'PRRC_new', updatedAt: date,
    body: snapshot.body + '\n\n' + markerFor(snapshot), author: bot });
  const m = api(t);
  assert.equal(await replyChecked(snapshot, m.call), 'already-replied-by-bot');
  assert.equal(m.writes.length, 0);
});
test('refuses changed snapshots, resolved threads and other authors', async () => {
  for (const mutate of [t => t.comments.nodes[0].author = human,
    t => t.pullRequest.headRefOid = 'c'.repeat(40), t => t.isResolved = true,
    t => t.comments.nodes[1].updatedAt = '2026-12-07T12:01:00Z',
    t => t.comments.totalCount++]) {
    const t = example();
    mutate(t);
    const m = api(t);
    await assert.rejects(replyChecked(snapshot, m.call), /snapshot changed/);
    assert.equal(m.writes.length, 0);
  }
});
test('never reports success for a wrong actor or missing marker', async () => {
  for (const result of [{ id: 'PRRC_new', body: 'x', author: human },
    { id: 'PRRC_new', body: snapshot.body, author: bot }]) {
    const m = api(example(), result);
    await assert.rejects(replyChecked(snapshot, m.call), /Cannot verify/);
    assert.equal(m.writes.length, 1);
  }
});

test('author snapshots reply without comment node IDs', async () => {
  const byAuthor = { ...snapshot, comments: [
    { author: 'ein-reviewer-3', updatedAt: date },
    { author: 'wintermocha', updatedAt: date }] };
  assert.deepEqual(parseRequest(JSON.stringify(byAuthor)), byAuthor);
  const m = api(example());
  assert.equal(await replyChecked(byAuthor, m.call), 'replied-by-bot');
  assert.equal(m.writes.length, 1);
});
test('author snapshots refuse a reply or edit after review', async () => {
  const byAuthor = { ...snapshot, comments: [
    { author: 'ein-reviewer-3', updatedAt: date },
    { author: 'wintermocha', updatedAt: date }] };
  for (const mutate of [t => { t.comments.totalCount++;
      t.comments.nodes.push({ id: 'PRRC_new', updatedAt: date, body: 'new', author: human }); },
    t => t.comments.nodes[1].updatedAt = '2026-12-07T12:01:00Z',
    t => t.isResolved = true, t => t.comments.totalCount = 51]) {
    const t = example(); mutate(t);
    const m = api(t);
    await assert.rejects(replyChecked(byAuthor, m.call), /snapshot changed/);
    assert.equal(m.writes.length, 0);
  }
});
test('marker ignores snapshot representation and key order, so retries do not duplicate', async () => {
  const byAuthor = { body: snapshot.body, comments: [
    { author: 'ein-reviewer-3[bot]', updatedAt: date },
    { author: 'wintermocha', updatedAt: date }],
    thread: snapshot.thread, base: snapshot.base, head: snapshot.head, pr: snapshot.pr };
  assert.equal(markerFor(byAuthor), markerFor(snapshot));
  const t = example();
  t.comments.totalCount++;
  t.comments.nodes.push({ id: 'PRRC_new', updatedAt: date,
    body: snapshot.body + '\n\n' + markerFor(snapshot), author: bot });
  const m = api(t);
  assert.equal(await replyChecked(byAuthor, m.call), 'already-replied-by-bot');
  assert.equal(m.writes.length, 0);
});
