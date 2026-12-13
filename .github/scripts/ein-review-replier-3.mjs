import { createHash, sign } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const owner = 'wintermocha';
const repo = 'wintermocha/Ein';
const repoId = 1473262063;
const appId = 6142945;
const installationId = 191074990;
const bot = 'ein-reviewer-3';
const botUserId = 367179613;
const scope = { pull_requests: 'write' };
const sha = /^[a-f0-9]{40}$/;
const commentId = /^PRRC_[A-Za-z0-9_-]{1,120}$/;
const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

export function parseRequest(raw) {
  if (typeof raw !== 'string' || raw.length > 24000) throw Error('Invalid input');
  const x = JSON.parse(raw);
  // The comments snapshot is optional, as in the resolver: callers that
  // cannot read comment node IDs (PRRC_...) omit it or pass [], and
  // replyChecked verifies the thread from the GraphQL lookup alone.
  const keys = ['pr', 'head', 'base', 'thread', 'body'];
  const comments = x && Object.hasOwn(x, 'comments') ? x.comments : [];
  if (!x || Object.keys(x).some(k => ![...keys, 'comments'].includes(k)) ||
      keys.some(k => !Object.hasOwn(x, k)) ||
      !Number.isSafeInteger(x.pr) || x.pr < 1 ||
      typeof x.head !== 'string' || !sha.test(x.head) || typeof x.base !== 'string' || !sha.test(x.base) ||
      typeof x.thread !== 'string' || !/^PRRT_[A-Za-z0-9_-]{1,120}$/.test(x.thread) ||
      typeof x.body !== 'string' || !x.body.trim() || x.body.length > 8000 ||
      x.body.includes('ein-reply-3:') ||
      !Array.isArray(comments) || comments.length > 50 ||
      comments.some(c => !c || Object.keys(c).length !== 2 ||
        typeof c.id !== 'string' || !commentId.test(c.id) ||
        typeof c.updatedAt !== 'string' || !timestamp.test(c.updatedAt)) ||
      new Set(comments.map(c => c.id)).size !== comments.length) throw Error('Invalid reply snapshot');
  return x;
}

const actor = 'login ... on Bot{databaseId} ... on User{databaseId}';
const query = 'query($id:ID!){node(id:$id){... on PullRequestReviewThread{id isResolved pullRequest{number state isDraft headRefOid baseRefOid repository{nameWithOwner}} comments(first:50){totalCount nodes{id updatedAt body author{' + actor + '}}}}}}';
const reply = 'mutation($id:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$id,body:$body}){comment{id body author{' + actor + '}}}}';
const isBot = actor => actor?.databaseId === botUserId &&
  (actor?.login === bot || actor?.login === bot + '[bot]');

export function markerFor(x) {
  const hash = createHash('sha256').update(JSON.stringify(x)).digest('hex');
  return '<!-- ein-reply-3:' + hash + ' -->';
}

export async function replyChecked(x, graphql) {
  const marker = markerFor(x);
  const { node: t } = await graphql(query, { id: x.thread });
  const pr = t?.pullRequest;
  const observed = t?.comments?.nodes;
  if (t?.id !== x.thread || pr?.repository?.nameWithOwner !== repo || pr?.number !== x.pr ||
      pr.state !== 'OPEN' || pr.isDraft !== false || pr.headRefOid !== x.head || pr.baseRefOid !== x.base ||
      t.isResolved !== false || !Array.isArray(observed) || observed.length < 1 ||
      !isBot(observed[0]?.author)) throw Error('Thread or reviewed snapshot changed');
  if (observed.some(c => isBot(c.author) && typeof c.body === 'string' && c.body.includes(marker)))
    return 'already-replied-by-bot';
  const snapshot = Array.isArray(x.comments) && x.comments.length > 0 ? x.comments : null;
  if (snapshot
      ? (t.comments?.totalCount !== snapshot.length || observed.length !== snapshot.length ||
        !snapshot.every((c, i) => observed[i]?.id === c.id && observed[i]?.updatedAt === c.updatedAt))
      // Without a snapshot, refuse when the lookup cannot see every comment.
      : t.comments?.totalCount !== observed.length)
    throw Error('Thread or reviewed snapshot changed');
  const result = (await graphql(reply, { id: x.thread, body: x.body + '\n\n' + marker }))
    .addPullRequestReviewThreadReply?.comment;
  if (!result?.id || !isBot(result.author) || !result.body?.includes(marker))
    throw Error('Cannot verify bot reply');
  return 'replied-by-bot';
}

async function github(path, token, method = 'GET', body) {
  const response = await fetch('https://api.github.com' + path, {
    method, redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json',
      'user-agent': 'ein-review-replier-3', 'x-github-api-version': '2022-11-28',
      ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) throw Error('GitHub request failed');
  return response.status === 204 ? null : response.json();
}

async function run(env) {
  if (env.GITHUB_REPOSITORY !== repo || env.GITHUB_REPOSITORY_ID !== String(repoId) ||
      env.GITHUB_REF !== 'refs/heads/main' || env.GITHUB_EVENT_NAME !== 'workflow_dispatch' ||
      env.GITHUB_ACTOR_ID !== '13357256' || env.GITHUB_ACTOR !== owner ||
      env.GITHUB_TRIGGERING_ACTOR !== owner) throw Error('Unexpected workflow context');
  const snapshot = parseRequest(env.REPLY_JSON);
  const key = env.REVIEWER_APP_KEY;
  delete env.REVIEWER_APP_KEY;
  if (!key) throw Error('Missing protected key');
  const enc = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const unsigned = enc({ alg: 'RS256', typ: 'JWT' }) + '.' + enc({ iat: now - 60, exp: now + 300, iss: String(appId) });
  const jwt = unsigned + '.' + sign('RSA-SHA256', Buffer.from(unsigned), key).toString('base64url');
  const installation = await github('/repos/' + repo + '/installation', jwt);
  if (installation?.app_id !== appId || installation.app_slug !== bot ||
      installation.id !== installationId || installation.account?.login !== owner ||
      installation.repository_selection !== 'selected') throw Error('Unexpected installation');
  const grant = await github('/app/installations/' + installationId + '/access_tokens', jwt, 'POST',
    { repository_ids: [repoId], permissions: scope });
  if (typeof grant?.token !== 'string' || !grant.token) throw Error('Missing installation token');
  try {
    if (grant.repositories?.length !== 1 || grant.repositories[0]?.id !== repoId ||
        Object.entries(scope).some(([k, v]) => grant.permissions?.[k] !== v) ||
        Object.entries(grant.permissions).some(([k, v]) => !Object.hasOwn(scope, k) && !(k === 'metadata' && v === 'read')))
      throw Error('Unexpected installation token scope');
    const status = await replyChecked(snapshot, async (statement, variables) => {
      const response = await github('/graphql', grant.token, 'POST', { query: statement, variables });
      if (response?.errors?.length || !response?.data) throw Error('GitHub GraphQL did not confirm the operation');
      return response.data;
    });
    console.log('Ein PR #%d thread %s: %s', snapshot.pr, snapshot.thread, status);
  } finally {
    try { await github('/installation/token', grant.token, 'DELETE'); }
    catch { console.warn('Could not revoke the short-lived installation token.'); }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.env).catch(() => {
    console.error('Ein could not confirm thread reply; inspect GitHub before retrying.');
    process.exitCode = 1;
  });
}
