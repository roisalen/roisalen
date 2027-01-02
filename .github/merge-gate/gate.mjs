// Usage (see README.md): node gate.mjs assess | report | finalize | dry-run <pr number>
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

async function reviewThreads(number) {
  const [owner, name] = env.GITHUB_REPOSITORY.split('/');
  const query = `query($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) { pullRequest(number: $number) {
      reviewThreads(first: 100) {
        pageInfo { hasNextPage }
        nodes { isResolved isOutdated path comments(first: 1) { nodes { body author { login } pullRequestReview { databaseId } } } }
      } } } }`;
  const url = env.GITHUB_GRAPHQL_URL ?? 'https://api.github.com/graphql';
  const result = await request(url, { method: 'POST', body: { query, variables: { owner, name, number } } });
  if (result.errors) throw new Error(`GraphQL: ${result.errors[0].message}`);
  const { nodes, pageInfo } = result.data.repository.pullRequest.reviewThreads;
  return {
    threadsTruncated: pageInfo.hasNextPage,
    threads: nodes.map(({ isResolved, isOutdated, path, comments }) => ({
      isResolved,
      isOutdated,
      path,
      body: comments.nodes[0]?.body ?? '',
      author: comments.nodes[0]?.author?.login,
      reviewId: comments.nodes[0]?.pullRequestReview?.databaseId,
    })),
  };
}

/** Checks belong to the commit, so findings must follow it when a PR is closed and opened again. */
async function collectReviews(pr) {
  const everyPr = await all('/pulls?state=all');
  const numbers = new Set([pr.number, ...everyPr.filter((p) => p.head.sha === pr.head.sha).map((p) => p.number)]);
  const found = { reviews: [], threads: [], threadsTruncated: false };
  for (const number of numbers) {
    found.reviews.push(...(await all(`/pulls/${number}/reviews`)));
    const { threads, threadsTruncated } = await reviewThreads(number);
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
 * counts, and only from the real CI file: another workflow could have a job with the same name.
 */
async function currentCheckRuns(headSha) {
  const { ci } = policy.requiredChecks;
  const runs = await all(`/actions/runs?event=pull_request&head_sha=${headSha}`, 'workflow_runs');
  const newest = runs.filter((run) => run.path === ci.workflow).sort((a, b) => b.run_number - a.run_number)[0];
  const checks = await all(`/commits/${headSha}/check-runs?filter=latest`, 'check_runs');
  return checks.filter((check) => check.name !== ci.name || (newest && check.check_suite.id === newest.check_suite_id));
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
    checkRuns: await currentCheckRuns(headSha),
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
  output({ verdict: result.verdict, number: pr.number, sha: pr.head.sha, url: pr.html_url, details: describe(result) });
}

async function postCheck(sha, verdict, summary) {
  await request(`${repo}/check-runs`, {
    method: 'POST',
    token: env.MERGE_GATE_APP_TOKEN,
    body: {
      name: policy.checkName,
      head_sha: sha,
      status: 'completed',
      conclusion: { pass: 'success', hold: 'action_required', block: 'failure' }[verdict],
      details_url: `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`,
      output: { title: TITLES[verdict], summary },
    },
  });
}

const report = () => postCheck(env.PR_SHA, env.VERDICT, env.DETAILS);

async function finalize() {
  const approvals = await request(`${repo}/actions/runs/${env.GITHUB_RUN_ID}/approvals`);
  if (!isApproved(policy, approvals, env.GITHUB_RUN_ATTEMPT)) {
    throw new Error(`No approval by ${policy.approvers.map((a) => a.login).join(' or ')} in the first attempt of this run`);
  }
  const pr = await getPr(env.PR_NUMBER);
  if (pr.state !== 'open' || pr.head.sha !== env.PR_SHA) throw new Error('The PR changed after the approval');
  let result = await judge(pr, await collectFiles(pr), true);
  if (result.verdict === 'wait') result = { ...result, verdict: 'block' };
  show(pr, result);
  await postCheck(pr.head.sha, result.verdict, describe(result));
}

async function dryRun(number) {
  const pr = await getPr(Number(number));
  show(pr, await judge(pr, await collectFiles(pr)));
}

const commands = { assess, report, finalize, 'dry-run': dryRun };
await commands[process.argv[2]](process.argv[3]);
