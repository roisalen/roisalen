// Usage (see README.md): node gate.mjs assess | report | finalize | dry-run <pr number>
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { decide, isApproved } from './decide.mjs';

const env = process.env;
const api = env.GITHUB_API_URL ?? 'https://api.github.com';
const repo = `${api}/repos/${env.GITHUB_REPOSITORY}`;
const policy = JSON.parse(readFileSync(env.MERGE_GATE_POLICY ?? new URL('./policy.json', import.meta.url), 'utf8'));

async function request(url, { token = env.GITHUB_TOKEN, method = 'GET', body, accept = 'application/vnd.github+json' } = {}) {
  const response = await fetch(url, {
    method,
    headers: { accept, authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28' },
    body: body && JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${method} ${url} answered ${response.status}`);
  return response.json();
}

async function all(path, key) {
  const items = [];
  for (let page = 1; ; page++) {
    const separator = path.includes('?') ? '&' : '?';
    const data = await request(`${repo}${path}${separator}per_page=100&page=${page}`);
    const batch = key ? data[key] : data;
    items.push(...batch);
    if (batch.length < 100) return items;
  }
}

async function readJson(path, ref) {
  const url = `${repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${ref}`;
  try {
    return await request(url, { accept: 'application/vnd.github.raw+json' });
  } catch {
    return undefined;
  }
}

async function readPr(number) {
  const [owner, name] = env.GITHUB_REPOSITORY.split('/');
  const query = `query($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) { pullRequest(number: $number) {
      timelineItems(first: 1, itemTypes: [BASE_REF_CHANGED_EVENT, AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT]) { nodes { __typename } }
      reviewThreads(first: 100) {
        pageInfo { hasNextPage }
        nodes { id isResolved isOutdated path comments(first: 1) { nodes { body author { login } pullRequestReview { databaseId } } } }
      } } } }`;
  const url = env.GITHUB_GRAPHQL_URL ?? 'https://api.github.com/graphql';
  const result = await request(url, { method: 'POST', body: { query, variables: { owner, name, number } } });
  if (result.errors) throw new Error(`GraphQL: ${result.errors[0].message}`);
  const { timelineItems, reviewThreads } = result.data.repository.pullRequest;
  const { nodes, pageInfo } = reviewThreads;
  return {
    baseChanged: timelineItems.nodes.length > 0,
    threadsTruncated: pageInfo.hasNextPage,
    threads: nodes.map(({ id, isResolved, isOutdated, path, comments }) => ({
      id,
      isResolved,
      isOutdated,
      path,
      body: comments.nodes[0]?.body ?? '',
      author: comments.nodes[0]?.author?.login,
      reviewId: comments.nodes[0]?.pullRequestReview?.databaseId,
    })),
  };
}

const isSameBranch = (a, b) => a.head.ref === b.head.ref && a.head.repo?.full_name === b.head.repo?.full_name;

/**
 * Checks belong to the commit, not the PR. So findings must follow the commit to a new PR, and a PR
 * with another base may have supplied the checks: CI runs the CI file merged from that base.
 */
async function collectReviews(pr) {
  const others = (await all('/pulls?state=all')).filter((p) => p.number !== pr.number);
  const found = { reviews: [], threads: [], threadsTruncated: false, otherBase: false };
  for (const related of [pr, ...others.filter((p) => p.head.sha === pr.head.sha || isSameBranch(p, pr))]) {
    const { threads, threadsTruncated, baseChanged } = await readPr(related.number);
    found.otherBase ||= baseChanged || related.base.ref !== policy.baseBranch;
    if (related.head.sha !== pr.head.sha) continue;
    found.reviews.push(...(await all(`/pulls/${related.number}/reviews`)));
    found.threads.push(...threads);
    found.threadsTruncated ||= threadsTruncated;
  }
  return found;
}

async function collectFiles(pr) {
  const files = await all(`/pulls/${pr.number}/files`);
  const packages = {};
  const changed = files.filter((f) => f.status === 'modified' && /(^|\/)package(-lock)?\.json$/.test(f.filename));
  if (changed.length > 0) {
    const { merge_base_commit: base } = await request(`${repo}/compare/${pr.base.sha}...${pr.head.sha}`);
    for (const { filename } of changed) {
      packages[filename] = { before: await readJson(filename, base.sha), after: await readJson(filename, pr.head.sha) };
    }
  }
  return { files, packages };
}

/**
 * A commit can have several CI runs, for example when a draft is marked ready. Only the newest one
 * counts, and only from this branch and the real CI file: another workflow could have a job with the
 * same name. The run's own result must be green too, because any workflow that may write checks can
 * post a second "CI OK" in the same suite.
 */
async function currentCheckRuns({ head }) {
  const { ci } = policy.requiredChecks;
  const headSha = head.sha;
  const runs = await all(`/actions/runs?event=pull_request&head_sha=${headSha}`, 'workflow_runs');
  const own = runs.filter(
    (run) => run.path === ci.workflow && run.head_branch === head.ref && run.head_repository?.full_name === head.repo?.full_name,
  );
  const newest = own.sort((a, b) => b.run_number - a.run_number)[0];
  const checks = await all(`/commits/${headSha}/check-runs?filter=latest`, 'check_runs');
  const others = checks.filter((check) => check.name !== ci.name);
  if (!newest) return others;
  const { status, conclusion } = newest;
  const reported = checks.filter((check) => check.name === ci.name && check.check_suite.id === newest.check_suite_id);
  return reported.length > 0 ? [...others, ...reported, { name: ci.name, app: { id: ci.appId }, status, conclusion }] : others;
}

async function judge(pr, changes, approved = false) {
  const headSha = pr.head.sha;
  return decide(policy, {
    ...changes,
    ...(await collectReviews(pr)),
    headSha,
    approved,
    changedFiles: pr.changed_files,
    baseBranch: pr.base.ref,
    fromFork: pr.head.repo?.full_name !== pr.base.repo.full_name,
    labels: pr.labels.map((label) => label.name),
    holdEverything: env.MERGE_GATE?.toLowerCase() === 'hold',
    checkRuns: await currentCheckRuns(pr),
  });
}

const getPr = (number) => request(`${repo}/pulls/${number}`);

/** The PR the event is about, or undefined when there is nothing to judge. */
async function findPr(event) {
  if (event.issue) return getPr(event.issue.number);
  const sha = event.workflow_run.head_sha;
  const open = await all(`/pulls?state=open&base=${policy.baseBranch}`);
  const own = open.filter((pr) => pr.head.sha === sha);
  if (own.length > 1) throw new Error(`${own.length} open PRs share commit ${sha}`);
  return own[0] && getPr(own[0].number);
}

const TITLES = {
  pass: 'May be merged',
  hold: 'Waits for Torkil',
  block: 'Must not be merged',
  wait: 'Still waiting for checks',
};

function describe({ verdict, reasons }) {
  const lines = [...new Set(reasons.map((reason) => `- ${reason.text}`))];
  if (lines.length === 0) return 'CI and both agent reviews passed, and nothing in the PR has to wait.';
  const shown = lines.slice(0, 50);
  if (lines.length > shown.length) shown.push(`- and ${lines.length - shown.length} more`);
  return `${verdict === 'pass' ? 'Approved by Torkil for this commit. It waited because:\n\n' : ''}${shown.join('\n')}`;
}

/** Identifies what Torkil was asked to approve, so that nothing can be added afterwards. */
const fingerprint = ({ reasons }) =>
  createHash('sha256').update(JSON.stringify(reasons.map(({ source, text }) => `${source} ${text}`).sort())).digest('hex');

function output(values) {
  for (const [name, value] of Object.entries(values)) {
    const delimiter = `EOF_${crypto.randomUUID()}`;
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${name}<<${delimiter}\n${value}\n${delimiter}\n`);
  }
}

function show(pr, result) {
  const text = `## PR #${pr.number}: ${TITLES[result.verdict]}\n\nCommit ${pr.head.sha}\n\n${describe(result)}\n`;
  console.log(text);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, text);
}

async function assess() {
  const nothing = (why) => {
    console.log(`Nothing to judge: ${why}`);
    output({ verdict: 'none' });
  };
  const pr = await findPr(JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')));
  if (!pr) return nothing('no open PR has this commit as its newest one');
  if (pr.state !== 'open') return nothing('the PR is closed');
  if (pr.draft) return nothing('the PR is a draft');

  const changes = await collectFiles(pr);
  const deadline = Date.now() + Number(env.MERGE_GATE_WAIT_SECONDS ?? 1200) * 1000;
  let current = pr;
  let result = await judge(current, changes);
  while (result.verdict === 'wait' && Date.now() < deadline) {
    await sleep(Number(env.MERGE_GATE_POLL_SECONDS ?? 20) * 1000);
    current = await getPr(pr.number);
    if (current.head.sha !== pr.head.sha) break;
    result = await judge(current, changes);
  }
  if (result.verdict === 'wait') result = { ...result, verdict: 'block' };
  if ((await getPr(pr.number)).head.sha !== pr.head.sha) return nothing('a newer commit was pushed');

  show(pr, result);
  output({ verdict: result.verdict, number: pr.number, sha: pr.head.sha, url: pr.html_url, reasons: fingerprint(result) });
}

async function postCheck(sha, result) {
  const { verdict } = result;
  await request(`${repo}/check-runs`, {
    method: 'POST',
    token: env.MERGE_GATE_APP_TOKEN,
    body: {
      name: policy.checkName,
      head_sha: sha,
      status: 'completed',
      conclusion: { pass: 'success', hold: 'action_required', block: 'failure' }[verdict],
      details_url: `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`,
      output: { title: TITLES[verdict], summary: describe(result) },
    },
  });
}

/** Judges again right before posting, so a slow run can't replace a newer result with an old one. */
async function judgeNow(approved) {
  const pr = await getPr(env.PR_NUMBER);
  if (pr.state !== 'open' || pr.head.sha !== env.PR_SHA) throw new Error('The PR changed after it was judged');
  const result = await judge(pr, await collectFiles(pr), approved);
  const settled = result.verdict === 'wait' ? { ...result, verdict: 'block' } : result;
  show(pr, settled);
  return settled;
}

const report = async () => postCheck(env.PR_SHA, await judgeNow(false));

async function finalize() {
  const approvals = await request(`${repo}/actions/runs/${env.GITHUB_RUN_ID}/approvals`);
  if (!isApproved(policy, approvals, env.GITHUB_RUN_ATTEMPT)) {
    throw new Error(`No approval by ${policy.approvers.map((a) => a.login).join(' or ')} in the first attempt of this run`);
  }
  const result = await judgeNow(true);
  if (result.verdict === 'pass' && fingerprint(result) !== env.REASONS) {
    throw new Error('The reasons to wait changed after Torkil was asked. Comment /gate to ask again');
  }
  await postCheck(env.PR_SHA, result);
}

async function dryRun(number) {
  const pr = await getPr(Number(number));
  show(pr, await judge(pr, await collectFiles(pr)));
}

const commands = { assess, report, finalize, 'dry-run': dryRun };
await commands[process.argv[2]](process.argv[3]);
