---
name: code-inspection
description: Inspect code changes from multiple perspectives and report findings with severity levels (P0, P1, P2). Launches lightweight sub-agents in parallel per perspective and reconciles their reports before summarizing. Use when reviewing a PR diff or branch changes, or when another skill requests a review. Reports findings only; does not make edits.
---

# Inspecting code

This skill is responsible only for identifying and reporting findings. It does not edit code, commit, or push. The caller (user or another skill) decides how to handle each finding.

## Severity levels

Assign each finding one of the following severities:

- **P0 (critical)**: Must not ship as-is. Data corruption or loss, security vulnerabilities, core functionality broken, regressions in existing behavior, failing build or tests, etc.
- **P1 (serious)**: Should be fixed before shipping. Logic errors, missing edge-case or error handling, failing to meet the goal of the change, missing tests for changed behavior, etc.
- **P2 (minor / not urgent)**: Worth fixing, though not immediately harmful. Clear duplication or dead code, confusing or misleading names or structure, bugs under unlikely conditions, etc.

When in doubt, judge by whether you can write out a concrete path to failure (which input or operation causes what outcome). Do not raise the severity if you cannot trace a concrete scenario.

Do not report formatting or personal-preference nitpicks. If the code violates documented repository conventions (`CLAUDE.md`, `AGENTS.md`, `CONTRIBUTING.md`, etc.), you may report it citing that convention.

## Procedure

### 1. Define the scope

Determine what changes to inspect and verify the exact range.

- If the caller specifies a range (commits, files, changes since the previous inspection, etc.), follow it. Receive the base point as a commit ID, or resolve the specified range to a commit ID and record it.
- If no range is specified and a PR is the target, inspect the entire PR diff. Determine the base point as follows:
  1. Get the base branch name from the caller or via `gh pr view --json baseRefName`. If neither provides it, stop and report instead of guessing.
  2. Refresh the base branch with `git fetch origin <base>`. A stale local `<base>` or `origin/<base>` causes changes already merged into base to leak into the diff. If fetching fails, do not proceed with stale refs—stop and report.
  3. Find the base point via `git merge-base origin/<base> HEAD` and record its commit ID. Take all subsequent diffs with `git diff <base-commit-id> HEAD`; do not use a local branch name or `origin/<base>` directly (diffing against the tip of `origin/<base>` pulls in newer base commits in reverse).
  4. Verify that the list of changed files (`git diff --name-only <base-commit-id> HEAD`) matches the PR's changed files (`gh pr view --json files` or the PR UI). If they do not match, first check whether local `HEAD` matches the PR's head (`gh pr view --json headRefOid`)—i.e., whether there are unpushed commits. Then retry once from step 2; if they still do not match, stop and report the mismatched files. If neither `gh` nor the PR UI is available to verify, note that in the report.
- Gather the goal of the change (PR description, request details, related tasks) whenever available, as meeting the goal is also part of the inspection.
- If findings from a previous inspection were provided, also verify whether each has been fixed.

### 2. Inspect from each perspective

Launch one lightweight sub-agent per perspective in parallel. Start from the perspectives below and add or drop perspectives as appropriate for the change (for example, omit irrelevant perspectives for test-only or docs-only changes):

- **Correctness**: logic bugs, edge cases, state handling, concurrency.
- **Error handling**: failure behavior, exceptions and invalid values, missing cleanup.
- **Security**: authentication/authorization, input validation, secret handling, injection.
- **Impact on existing behavior**: broken callers or compatibility, missing migrations or config updates.
- **Tests**: whether changed behavior is tested and whether tests actually verify that behavior.
- **Duplication and dead code**: reimplementing existing utilities, unused code, leftover debug code.
- **Alignment with goal**: whether the change achieves its goal and avoids unrelated changes.

Do not pass prior working-session context to the sub-agents; pass only the items below so they judge from the diff itself rather than being biased by implementation intent:

- The diff to inspect itself, or how to obtain it using the commit ID recorded in step 1 (e.g., `git diff <base-commit-id> HEAD`). Never pass mutable ref names like `origin/<base>` whose target could differ for the sub-agent. Also tell them they may read surrounding code as needed.
- Their assigned perspective and this skill's "Severity levels" definitions.
- The goal of the change (if known) and where repository conventions live.
- The reporting format: for each finding, include location (file and line), description, concrete path to failure, severity, and suggested fix. If there are no findings, return "none".

In an environment where sub-agents are unavailable, inspect each perspective yourself in sequence, re-reading the diff with one perspective at a time.

If a sub-agent fails or does not return results in the requested format, retry it once. If it still does not produce a usable result, inspect that perspective yourself. Never conflate "no findings" with "could not inspect" for any perspective.

### 3. Reconcile findings

Once all sub-agent reports are back, review the full set of findings before reporting:

- **Verify scope**: For any finding touching code outside the diff, distinguish between three cases:
  - Assumes changes outside the scope (additions, deletions, or edits to files not in the diff): the sub-agent likely looked at a different diff. Discard it and re-inspect that perspective using the recorded commit ID. Do not list this under "pre-existing issues outside the diff" either.
  - Changes within the diff affect code outside it (such as callers): treat as a normal finding.
  - Pre-existing bug unrelated to the changes in scope: handle as a "pre-existing issue outside the diff" per "Verify" below.
- **Verify**: Read the relevant code yourself for every finding to confirm the issue can actually happen. Remove false positives and pre-existing issues unrelated to the diff from the main list (report pre-existing issues separately with severities under "Pre-existing issues outside the diff": always report P0s, and include P1s/P2s only if important).
- **Deduplicate**: Merge duplicate findings reported from different perspectives into a single item, taking the higher severity.
- **Cross-check deferred items**: If previously deferred findings were provided, treat any finding with the same location and substance as deferred rather than counting it as a new finding—unless its severity has been re-evaluated (see step 4).
- **Normalize severities**: Check for calibration drift across perspectives and reassign severities according to "Severity levels".
- **Detect conflicts**: Look for findings whose suggested fixes contradict each other (fixing one worsens the other, or both alter the same spot in incompatible ways). When they conflict, assume the higher-severity fix takes priority and adjust the lower-severity finding to be compatible with it. If they cannot be reconciled, do not drop the lower-severity finding—keep it and state that it cannot be reconciled (leaving the choice to the caller). If two conflicting findings have the same severity and neither clearly wins, mark them as "needs decision".
- **Flag decisions**: In addition to severity, mark a finding as "needs decision" when multiple fixes exist that require a specification or design choice, or when it conflicts with the original request.

### 4. Report

Present the report in the following structure:

- Scope inspected and perspectives used.
- List of findings, ordered from highest to lowest severity (`P0`, `P1`, `P2`), each including:
  - Severity and whether it is marked "needs decision"
  - Location (file and line)
  - Description and concrete path to failure
  - Suggested fix
  - If it conflicted with another finding, which one and which took priority (or that they cannot be reconciled)
- If previous findings were provided, whether each has been resolved. Mark findings passed in as deferred as "deferred" and do not recount them as new findings; however, if subsequent changes altered the behavior at that spot, re-evaluate its severity against the current diff and note that you did so.
- Any pre-existing issues outside the diff, with severities, listed separately from the main findings.
- Any perspectives that could not be inspected, along with the reason.
- If there are no findings, state so explicitly along with the inspected scope and perspectives.
