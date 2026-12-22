---
name: pr-review-merge
description: Final finishing workflow to run after implementation is complete and committed. To minimize GitHub Actions runs, iterates local reviews via the code-inspection skill and fixes locally until no findings remain (up to 3 rounds)—fixing even non-deferred P2 findings—then pushes once, opens a PR, and merges once CI passes. Stops and reports whenever human judgment is needed. When invoked alongside an implementation request or a task-discovery skill, complete implementation and commit first before starting this flow.
---

# Local review through PR merge

## Policy

CI (GitHub Actions) runs on every push to a PR. To keep CI usage low, run the entire review-and-fix loop locally and push and open the PR only once at the end. Ideally, PR CI runs just once when the PR is created. (If workflows also trigger on pushes to the base branch, one additional run happens after merge; this procedure cannot avoid that.)

- During steps 1 through 4, commit locally but do not push.
- To reduce failures that only show up in CI, run the commands executed by the PR workflows under `.github/workflows/` locally before pushing and confirm they pass. Below, this is called "CI-equivalent checks". If any check cannot run locally (e.g., missing tools), note that in the PR description and final report.

## When to start

This skill is the **final** finishing step, not the starting point of a task.

- If invoked together with an implementation request or a task-discovery skill, first choose the task, implement it, and commit to a working branch. Pushing and opening a PR happen in step 5 of this skill, not earlier.
- Do not start a review if implementation is unfinished or uncommitted changes remain. Do not go looking for another existing PR to review either.
- If the current branch is the base branch itself (such as `main`), create a working branch before starting. If local base has unpushed commits, local base will remain ahead of `origin/<base>` after creating the working branch; resetting local base is hard to undo, so do not do it yourself—note it in the completion or stop report.
- If the current branch already has an open PR, still start at step 1. Because each push to an open PR triggers CI, do not push during steps 1 through 4; in step 5, push once without creating a new PR.

## Prerequisites

- GitHub CLI (`gh`) is available and authenticated.
- Determine the base branch via `gh pr view --json baseRefName` if a PR exists, or `gh repo view --json defaultBranchRef` otherwise. If the user specifies a base branch, use that.

## Procedure

### 1. Review

Inspect local changes using the `code-inspection` skill and obtain findings labeled `P0`, `P1`, and `P2`.

- Whether or not a PR exists, you are inspecting unpushed commits, so specify the scope explicitly: refresh base with `git fetch origin <base>`, compute the base point with `git merge-base origin/<base> HEAD`, and pass the range `git diff <base-commit-id> HEAD`. Pass the goal of the change (request details, related tasks) if known.
- On round 2 and later, pass the incremental range since the previous inspection (starting from the commit ID of `HEAD` at the previous inspection) along with the previous findings (including deferred ones) so the inspection verifies they are resolved.
- If base was merged after the previous inspection, diffing from the previous `HEAD` would mix in base-side changes. In that round, pass the full diff from a freshly computed merge-base instead of the incremental diff (still passing the previous findings).

Handle findings according to severity:

- **P0 (critical)**: Must fix. If its fix conflicts with another finding, the P0 fix takes priority.
- **P1 (serious)**: Must fix.
- **P2 (not urgent)**: Must fix, unless it is outside the scope of this change, in which case it may be deferred. When deferring a P2, either include the reason in the report or leave a comment in the relevant code explaining why it was deferred and how it should properly be fixed.

Do not fix items reported as "pre-existing issues outside the diff" as part of this change. If any pre-existing issue is P0, stop and report; include P1 and P2 pre-existing issues in the completion or stop report. If any perspective could not be inspected, inspect that perspective yourself before moving on.

### 2. Decide the next step

- If even one P0 or P1 finding is marked "needs decision", stop and report without fixing or pushing.
- For a P2 finding marked "needs decision", you may defer it and include it in the report if it is out of scope; if it is in scope, stop and report.
- If there are no findings to fix (P0, P1, or non-deferred P2—excluding previously deferred P2s whose severity has not been re-evaluated) and no deferral comments to add, proceed to step 4.
- Otherwise, proceed to step 3.

### 3. Fix

Fix all P0 and P1 findings, and fix or defer P2 findings per step 1.

- When fixes conflict, prioritize the higher-severity finding (especially P0) and adjust other fixes to stay compatible. If a lower-severity finding cannot be reconciled, record the reason and defer it (if a P1 would have to be deferred, treat it as "needs decision" and stop and report).
- If you added code comments for deferred P2s, commit them as part of the fix.
- After fixing, run the CI-equivalent checks and confirm they pass.
- Commit (do not push) and return to step 1.
- Limit the review-and-fix loop to at most 3 rounds. Returns to step 1 from steps 4, 6, and 7 also count toward this limit. If the review after the 3rd fix still has P0/P1 findings or unrecorded P2 findings, stop and report. Even if no findings remain, if a 4th return to step 1 would be needed, stop and report rather than continuing.

### 4. Verify before pushing

After step 2 determines nothing remains to fix, verify the following in order before pushing. Follow the return target specified on each item (any return to step 1 counts toward the limit in step 3):

- The review evaluated in step 2 inspected the current `HEAD`. If any commits were made after it, return to step 1 to inspect them.
- There are no conflicts with a freshly fetched `origin/<base>` (`git fetch origin <base>`, checked with `git merge-tree --write-tree origin/<base> HEAD` or equivalent). If there are conflicts and they can be resolved mechanically by merging base, do so, commit, and return to step 1. If resolving them requires judgment, stop and report. Never rewrite history (`rebase`), even on an unpushed branch.
- CI-equivalent checks pass locally. If they fail, fix the cause, commit, and return to step 1 just as at the end of step 3.

### 5. Push and create a PR

- Push the working branch (`git push -u origin <branch>`). If rejected (e.g., a remote branch with the same name has different history), do not force push—stop and report. On authentication or network errors, check the cause and retry once; if it still fails, stop and report.
- If no PR exists, create one with `gh pr create`. In the description, include: the goal and summary of changes, the number of local review-and-fix rounds (as counted in step 3), any deferred P2 findings with reasons, and any checks that could not be run locally. If creation fails, check `gh pr view` to see whether the PR was actually created and use it if so; otherwise retry once, and if it still fails, stop and report.
- If a PR already exists, only push.

### 6. Wait for CI

Wait for completion with `gh pr checks --watch`. Immediately after creating a PR, checks may not yet be registered and the command can exit without reporting any checks. If zero checks are reported, wait briefly and check again; if workflows still have not started, do not merge—stop and report.

- If CI fails, investigate, fix locally, commit, and return to step 1. Go through steps 1–4 and push once as a batch (this fix counts toward the limit in step 3). If CI caught something that the local CI-equivalent checks missed, note that in the report.
- If the failure is clearly unrelated to this change (flaky test, infrastructure outage, etc.), rerun once. If it still fails, stop and report.

### 7. Merge

Once at least one check is reported and all checks pass, merge the PR (findings have already been handled per steps 2 and 4).

- Use a merge method allowed by the repository; default to squash (`gh pr merge --squash`) if unspecified.
- If base advanced after PR creation and caused conflicts, merge base locally to resolve them if mechanical and return to step 1 (counts toward the limit in step 3). If resolution requires judgment, stop and report.
- If branch protection requires human approval, do not attempt to merge—stop and report.

## When to stop and report

Stop and report to the user if any of the following occur:

- Any P0, P1, or in-scope P2 finding is marked "needs decision".
- A P1 finding would have to be deferred due to a conflict with a P0.
- A pre-existing issue outside the diff is P0.
- The iteration limit has been reached.
- A CI failure cannot be resolved.
- Human approval is required, or merge conflicts require judgment to resolve.
- An irreversible or destructive operation is required (rewriting history via force push or rebase, deleting branches or data, etc.).

In the report, include the PR URL (if created), remaining findings with their severities, why you stopped, and what decision you need from the user.

## Completion report

Once merged, briefly report: the PR URL, the number of local review-and-fix rounds (as counted in step 3), the number of PR CI runs (including reruns, excluding post-merge runs on base), a summary of fixed findings by severity, and any deferred P2 findings with their reasons (including file/line if code comments were added).
