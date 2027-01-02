// Pure decision logic: no network, no clock. Anything not recognised ends in "hold" or "block".

/** Reasons, strongest first. The strongest one present decides the verdict. */
const ORDER = ['block', 'wait', 'hold'];

const block = (text) => ({ kind: 'block', text });
const wait = (text) => ({ kind: 'wait', text });
const hold = (text) => ({ kind: 'hold', text });
/** Two findings can read the same. The source tells them apart, so an approval covers only the ones shown. */
const from = (source, reason) => ({ ...reason, source });

export function globToRegExp(glob) {
  const source = glob
    .split(/(\*\*\/|\*\*|\*)/)
    .map((part) => {
      if (part === '**/') return '(?:.*/)?';
      if (part === '**') return '.*';
      if (part === '*') return '[^/]*';
      return part.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('');
  return new RegExp(`^${source}$`);
}

const matches = (path, globs = []) => globs.some((glob) => globToRegExp(glob).test(path));

const isPackageFile = (path) => /(^|\/)package(-lock)?\.json$/.test(path);

function judgePath(policy, path, removed) {
  const rule = policy.rules.find((r) => matches(path, r.paths) && !matches(path, r.except));
  if (!rule) return hold(`\`${path}\`: not covered by any rule`);
  let action = rule[policy.stage];
  if (action === 'never') {
    if (!removed) return block(`\`${path}\`: ${rule.why}`);
    action = 'hold';
  }
  if (removed && rule.removed) action = rule.removed;
  if (action === 'allow') return null;
  return hold(`\`${path}\`: ${removed ? 'removes ' : ''}${rule.why}`);
}

const VERSION = /^[\^~]?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/;

function isMinorUpgrade(from, to) {
  const a = VERSION.exec(from ?? '')?.slice(1).map(Number);
  const b = VERSION.exec(to ?? '')?.slice(1).map(Number);
  if (!a || !b || a[0] !== b[0]) return false;
  if (a[0] === 0 && a[1] !== b[1]) return false;
  return b[1] > a[1] || (b[1] === a[1] && b[2] >= a[2]);
}

/** Only version numbers may change freely. Scripts, engines, overrides etc. decide what CI runs. */
export function judgePackageJson(path, before, after, stage) {
  if (!before || !after) return [hold(`\`${path}\`: added, removed or unreadable`)];
  const reasons = [];
  const versionFields = ['dependencies', 'devDependencies'];
  const fields = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const field of fields) {
    if (JSON.stringify(before[field]) === JSON.stringify(after[field])) continue;
    if (!versionFields.includes(field)) {
      reasons.push(hold(`\`${path}\`: changes \`${field}\``));
      continue;
    }
    const from = before[field] ?? {};
    const to = after[field] ?? {};
    for (const name of new Set([...Object.keys(from), ...Object.keys(to)])) {
      if (from[name] === to[name]) continue;
      if (to[name] !== undefined && !VERSION.test(to[name])) {
        reasons.push(hold(`\`${path}\`: \`${name}\` has an unusual version, \`${to[name]}\``));
      } else if (stage === 'production' && field === 'dependencies' && !isMinorUpgrade(from[name], to[name])) {
        reasons.push(
          hold(`\`${path}\`: \`${name}\` ${from[name] ?? 'new'} → ${to[name] ?? 'removed'} is more than a minor upgrade of a package the app runs on`),
        );
      }
    }
  }
  return reasons;
}

const PACKAGE_NAME = /^(?:@[a-z0-9~-][\w.~-]*\/)?[a-zA-Z0-9~-][\w.~-]*$/;
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;

/** The address must be exactly the one npm would build, so nothing like `/../` can point elsewhere. */
function isFromRegistry(location, entry) {
  const name = location.split('node_modules/').pop();
  const clean = location.split('/').every((part) => part && part !== '.' && part !== '..');
  if (!clean || !PACKAGE_NAME.test(name) || !EXACT_VERSION.test(entry.version ?? '')) return false;
  if (entry.link || !entry.integrity || (entry.name && entry.name !== name)) return false;
  return entry.resolved === `https://registry.npmjs.org/${name}/-/${name.split('/').pop()}-${entry.version}.tgz`;
}

/** Every changed package must come from the npm registry under its own name, with a checksum. */
export function judgeLockfile(path, before, after) {
  if (!before?.packages || !after?.packages) return [hold(`\`${path}\`: added, removed or unreadable`)];
  const reasons = [];
  for (const field of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (field !== 'packages' && JSON.stringify(before[field]) !== JSON.stringify(after[field])) {
      reasons.push(hold(`\`${path}\`: changes \`${field}\``));
    }
  }
  for (const [location, entry] of Object.entries(after.packages)) {
    const old = before.packages[location];
    if (JSON.stringify(entry) === JSON.stringify(old)) continue;
    // The repo's own packages are listed by folder. npm checks them against their package.json.
    if (!location.includes('node_modules/') && old) continue;
    if (!isFromRegistry(location, entry)) {
      reasons.push(hold(`\`${path}\`: \`${location}\` does not plainly come from the npm registry under its own name`));
    }
  }
  return reasons;
}

function judgeFiles(policy, input) {
  const { files, changedFiles, packages = {} } = input;
  const reasons = [];
  if (files.length === 0 || files.length !== changedFiles) {
    reasons.push(hold(`only ${files.length} of ${changedFiles} changed files could be listed`));
  }
  for (const file of files) {
    const removed = file.status === 'removed';
    const sides = [[file.filename, removed]];
    if (file.status === 'renamed') sides.push([file.previous_filename, true]);
    for (const [path, gone] of sides) {
      if (!isPackageFile(path)) {
        reasons.push(judgePath(policy, path, gone));
      } else if (file.status !== 'modified') {
        reasons.push(hold(`\`${path}\`: added, removed or renamed`));
      } else {
        const { before, after } = packages[path] ?? {};
        const judge = path.endsWith('package-lock.json') ? judgeLockfile : judgePackageJson;
        reasons.push(...judge(path, before, after, policy.stage));
      }
    }
  }
  return reasons;
}

/** If a check appears more than once, all of them must have succeeded. */
function checkState(runs, { name, appId }) {
  const own = runs.filter((run) => run.name === name && run.app?.id === appId);
  if (own.length === 0) return 'missing';
  if (own.some((run) => run.status !== 'completed')) return 'pending';
  const conclusions = [...new Set(own.map((run) => run.conclusion))];
  return conclusions.length === 1 ? conclusions[0] : conclusions.filter((c) => c !== 'success').join(', ');
}

/**
 * Who wrote a text from Cursor: "security" unless it is plainly from Bugbot or an ignored automation.
 * Cursor rewrites older reviews as "Stale comment" and drops the marker at the top, so the links
 * further down are read too. Empty bodies are replies in a thread.
 */
function sourceOf(policy, body) {
  if (!body?.trim()) return 'nobody';
  const ids = [...body.matchAll(/(?:CURSOR_AUTOMATION_ID: |cursor\.com\/automations\/)([0-9a-f]{8}-[0-9a-f-]{27})/g)];
  if (ids.some(([, id]) => !policy.ignoredAutomations.includes(id))) return 'security';
  if (/<!-- BUGBOT_(REVIEW|BUG_ID)|cursor\.com\/bugbot/.test(body)) return 'Bugbot';
  return ids.length > 0 ? 'nobody' : 'security';
}

const needsTorkil = (body) => /needs torkil/i.test(body);

/**
 * The checks are not enough. The security check says "success" even when it finds something, and
 * Bugbot looks only at what is new since its last review, so an earlier finding can drop out.
 */
function reviewFindings(policy, { reviews, threads, headSha }) {
  const findings = [];
  const add = (source, text) => findings.push({ source, text });
  for (const review of reviews) {
    if (review.user?.login !== 'cursor[bot]' || sourceOf(policy, review.body) !== 'security') continue;
    // A dismissed review still counts: dismissing is not a way to dispute a finding.
    if (review.state === 'APPROVED') continue;
    const own = threads.filter((thread) => thread.reviewId === review.id);
    if (review.commit_id === headSha) add(`review ${review.id}`, 'the security review reported a finding on this commit');
    else if (own.length === 0) add(`review ${review.id}`, 'an earlier security finding has no thread that shows it was fixed');
  }
  for (const review of reviews) {
    if (review.user?.login !== 'cursor[bot]' || sourceOf(policy, review.body) !== 'Bugbot') continue;
    const reported = Number(/found (\d+) potential issue/.exec(review.body)?.[1] ?? 0);
    const left = threads.filter((thread) => thread.reviewId === review.id).length;
    if (left < reported) add(`review ${review.id}`, `Bugbot reported ${reported} issues in a review, but only ${left} of its threads are left`);
  }
  for (const thread of threads) {
    const source = sourceOf(policy, thread.body);
    if (thread.author !== 'cursor' || source === 'nobody' || (source === 'Bugbot' && needsTorkil(thread.body))) continue;
    if (!thread.isResolved) add(`thread ${thread.id}`, `\`${thread.path}\`: unresolved ${source} thread`);
    else if (!thread.isOutdated) add(`thread ${thread.id}`, `\`${thread.path}\`: ${source} thread resolved, but the code it points at did not change`);
  }
  return findings;
}

function judgeReviews(policy, input) {
  const { ci, quality, security } = policy.requiredChecks;
  const asked = input.labels.includes(policy.askLabel);
  const finding = (text) =>
    asked ? hold(`${text} (disputed)`) : block(`${text}. Fix it, or add the label \`${policy.askLabel}\` if it is wrong`);
  const reasons = [];
  const states = {};
  for (const [role, check] of Object.entries({ ci, quality, security })) {
    states[role] = checkState(input.checkRuns, check);
    if (['missing', 'pending'].includes(states[role])) reasons.push(wait(`\`${check.name}\` is ${states[role]}`));
  }
  const done = (role) => !['missing', 'pending', 'success'].includes(states[role]);
  if (done('ci')) reasons.push(block(`\`${ci.name}\` ended as ${states.ci}`));
  if (done('security')) reasons.push(block(`\`${security.name}\` ended as ${states.security}`));
  if (done('quality')) {
    const text = `\`${quality.name}\` ended as ${states.quality}`;
    reasons.push(['neutral', 'failure'].includes(states.quality) ? finding(text) : block(text));
  }
  if (input.threadsTruncated) reasons.push(finding('too many review threads to read them all'));
  reasons.push(...reviewFindings(policy, input).map(({ source, text }) => from(source, finding(text))));
  for (const { id, author, body, path } of input.threads) {
    if (author !== 'cursor' || sourceOf(policy, body) !== 'Bugbot' || !needsTorkil(body)) continue;
    reasons.push(from(`thread ${id}`, hold(`\`${path}\`: Bugbot says it needs Torkil`)));
  }
  return reasons;
}

/**
 * @returns {{ verdict: 'pass' | 'hold' | 'block' | 'wait', reasons: { kind: string, text: string, source?: string }[] }}
 */
export function decide(policy, input) {
  if (!['pre-production', 'production'].includes(policy.stage)) throw new Error(`Unknown stage: ${policy.stage}`);
  const reasons = [...judgeReviews(policy, input), ...judgeFiles(policy, input)].filter(Boolean);
  if (input.baseBranch !== policy.baseBranch) reasons.push(block(`the PR does not target \`${policy.baseBranch}\``));
  if (input.otherBase) {
    reasons.push(block('this branch or commit has been in a PR with another base, so its checks can\'t be trusted. Open a new PR from a new branch, with a new commit'));
  }
  if (input.fromFork) reasons.push(hold('the PR comes from a fork'));
  if (input.holdEverything) reasons.push(hold('the gate is set to hold every PR'));
  if (input.labels.includes(policy.askLabel)) reasons.push(hold(`the PR has the label \`${policy.askLabel}\``));

  const strongest = ORDER.find((kind) => reasons.some((reason) => reason.kind === kind));
  if (!strongest) return { verdict: 'pass', reasons };
  if (strongest === 'hold' && input.approved === true) return { verdict: 'pass', reasons };
  return { verdict: strongest, reasons };
}

/** The environment alone is not trusted: GitHub creates a missing one without any reviewers. */
export function isApproved(policy, approvals, runAttempt) {
  if (Number(runAttempt) !== 1) return false;
  const own = approvals.filter((a) => a.environments.some((e) => e.name === policy.approvalEnvironment));
  return own.length > 0 && own.every((a) => a.state === 'approved' && policy.approvers.some((p) => p.id === a.user?.id));
}
