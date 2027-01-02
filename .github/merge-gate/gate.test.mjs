import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { decide, globToRegExp, isApproved, judgeLockfile, judgePackageJson } from './decide.mjs';

const here = (file) => fileURLToPath(new URL(file, import.meta.url));
const live = JSON.parse(readFileSync(here('policy.json'), 'utf8'));
const policy = { ...live, stage: 'pre-production' };
const production = { ...live, stage: 'production' };
const { ci, quality, security } = policy.requiredChecks;

const ACTIONS = 15368;
const CURSOR = 1210556;
const HEAD = 'a'.repeat(40);
const OLDER = 'b'.repeat(40);
const SECURITY_ID = 'b3b72ee4-d6ff-11f1-ba91-f63b1661ac50';
const APPROVER_ID = 'b3f69f0b-d6ff-11f1-ba91-f63b1661ac50';
const TORKIL = { login: 'torkilv', id: 1055727 };

const run = (name, appId, conclusion = 'success', status = 'completed') => ({
  name,
  app: { id: appId },
  conclusion,
  status,
  check_suite: { id: CI_SUITE },
});
const CI_SUITE = 501;
const ciRun = (run_number, check_suite_id, path = ci.workflow, head_branch = 'feature', full_name = 'o/r', conclusion = 'success') => ({ status: 'completed', conclusion, run_number, check_suite_id, path, head_branch, head_repository: { full_name } });
const green = () => [run(ci.name, ACTIONS), run(quality.name, CURSOR), run(security.name, CURSOR)];
const withRun = (changed) => [...green().filter((r) => r.name !== changed.name), changed];
const modified = (filename) => ({ filename, status: 'modified' });
const review = (commit, id = SECURITY_ID, state = 'COMMENTED') => ({
  id: 1,
  state,
  commit_id: commit,
  user: { login: 'cursor[bot]' },
  body: `<!-- CURSOR_AUTOMATION_ID: ${id} | RUN_ID: bc-1 -->\nfound one high-severity CORS allowlist bypass`,
});
const thread = (overrides = {}) => ({
  id: 'T1',
  isResolved: false,
  isOutdated: false,
  path: 'apps/api/cors-allowlist.js',
  author: 'cursor',
  body: `<!-- CURSOR_AUTOMATION_ID: ${SECURITY_ID} | RUN_ID: bc-1 -->\nSeverity: HIGH`,
  reviewId: 1,
  ...overrides,
});

function judge(overrides = {}, rules = policy) {
  const files = overrides.files ?? [modified('README.md')];
  return decide(rules, {
    headSha: HEAD,
    baseBranch: 'main',
    fromFork: false,
    labels: [],
    files,
    changedFiles: files.length,
    checkRuns: green(),
    reviews: [],
    threads: [],
    threadsTruncated: false,
    holdEverything: false,
    approved: false,
    ...overrides,
  });
}
const verdict = (overrides, rules) => judge(overrides, rules).verdict;
const verdictFor = (path, rules, status = 'modified') => verdict({ files: [{ filename: path, status }] }, rules);

describe('checks', () => {
  test('a clean docs PR passes', () => assert.equal(verdict(), 'pass'));

  test('a failing test blocks, and an approval or the label does not help', () => {
    const checkRuns = withRun(run(ci.name, ACTIONS, 'failure'));
    assert.equal(verdict({ checkRuns }), 'block');
    assert.equal(verdict({ checkRuns, approved: true, labels: ['ask-torkil'] }), 'block');
  });

  test('skipped, neutral and cancelled are not success', () => {
    for (const conclusion of ['skipped', 'neutral', 'cancelled', 'timed_out', 'stale', 'action_required', null]) {
      for (const [check, app] of [[ci, ACTIONS], [quality, CURSOR], [security, CURSOR]]) {
        assert.equal(verdict({ checkRuns: withRun(run(check.name, app, conclusion)) }), 'block', `${check.name} ${conclusion}`);
      }
    }
  });

  test('no checks at all never passes', () => {
    assert.equal(verdict({ checkRuns: [] }), 'wait');
    assert.equal(verdict({ checkRuns: [], approved: true }), 'wait');
  });

  test('a missing or unfinished check never passes', () => {
    for (const check of [ci, quality, security]) {
      assert.equal(verdict({ checkRuns: green().filter((r) => r.name !== check.name), approved: true }), 'wait');
      assert.equal(verdict({ checkRuns: withRun(run(check.name, check.appId, null, 'in_progress')) }), 'wait');
    }
  });

  test('a check with the right name from the wrong app does not count', () => {
    assert.equal(verdict({ checkRuns: withRun(run(security.name, ACTIONS)) }), 'wait');
    assert.equal(verdict({ checkRuns: withRun(run(quality.name, ACTIONS)) }), 'wait');
    assert.equal(verdict({ checkRuns: withRun(run(ci.name, 999)) }), 'wait');
  });

  test('a second, green "CI OK" does not hide the failed one', () => {
    assert.equal(verdict({ checkRuns: [...green(), run(ci.name, ACTIONS, 'failure')] }), 'block');
  });
});

describe('review findings', () => {
  test('a security finding blocks even though the security check says success', () => {
    assert.equal(verdict({ reviews: [review(HEAD)], threads: [thread()] }), 'block');
    assert.equal(verdict({ reviews: [review(HEAD)], threads: [] }), 'block');
  });

  test('resolving the thread without changing the code does not clear a finding', () => {
    assert.equal(verdict({ reviews: [review(OLDER)], threads: [thread({ isResolved: true })] }), 'block');
    assert.equal(verdict({ reviews: [review(HEAD)], threads: [thread({ isResolved: true, isOutdated: true })] }), 'block');
  });

  test('an earlier finding is cleared once its code changed, its thread is resolved and the new review is clean', () => {
    assert.equal(verdict({ reviews: [review(OLDER)], threads: [thread({ isResolved: true, isOutdated: true })] }), 'pass');
  });

  test('a finding Cursor has rewritten as "Stale comment" still counts', () => {
    const stale = (id, commit) => ({
      ...review(commit),
      body: `<details>\n<summary>Stale comment</summary>\n\n<blockquote>\n\nfound two medium issues\n\n<a href="https://cursor.com/automations/${id}">View</a>\n<sub>Sent by Cursor Security Agent: Security Reviewer</sub></blockquote></details>`,
    });
    assert.equal(verdict({ reviews: [stale(SECURITY_ID, OLDER)] }), 'block');
    assert.equal(verdict({ reviews: [stale(SECURITY_ID, HEAD)] }), 'block');
    assert.equal(verdict({ reviews: [stale(SECURITY_ID, OLDER)], threads: [thread({ isResolved: true, isOutdated: true })] }), 'pass');
    assert.equal(verdict({ reviews: [stale(APPROVER_ID, HEAD)] }), 'pass');
  });

  test('text from Cursor in an unknown format counts as a finding', () => {
    assert.equal(verdict({ reviews: [{ ...review(HEAD), body: 'Something new' }] }), 'block');
    assert.equal(verdict({ threads: [thread({ body: 'Something new' })] }), 'block');
  });

  test('a security review that quotes Bugbot or the approver is still a finding', () => {
    for (const quote of ['<!-- BUGBOT_REVIEW -->', '<!-- BUGBOT_BUG_ID: 1 -->', `cursor.com/automations/${APPROVER_ID}`]) {
      assert.equal(verdict({ reviews: [{ ...review(HEAD), body: `${quote} ${review(HEAD).body}` }] }), 'block');
      assert.equal(verdict({ threads: [thread({ body: `${quote} ${thread().body}` })] }), 'block');
    }
  });

  test('empty reviews, which hold replies, and Bugbot reviews are not security findings', () => {
    const body = (text) => ({ ...review(HEAD), body: text });
    assert.equal(verdict({ reviews: [body(''), body('<!-- BUGBOT_REVIEW --> 2 issues')] }), 'pass');
  });

  test('dismissing the review does not clear a finding', () => {
    assert.equal(verdict({ reviews: [review(HEAD, SECURITY_ID, 'DISMISSED')] }), 'block');
  });

  test('an earlier finding without a thread stays', () => {
    assert.equal(verdict({ reviews: [review(OLDER)] }), 'block');
  });

  test('a disputed finding goes to Torkil, who can approve it', () => {
    const disputed = { reviews: [review(HEAD)], threads: [thread()], labels: ['ask-torkil'] };
    assert.equal(verdict(disputed), 'hold');
    assert.equal(verdict({ ...disputed, approved: true }), 'pass');
  });

  test('Bugbot findings report neutral and follow the same route', () => {
    const checkRuns = withRun(run(quality.name, CURSOR, 'neutral'));
    assert.equal(verdict({ checkRuns }), 'block');
    assert.equal(verdict({ checkRuns, labels: ['ask-torkil'] }), 'hold');
  });

  test('approvals and the paused approver are not findings', () => {
    assert.equal(verdict({ reviews: [review(HEAD, SECURITY_ID, 'APPROVED'), review(HEAD, APPROVER_ID)] }), 'pass');
  });

  const bugbot = (title, overrides) => thread({ body: `### ${title}\n<!-- BUGBOT_BUG_ID: 1 -->`, reviewId: 2, ...overrides });
  test('a Bugbot finding stays until its code changed, even when the newest Bugbot check is green', () => {
    assert.equal(verdict({ threads: [bugbot('Bug')] }), 'block');
    assert.equal(verdict({ threads: [bugbot('Bug', { isResolved: true })] }), 'block');
    assert.equal(verdict({ threads: [bugbot(`Bug about cursor.com/automations/${APPROVER_ID}`)] }), 'block');
    assert.equal(verdict({ threads: [bugbot('Bug', { isResolved: true })], labels: ['ask-torkil'] }), 'hold');
    assert.equal(verdict({ threads: [bugbot('Bug', { isResolved: true, isOutdated: true })] }), 'pass');
  });

  test('deleting a Bugbot comment does not clear its finding', () => {
    const reviews = [{ ...review(OLDER), id: 2, body: '<!-- BUGBOT_REVIEW -->\nCursor Bugbot has reviewed your changes and found 2 potential issues.' }];
    const fixed = bugbot('Bug', { isResolved: true, isOutdated: true });
    assert.equal(verdict({ reviews, threads: [fixed, fixed] }), 'pass');
    assert.equal(verdict({ reviews, threads: [fixed] }), 'block');
    assert.equal(verdict({ reviews, threads: [fixed, { ...fixed, reviewId: 3 }] }), 'block', 'only a reply is left');
  });

  test('"Needs Torkil" from Bugbot waits for him whatever happens to the thread', () => {
    for (const state of [{}, { isResolved: true }, { isResolved: true, isOutdated: true }]) {
      assert.equal(verdict({ threads: [bugbot('Needs Torkil: new button', state)] }), 'hold');
    }
    assert.equal(verdict({ threads: [thread({ body: `${thread().body} Needs Torkil` })] }), 'block', 'a security finding');
  });

  test('too many threads to read blocks', () => assert.equal(verdict({ threadsTruncated: true }), 'block'));
});

describe('which files wait', () => {
  const cases = [
    ['README.md', 'pass', 'pass'],
    ['apps/api/test/modules/message.test.js', 'pass', 'pass'],
    ['apps/api/message-resource.js', 'pass', 'hold'],
    ['apps/api/representatives-resource.js', 'pass', 'hold'],
    ['apps/api/models/speaker.js', 'pass', 'hold'],
    ['apps/api/cors-allowlist.js', 'pass', 'hold'],
    ['apps/web/src/modules/lead-meeting/LeadMeeting.tsx', 'pass', 'hold'],
    ['apps/api/Dockerfile', 'pass', 'hold'],
    ['apps/web/src/i18n/nb.ts', 'hold', 'hold'],
    ['apps/web/src/components/navbar/Navbar.css', 'hold', 'hold'],
    ['apps/web/index.html', 'hold', 'hold'],
    ['fly.toml', 'hold', 'hold'],
    ['infra/main.tf', 'hold', 'hold'],
    ['.github/workflows/ci.yml', 'hold', 'hold'],
    ['.github/workflows/new.yml', 'hold', 'hold'],
    ['.github/merge-gate/policy.json', 'hold', 'hold'],
    ['.github/merge-gate/README.md', 'hold', 'hold'],
    ['.cursor/BUGBOT.md', 'hold', 'hold'],
    ['AGENTS.md', 'hold', 'hold'],
    ['apps/api/AGENTS.md', 'hold', 'hold'],
    ['apps/web/vite.config.mts', 'hold', 'hold'],
    ['apps/api/jest.config.js', 'hold', 'hold'],
    ['apps/web/vitest.workspace.ts', 'hold', 'hold'],
    ['apps/api/babel.config.js', 'hold', 'hold'],
    ['apps/api/.babelrc.js', 'hold', 'hold'],
    ['apps/api/.npmrc', 'hold', 'hold'],
    ['apps/api/__mocks__/mongodb.js', 'hold', 'hold'],
    ['apps/api/node_modules/x/index.js', 'hold', 'hold'],
    ['apps/api/test/jest-env.js', 'hold', 'hold'],
    ['something/new.xyz', 'hold', 'hold'],
    ['apps/api/.env', 'block', 'block'],
    ['apps/api/organizations-export-2027.json', 'block', 'block'],
    ['backup.archive', 'block', 'block'],
    ['apps/api/.env.example', 'pass', 'hold'],
  ];
  for (const [path, before, later] of cases) {
    test(`${path}: ${before} now, ${later} in production`, () => {
      assert.equal(verdictFor(path, policy), before);
      assert.equal(verdictFor(path, production), later);
    });
  }

  test('the repo policy has a known stage', () => assert.doesNotThrow(() => verdict({}, live)));

  test('one waiting file is enough', () => {
    assert.equal(verdict({ files: [modified('README.md'), modified('fly.toml')] }), 'hold');
  });

  test('removing a test waits', () => {
    assert.equal(verdictFor('apps/api/test/app.test.js', policy, 'removed'), 'hold');
  });

  test('renaming a file is judged on both names', () => {
    const rename = (previous_filename, filename) => verdict({ files: [{ status: 'renamed', previous_filename, filename }] });
    assert.equal(rename('.github/workflows/ci.yml', 'docs/old-ci.md'), 'hold');
    assert.equal(rename('apps/api/test/app.test.js', 'docs/notes.md'), 'hold');
    assert.equal(rename('docs/a.md', 'docs/b.md'), 'pass');
  });

  test('an incomplete file list waits', () => {
    assert.equal(verdict({ changedFiles: 2 }), 'hold');
    assert.equal(verdict({ files: [], changedFiles: 0 }), 'hold');
  });

  test('forks, the label and the stop switch wait, another base branch blocks', () => {
    assert.equal(verdict({ otherBase: true, approved: true }), 'block');
    assert.equal(verdict({ fromFork: true }), 'hold');
    assert.equal(verdict({ labels: ['ask-torkil'] }), 'hold');
    assert.equal(verdict({ holdEverything: true }), 'hold');
    assert.equal(verdict({ baseBranch: 'other' }), 'block');
  });

  test('an unknown stage stops the gate', () => assert.throws(() => verdict({}, { ...policy, stage: 'prod' })));

  test('* stays inside a folder and dots are literal', () => {
    assert.ok(globToRegExp('apps/api/*-resource.js').test('apps/api/usage-resource.js'));
    assert.ok(!globToRegExp('apps/api/*-resource.js').test('apps/api/x/usage-resource.js'));
    assert.ok(globToRegExp('**/.env').test('.env'));
    assert.ok(!globToRegExp('**/.env').test('xenv'));
  });
});

describe('packages', () => {
  const base = { scripts: { test: 'jest' }, dependencies: { express: '^4.21.2' }, devDependencies: { jest: '^29.7.0' } };
  const waits = (change, stage = 'pre-production') => judgePackageJson('package.json', base, { ...base, ...change }, stage).length > 0;

  test('changing a script waits', () => assert.ok(waits({ scripts: { test: 'jest || true' } })));
  test('adding overrides waits', () => assert.ok(waits({ overrides: { jest: 'file:x' } })));
  test('a version that is not from the registry waits', () => {
    for (const version of ['github:evil/express', 'https://evil.example/x.tgz', 'npm:evil@^1.0.0', '*', 'file:../x']) {
      assert.ok(waits({ dependencies: { express: version } }), version);
    }
  });
  test('minor upgrades never wait', () => {
    assert.ok(!waits({ dependencies: { express: '^4.22.0' } }, 'production'));
  });
  test('a major upgrade, downgrade, new or removed runtime package waits only in production', () => {
    for (const dependencies of [{ express: '^5.0.0' }, { express: '^4.20.0' }, { express: '^4.21.2', extra: '^1.0.0' }, {}]) {
      assert.ok(!waits({ dependencies }));
      assert.ok(waits({ dependencies }, 'production'));
    }
  });
  test('0.x minor versions count as major', () => {
    const judged = judgePackageJson('p', { dependencies: { a: '^0.4.0' } }, { dependencies: { a: '^0.5.0' } }, 'production');
    assert.equal(judged.length, 1);
  });
  test('major upgrades of developer tools never wait', () => {
    assert.ok(!waits({ devDependencies: { jest: '^30.0.0' } }, 'production'));
  });

  const good = { version: '19.0.0', resolved: 'https://registry.npmjs.org/react/-/react-19.0.0.tgz', integrity: 'sha512-x' };
  const lockWaits = (entry, location = 'node_modules/react', rest = {}) =>
    judgeLockfile('package-lock.json', { packages: { '': {} } }, { packages: { '': {}, [location]: entry }, ...rest }).length > 0;

  test('a lockfile entry from the registry passes', () => {
    assert.ok(!lockWaits(good));
    const scoped = { ...good, resolved: 'https://registry.npmjs.org/@types/react/-/react-19.0.0.tgz' };
    assert.ok(!lockWaits(scoped, 'apps/web/node_modules/@types/react'));
  });
  test('a lockfile entry that could install something else waits', () => {
    const url = (resolved) => ({ ...good, resolved });
    assert.ok(lockWaits(url('https://evil.example/react-19.0.0.tgz')));
    assert.ok(lockWaits(url('https://registry.npmjs.org/evil/-/evil-1.0.0.tgz')));
    assert.ok(lockWaits(url('https://registry.npmjs.org/react/-/../../evil/-/evil-1.0.0.tgz')));
    assert.ok(lockWaits(url('https://registry.npmjs.org/react/-/react-18.0.0.tgz')), 'another version than it says');
    assert.ok(lockWaits({ ...good, version: '1/../../../evil/-/evil-1.0.0', resolved: 'https://registry.npmjs.org/react/-/react-1/../../../evil/-/evil-1.0.0.tgz' }));
    assert.ok(lockWaits({ ...good, integrity: undefined }));
    assert.ok(lockWaits({ ...good, name: 'evil' }));
    assert.ok(lockWaits({ ...good, link: true }));
    assert.ok(lockWaits({ version: '19.0.0', inBundle: true }));
    assert.ok(lockWaits({ ...good, resolved: 'https://registry.npmjs.org/../evil/-/evil-19.0.0.tgz' }, 'node_modules/../evil'));
    assert.ok(lockWaits(good, 'node_modules/../../outside/node_modules/react'));
    assert.ok(lockWaits({ name: 'x' }, 'vendor/x'), 'a new local package');
    assert.ok(lockWaits(good, 'node_modules/react', { lockfileVersion: 1 }));
  });
  test("nearly all of the repo's own lockfile would pass if every entry were new", () => {
    const lockfile = JSON.parse(readFileSync(here('../../package-lock.json'), 'utf8'));
    const own = Object.entries(lockfile.packages).filter(([location, entry]) => !location.includes('node_modules/') || entry.link || entry.name);
    const waiting = judgeLockfile('package-lock.json', { ...lockfile, packages: Object.fromEntries(own) }, lockfile);
    // Not zero: a package Torkil may approve must not fail CI, which he can't approve.
    assert.ok(waiting.length < Object.keys(lockfile.packages).length / 20, `${waiting.length} wait`);
  });
  test('unreadable package files wait', () => {
    assert.equal(judgePackageJson('p', undefined, {}, 'production').length, 1);
    assert.equal(judgeLockfile('p', {}, undefined).length, 1);
  });
});

describe('approval', () => {
  const approval = (user = TORKIL, state = 'approved', name = 'torkil-approval') => ({ state, user, environments: [{ name }] });
  test('only Torkil, in the right environment, in the first attempt', () => {
    assert.ok(isApproved(policy, [approval()], '1'));
    assert.ok(!isApproved(policy, [], '1'), 'GitHub let the job through without a reviewer');
    assert.ok(!isApproved(policy, [approval({ login: 'torkilv', id: 2 })], '1'));
    assert.ok(!isApproved(policy, [approval(TORKIL, 'rejected')], '1'));
    assert.ok(!isApproved(policy, [approval(TORKIL, 'approved', 'merge-gate')], '1'));
    assert.ok(!isApproved(policy, [approval()], '2'), 'an old approval must not count in a re-run');
  });
});

describe('the whole gate against a fake GitHub', () => {
  const servers = [];
  after(() => servers.forEach((server) => server.close()));

  async function fakeGitHub(overrides = {}) {
    const state = { head: HEAD, draft: false, labels: [], files: [modified('README.md')], checkRuns: green(), reviews: [], threads: [], approvals: [], ciRuns: [ciRun(1, CI_SUITE)], posted: [], ...overrides };
    const pr = () => ({
      number: 7,
      state: 'open',
      draft: state.draft,
      html_url: 'https://github.test/pr/7',
      changed_files: state.files.length,
      labels: state.labels.map((name) => ({ name })),
      base: { ref: 'main', sha: OLDER, repo: { full_name: 'o/r' } },
      head: { sha: state.head, ref: 'feature', repo: { full_name: 'o/r' } },
    });
    const routes = {
      '/repos/o/r/pulls': () => [pr(), ...(state.closed ? [{ ...pr(), number: 6, state: 'closed', ...state.closedPr }] : [])],
      '/repos/o/r/pulls/6/reviews': () => state.closed,
      '/repos/o/r/pulls/7': () => {
        state.onPr?.(state);
        return pr();
      },
      '/repos/o/r/pulls/7/files': () => state.files,
      '/repos/o/r/pulls/7/reviews': () => state.reviews,
      [`/repos/o/r/commits/${HEAD}/check-runs`]: () => ({ check_runs: state.checkRuns }),
      '/repos/o/r/actions/runs': () => ({ workflow_runs: state.ciRuns }),
      '/repos/o/r/actions/runs/99/approvals': () => state.approvals,
      '/graphql': () => ({
        data: { repository: { pullRequest: { timelineItems: { nodes: state.baseChanges ?? [] }, reviewThreads: {
          pageInfo: { hasNextPage: false },
          nodes: state.threads.map((t) => ({ ...t, comments: { nodes: [{ body: t.body, author: { login: t.author }, pullRequestReview: { databaseId: t.reviewId } }] } })),
        } } } },
      }),
    };
    const server = createServer((req, res) => {
      const { pathname } = new URL(req.url, 'http://x');
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        if (pathname === '/repos/o/r/check-runs' && req.method === 'POST') {
          state.posted.push({ ...JSON.parse(body), token: req.headers.authorization });
          return res.end('{}');
        }
        if (pathname === '/graphql' && JSON.parse(body).variables.number === 6) state.closedThreadsRead = true;
        const route = routes[pathname.replace(/[0-9a-f]{40}/, HEAD)];
        res.statusCode = route ? 200 : 404;
        res.end(JSON.stringify(route?.() ?? {}));
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    state.url = `http://127.0.0.1:${server.address().port}`;
    return state;
  }

  async function gate(state, command, extra = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'gate-'));
    const files = { event: join(dir, 'event.json'), output: join(dir, 'output'), summary: join(dir, 'summary') };
    writeFileSync(files.event, JSON.stringify(extra.event ?? { workflow_run: { head_sha: HEAD } }));
    writeFileSync(files.output, '');
    const child = spawn(process.execPath, [here('gate.mjs'), command], {
      env: {
        PATH: process.env.PATH,
        GITHUB_API_URL: state.url,
        GITHUB_GRAPHQL_URL: `${state.url}/graphql`,
        GITHUB_SERVER_URL: 'https://github.test',
        GITHUB_REPOSITORY: 'o/r',
        GITHUB_TOKEN: 'read-only',
        GITHUB_RUN_ID: '99',
        GITHUB_RUN_ATTEMPT: '1',
        GITHUB_EVENT_PATH: files.event,
        GITHUB_OUTPUT: files.output,
        GITHUB_STEP_SUMMARY: files.summary,
        MERGE_GATE: 'on',
        MERGE_GATE_APP_TOKEN: 'app',
        MERGE_GATE_WAIT_SECONDS: '0',
        MERGE_GATE_POLL_SECONDS: '0.02',
        PR_NUMBER: '7',
        PR_SHA: HEAD,
        ...extra.env,
      },
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const code = await new Promise((resolve) => child.on('close', resolve));
    const outputs = {};
    for (const [, name, , value] of readFileSync(files.output, 'utf8').matchAll(/^(\w+)<<(\S+)\n([\s\S]*?)\n\2$/gm)) outputs[name] = value;
    return { code, stderr, outputs };
  }
  const assessed = async (overrides, extra) => (await gate(await fakeGitHub(overrides), 'assess', extra)).outputs.verdict;

  test('a clean PR passes, and assessing it writes nothing to GitHub', async () => {
    const state = await fakeGitHub();
    const { outputs } = await gate(state, 'assess');
    assert.deepEqual([outputs.verdict, outputs.number, outputs.sha], ['pass', '7', HEAD]);
    assert.equal(state.posted.length, 0);
  });

  test('blocks a failing test, a planted security hole, a missing review and a faked check', async () => {
    assert.equal(await assessed({ checkRuns: withRun(run(ci.name, ACTIONS, 'failure')) }), 'block');
    assert.equal(await assessed({ reviews: [review(HEAD)], threads: [thread()] }), 'block');
    assert.equal(await assessed({ threads: [thread()] }), 'block');
    assert.equal(await assessed({ checkRuns: green().slice(0, 2) }), 'block');
    assert.equal(await assessed({ checkRuns: withRun(run(security.name, ACTIONS)) }), 'block');
  });

  test('only the newest run of the real CI file counts', async () => {
    const inSuite = (id, conclusion) => ({ ...run(ci.name, ACTIONS, conclusion), check_suite: { id } });
    const reviews = green().slice(1);
    const two = (older, newer) => ({
      checkRuns: [inSuite(1, older), inSuite(2, newer), ...reviews],
      ciRuns: [ciRun(8, 1), ciRun(9, 2)],
    });
    assert.equal(await assessed(two('failure', 'success')), 'pass');
    assert.equal(await assessed(two('success', 'failure')), 'block');

    const forged = [ciRun(9, 2, ci.workflow, 'feature', 'o/r', 'failure')];
    assert.equal(await assessed({ ...two('failure', 'success'), ciRuns: forged }), 'block', 'a forged CI OK in the real suite');
    const faked = [ciRun(8, 1), ciRun(9, 2, '.github/workflows/fake.yml')];
    assert.equal(await assessed({ ...two('failure', 'success'), ciRuns: faked }), 'block');
    assert.equal(await assessed({ ...two('success', 'success'), ciRuns: [] }), 'block');
  });

  test('CI from another branch or repo with the same commit does not count', async () => {
    assert.equal(await assessed({ ciRuns: [ciRun(1, CI_SUITE, ci.workflow, 'other')] }), 'block');
    assert.equal(await assessed({ ciRuns: [ciRun(1, CI_SUITE, ci.workflow, 'feature', 'fork/r')] }), 'block');
  });

  test('a branch or commit that has been in a PR with another base is blocked', async () => {
    const evil = { base: { ref: 'evil', repo: { full_name: 'o/r' } } };
    const elsewhere = (ref, sha) => ({ head: { ref, sha, repo: { full_name: 'o/r' } } });
    const other = (closedPr) => assessed({ closed: [], closedPr }, { event: { issue: { number: 7 } } });
    assert.equal(await other({ ...evil, ...elsewhere('feature', OLDER) }), 'block');
    assert.equal(await other({ ...evil, ...elsewhere('other', HEAD) }), 'block');
    assert.equal(await other({ ...evil, ...elsewhere('other', OLDER) }), 'pass');
    assert.equal(await other(elsewhere('feature', OLDER)), 'pass');
    const earlier = { closed: [review(OLDER)], closedPr: elsewhere('feature', OLDER) };
    assert.equal(await assessed(earlier, { event: { issue: { number: 7 } } }), 'pass', 'findings follow the commit, not the branch');
    assert.equal(await assessed({ baseChanges: [{ __typename: 'BaseRefChangedEvent' }] }), 'block');
  });

  test('a newer CI run that has not reported yet is waited for', async () => {
    const ciRuns = [ciRun(1, CI_SUITE), ciRun(2, CI_SUITE + 1)];
    assert.equal(await assessed({ ciRuns }), 'block');
  });

  test('waits for a review that is still running', async () => {
    const pending = withRun(run(security.name, CURSOR, null, 'in_progress'));
    let calls = 0;
    const onPr = (state) => {
      if (++calls === 3) state.checkRuns = green();
    };
    assert.equal(await assessed({ checkRuns: pending, onPr }, { env: { MERGE_GATE_WAIT_SECONDS: '20' } }), 'pass');
  });

  test('says nothing about drafts or a commit that is no longer the newest', async () => {
    assert.equal(await assessed({ draft: true }), 'none');
    assert.equal(await assessed({ head: 'c'.repeat(40) }), 'none');
    let calls = 0;
    const onPr = (state) => {
      if (++calls === 2) state.head = 'c'.repeat(40);
    };
    assert.equal(await assessed({ onPr }), 'none');
  });

  test('closing a PR and opening it again from the same commit keeps its findings', async () => {
    const state = await fakeGitHub({ closed: [review(HEAD)] });
    assert.equal((await gate(state, 'assess', { event: { issue: { number: 7 } } })).outputs.verdict, 'block');
    assert.ok(state.closedThreadsRead);
  });

  test('a comment judges the PR it is on', async () => {
    assert.equal(await assessed({}, { event: { issue: { number: 7 } } }), 'pass');
  });

  test('"Hold" in any case holds everything', async () => {
    assert.equal(await assessed({}, { env: { MERGE_GATE: 'Hold' } }), 'hold');
  });

  test('a GitHub error fails the run instead of passing', async () => {
    const state = await fakeGitHub();
    const { code, outputs } = await gate({ url: `${state.url}/broken` }, 'assess');
    assert.notEqual(code, 0);
    assert.equal(outputs.verdict, undefined);
  });

  test('reports with the app token, and waiting is not a passing conclusion', async () => {
    const cases = [
      [{}, 'success'],
      [{ files: [modified('fly.toml')] }, 'action_required'],
      [{ threads: [thread()] }, 'failure'],
      [{ checkRuns: [] }, 'failure'],
    ];
    for (const [overrides, conclusion] of cases) {
      const state = await fakeGitHub(overrides);
      await gate(state, 'report');
      assert.deepEqual(
        state.posted.map((c) => [c.name, c.head_sha, c.conclusion, c.token]),
        [['Merge gate', HEAD, conclusion, 'Bearer app']],
      );
    }
  });

  test('a slow run reports the state now, not what it found earlier', async () => {
    const state = await fakeGitHub();
    assert.equal((await gate(state, 'assess')).outputs.verdict, 'pass');
    state.threads = [thread()];
    await gate(state, 'report');
    assert.equal(state.posted[0].conclusion, 'failure');

    state.head = 'c'.repeat(40);
    assert.match((await gate(state, 'report')).stderr, /changed after it was judged/);
    assert.equal(state.posted.length, 1);
  });

  /** Asks Torkil first, as the workflow does, then finalizes with what he was asked about. */
  async function finalizeAfterAsking(state, { change = {}, env = {} } = {}) {
    const { outputs } = await gate(state, 'assess');
    assert.equal(outputs.verdict, 'hold');
    Object.assign(state, change);
    return gate(state, 'finalize', { env: { REASONS: outputs.reasons, ...env } });
  }

  const waiting = { files: [modified('fly.toml')], approvals: [{ state: 'approved', user: TORKIL, environments: [{ name: 'torkil-approval' }] }] };
  test("Torkil's approval turns a waiting PR green", async () => {
    const state = await fakeGitHub(waiting);
    await finalizeAfterAsking(state);
    assert.equal(state.posted[0].conclusion, 'success');
  });

  test('an approval does not cover a reason Torkil was not shown', async () => {
    const state = await fakeGitHub({ ...waiting, labels: ['ask-torkil'] });
    const { code, stderr } = await finalizeAfterAsking(state, { change: { threads: [thread()] } });
    assert.notEqual(code, 0);
    assert.match(stderr, /reasons to wait changed/);
    assert.equal(state.posted.length, 0);
  });

  test('a new finding that reads the same as an approved one still needs a new approval', async () => {
    const bugbot = { body: 'Needs Torkil <!-- BUGBOT_BUG_ID: 1 -->' };
    for (const [before, after] of [
      [{ threads: [thread()] }, { threads: [thread({ id: 'T2' })] }],
      [{ threads: [thread(bugbot)] }, { threads: [thread({ ...bugbot, id: 'T2' })] }],
      [{ reviews: [review(HEAD)] }, { reviews: [{ ...review(HEAD), id: 2 }] }],
    ]) {
      const state = await fakeGitHub({ ...waiting, labels: ['ask-torkil'], ...before });
      assert.match((await finalizeAfterAsking(state, { change: after })).stderr, /reasons to wait changed/);
      assert.equal(state.posted.length, 0);
    }
  });

  test('no approval, a new commit or a re-run after approval reports nothing', async () => {
    for (const [error, change, env] of [
      [/No approval/, { approvals: [] }],
      [/changed after it was judged/, { head: 'c'.repeat(40) }],
      [/No approval/, {}, { GITHUB_RUN_ATTEMPT: '2' }],
    ]) {
      const state = await fakeGitHub(waiting);
      const { code, stderr } = await finalizeAfterAsking(state, { change, env });
      assert.notEqual(code, 0);
      assert.match(stderr, error);
      assert.equal(state.posted.length, 0);
    }
  });

  test('an approval does not cover CI that failed in the meantime', async () => {
    const state = await fakeGitHub(waiting);
    await finalizeAfterAsking(state, { change: { checkRuns: withRun(run(ci.name, ACTIONS, 'failure')) } });
    assert.equal(state.posted[0].conclusion, 'failure');
  });
});

describe('the workflow file', () => {
  const workflow = readFileSync(here('../workflows/merge-gate.yml'), 'utf8');
  const jobs = Object.fromEntries(
    workflow.split(/^jobs:\n/m)[1].split(/^(?= {2}[\w-]+:\n)/m).map((text) => [/^ {2}([\w-]+):/.exec(text)[1], text]),
  );

  test('does nothing until MERGE_GATE is set', () => {
    assert.match(jobs.assess, /if: >-\n\s+vars\.MERGE_GATE != '' && \(/);
    for (const [job, needs] of [['report', 'assess'], ['approval', 'report'], ['finalize', 'approval']]) {
      assert.match(jobs[job], new RegExp(`needs: .*\\b${needs}\\b`));
      assert.doesNotMatch(jobs[job], /always\(\)|failure\(\)|cancelled\(\)/);
    }
    assert.match(jobs.report, /vars\.MERGE_GATE == 'on' \|\| vars\.MERGE_GATE == 'hold'/);
  });

  test('runs only from main and never checks out the PR', () => {
    const triggers = workflow.split(/^on:\n/m)[1].split(/^permissions:/m)[0];
    assert.deepEqual(triggers.match(/^ {2}\w+/gm).map((t) => t.trim()), ['workflow_run', 'issue_comment']);
    assert.doesNotMatch(workflow, /^\s+(ref|repository):/m);
  });

  test('only CI runs the gate judges can replace a run that waits for Torkil', () => {
    const group = /^ {2}group: (.*)$/m.exec(workflow)[1];
    assert.match(group, /github\.event\.workflow_run\.event == 'pull_request' && .* \|\| github\.run_id \}\}$/);
  });

  test('no job may write, and the key is only reachable in the merge-gate environment', () => {
    assert.doesNotMatch(workflow.replaceAll('permission-checks: write', ''), /: write/);
    for (const [name, text] of Object.entries(jobs)) {
      if (text.includes('secrets.')) assert.match(text, /^ {4}environment: merge-gate$/m, name);
    }
  });

  test('every job gets what the script reads', () => {
    for (const [job, names] of [
      ['report', ['GITHUB_TOKEN', 'MERGE_GATE', 'MERGE_GATE_APP_TOKEN', 'PR_NUMBER', 'PR_SHA']],
      ['finalize', ['GITHUB_TOKEN', 'MERGE_GATE', 'MERGE_GATE_APP_TOKEN', 'PR_NUMBER', 'PR_SHA', 'REASONS']],
    ]) {
      for (const name of names) assert.match(jobs[job], new RegExp(`^ {10}${name}: `, 'm'), `${job} ${name}`);
    }
  });

  test('shell commands contain no expressions', () => {
    for (const [line] of workflow.matchAll(/^\s+(?:- )?run: .*$/gm)) assert.doesNotMatch(line, /\$\{\{/);
  });
});
