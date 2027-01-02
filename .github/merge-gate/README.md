# Merge gate

Decides whether agents may merge a PR into `main`, and reports the answer as the check **Merge gate**.

**It is off.** It does nothing until the repository variable `MERGE_GATE` is set, and it blocks nothing until the ruleset requires its check.

| Result | When | Check |
|---|---|---|
| May be merged | `CI OK`, Bugbot and the security review all succeeded on the newest commit, without findings, and no file has to wait | success |
| Waits for Torkil | The same, but a file has to wait (see `policy.json`), or the PR has the label `ask-torkil` | action required |
| Must not be merged | A check failed or is still missing after 20 minutes, a review found something, or the PR contains secrets or data files | failure |

Drafts get no result, which also blocks. Torkil can approve waiting PRs, never failed CI or a missing review.

## For agents

- **A finding:** fix it and resolve its thread. A finding counts as fixed only when the code it points at has changed. If you fixed it somewhere else, use `ask-torkil` as below.
- **A finding you think is wrong, or "Needs Torkil":** add the label `ask-torkil` and comment `/gate`. The label can only send a PR to Torkil, never let it through.
- **Target `main` from the start.** A branch or commit that has been in a PR with another base is blocked, because that base could have changed what CI ran. Open a new PR from a new branch, with a new commit.
- **Judge again without a new commit:** comment `/gate`.
- **Try it on any PR, read-only:** `GITHUB_TOKEN=$(gh auth token) GITHUB_REPOSITORY=roisalen/roisalen node .github/merge-gate/gate.mjs dry-run 21`
- **Tests:** `node --test .github/merge-gate/gate.test.mjs`

The paths can't show everything. Before production, other web and API code passes on paths alone, and Bugbot reports visible changes as "Needs Torkil".

## Setup (Torkil)

1. **Create a GitHub App** in the `roisalen` organisation with one permission, **Checks: read and write**, and no webhook. Install it on this repo only. Note its client ID and generate a private key.
2. **Create the environment `merge-gate`.** Allow deployments only from the branch `main`. Add the variable `MERGE_GATE_CLIENT_ID` and the secret `MERGE_GATE_PRIVATE_KEY`. Limiting it to `main` is what keeps PRs away from the key.
3. **Create the environment `torkil-approval`.** Add yourself as required reviewer, leave "Prevent self-review" off, turn off administrator bypass, and allow only `main`.
4. **Create the label** `ask-torkil`.
5. **Set the repository variable `MERGE_GATE`** to `dry-run` and check a few results under Actions, then set it to `on`.
6. **Test with PRs that must not pass** (list below).
7. **Require the check `Merge gate`** in the `main` ruleset, with your app as its source. Any other source would let a PR fake it.

To approve a PR, open its **Merge gate** check, follow the link to the run and choose **Review deployments**. A new commit, or a new reason to wait, needs a new approval.

`MERGE_GATE` values: `dry-run` shows results under Actions only, `on` reports them, and `hold` makes every PR judged from then on wait for Torkil. Once the check is required, removing the variable blocks every merge.

**Before production:** change `stage` in `policy.json` to `production`. Customer data, access control and most other code then wait too.

### Known limits

- A new PR with a new commit starts afresh: findings from the old PR come back only if the reviewers find them again. With the same commit, they follow along.
- Reviews belong to the commit too. If another PR with another base had this commit and has since moved on, under another branch name, the gate can't see that its reviews were of a different diff. CI is not affected.
- A PR is judged when its CI finishes or someone comments `/gate`. One that is already green stays green after you set `hold` or change `policy.json`, or if a reviewer adds a finding later. Comment `/gate` on open PRs to judge them again.
- **The gate guards against mistakes, not against someone tampering with the reviews.** Anyone with write access can edit or delete a reviewer's comment, and agents post as the same user as the reviewers. The gate notices a deleted Bugbot comment, or when all comments of a security review are gone, but not an edited comment.
- Cursor's review format is not documented. Text from Cursor that the gate doesn't recognise counts as a security finding.

### What only real PRs can prove

The tests use a fake GitHub. After step 5, check on real PRs that:

- a failing test, a planted security hole and a missing review each give a failure
- a workflow in the PR with a job called `Merge gate` does not satisfy the ruleset
- a PR that waits turns green after approval, and stops being green after a new commit
- without an approval, nothing turns green
