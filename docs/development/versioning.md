# Versioning and commits

[Development](README.md) / Versioning

`src/harness/package.json` owns the canonical plugin version, but publication owns changes to that file. Developers do not bump it locally. Source host manifests remain versionless templates, and skill-local packages remain normally editable.

The release workflow changes only the canonical `version`, builds the complete `dist/harness/` artifact, and commits the canonical package and generated distribution together. The distribution package and both generated host manifests must all carry the same new version.

## Automatic eligibility and bump level

A push to `main` runs `.github/workflows/bump-version.yml`. Automatic publication is eligible when any commit after the most recent validated first-parent release record touches one of these inputs:

```text
src/harness/
.claude-plugin/
.agents/plugins/
scripts/build.js
scripts/artifact-paths.js
scripts/publish-release.js
tsconfig.json
package.json
package-lock.json
.gitattributes
.github/workflows/bump-version.yml
```

Directory matches use path boundaries and file matches are exact. `dist/` is not an input: direct output modification is a policy violation rather than a reason to rebuild it. Tests, documentation, local hooks, other workflows, and test-only tooling do not independently make a range eligible.

The range covers every commit since the validated release anchor, including merged commits and merge-resolution changes. Deletions, mode changes, and moves out of an input directory count. A reverted input change remains conservatively eligible. This range catch-up allows a later documentation-only push to publish an earlier source change whose release did not complete.

For an eligible automatic range, the highest subject tag wins:

```text
[bump:major] -> major
[bump:minor] -> minor
otherwise    -> patch
```

Once a range is eligible, tags in any subject in that range count, including a documentation commit. A tag alone does not make an otherwise irrelevant range eligible.

## Manual publication

Use the `Bump version` workflow's `workflow_dispatch` input on `main` for a deliberate manual patch, minor, or major release. Manual dispatch bypasses automatic input eligibility and uses exactly the selected level, even when no source change is pending or commit tags suggest another level. Do not run `scripts/bump-version.js` as a local release recipe.

The workflow validates its event, repository, ref, run ID, selected source history, and executed workflow definition before writing. Its read-only `test` job validates the event range, then calls `inspectPublication` on the checked-out event snapshot (current main for manual dispatch). `no eligible changes` selects a development-candidate gate; `ready` and validated `already published` skip that gate and its Python/dependency setup. Errors and unknown dispositions fail before installation. Manual patch, minor, and major requests therefore defer testing to the publisher even without pending source changes.

The write-enabled publisher depends on successful `test` and always inspects freshly fetched main. Preliminary selection does not authorize publication. An ordinary release gets one hosted gate against its exact versioned distribution; an ordinary non-release push gets one development gate. A documentation event can publish earlier unreleased source, and newer unpublished source arriving after a non-release gate intentionally requires an additional distribution gate. A previously published run is resolved against current main without rebuilding even when its original event still looks eligible. Queued events whose changes have already been published likewise avoid a second release.

Step summaries distinguish source-policy success from a completed development gate and report the number of completed distribution gates. The release workflow's hosted gates use `--skip-gif`; publication does not wait for a GIF gate. Pull requests also run the complete gate, including GIF tests and both converter preflights, inside the repository's development container. No hosted gate establishes native macOS execution coverage. Pull requests continue to test their pinned integration candidate; newer runs for the same PR cancel obsolete verification without affecting the publication queue.

## Publication transaction

Each successful publication creates one single-parent commit with this shape:

```text
src/harness/package.json   version change only
dist/harness/**           complete generated additions, changes, deletions, and modes
```

The subject remains `chore: bump version to X.Y.Z`. New publisher commits record the selected parent and workflow run ID in `Harness-Source` and `Harness-Release-Run` trailers. The source trailer equals the commit's parent. The run ID makes rerunning the same workflow request idempotent; the attempt number is not a release identity. The existing 3.1.9 release remains a valid legacy anchor without those newer trailers.

Release anchors and run identities are discovered on `main`'s first-parent history. A merge that moves a release onto second-parent ancestry fails the unreleased source-range policy and needs explicit operator recovery; the publisher does not guess another baseline. Removing published history also removes the evidence needed for run-ID deduplication.

The workflow's write-enabled job runs the release transaction in [`scripts/publish-release.js`](../../scripts/publish-release.js). Before committing, the publisher verifies source/package/manifest consistency, the selected increment, the complete working checkout, and the raw bytes and modes in the active Git index. It stages only the canonical package and all of `dist/`, sets both required timestamps for the new commit, validates that commit, and pushes without force, merge, or rebase.

The publisher retries at most three genuine push races. Every newer source snapshot gets a new version decision and a complete build/setup/test/validation cycle. Remote inspection confirms publication after a successful push or an uncertain transport result. A rerun that finds the same run's valid release reports `already published` without creating another version. Permission or policy rejection with an unchanged remote, stale executed workflow content (the workflow file or the publication script differing from the selected source), an unreadable remote outcome, or exhausted races fails explicitly.

Automatic runs with no pending eligible work report `no eligible changes`. Concurrency uses one `version-bump` group, keeps running work, and queues ordinary bursts; the finite queue is not a durable release-request log, so range catch-up remains authoritative.

The [version writer](../../scripts/bump-version.js), [release policy](../../scripts/release-policy.js), [publication script](../../scripts/publish-release.js), and [workflow](../../.github/workflows/bump-version.yml) implement this policy.

## Hook installation and merge synchronization

Run this once per clone:

```sh
git config core.hooksPath .githooks
```

This enables the lightweight `pre-commit`, `pre-merge-commit`, and timestamp `post-commit` hooks. The commit guards use only POSIX shell and Git; committing does not require Node, Python, Docker, dependency installation, or network access.

Ordinary commits reject staged changes anywhere under `dist/` or to the complete `src/harness/package.json` blob. The guard reads the active index and never rebuilds, fetches, restores, unstages, or edits it. There is no generic CI bypass.

A genuine merge can inherit an existing release only when the complete staged protected pair exactly matches the locally available `refs/remotes/origin/main`. Fetch that branch explicitly before retrying a merge when the reference is missing or stale. A fast-forward simply incorporates the existing release commit. Rebase source-only work onto it; do not recreate, amend, or manually combine generated release commits.

These hooks are local and bypassable, and fresh clones require explicit installation. Pull-request and push checks detect prohibited submitted history, but on an unrestricted branch post-push CI is not pre-admission enforcement. Publication validation is rigorous without being cryptographic proof of who controls a Git repository.

## Commit timestamps

Set both the author and committer dates to `1999-12-31T23:59:00-08:00`, including the exact offset. `git commit --date=` alone sets only the author date, and amend otherwise preserves the original author date.

Source validation checks every submitted commit reachable from the head and absent from the base (`head ^base`), including intermediate commits and real merges. It excludes the synthetic PR integration commit and history already in the base. Publication repeats this check from the latest validated release anchor. A later correctly dated commit cannot repair an earlier violation in that range.

GitHub-created merges use current timestamps and will fail the push check even if the PR passed. Integrate locally on up-to-date `main` with a fast-forward of compliant commits or create a local merge with both dates set. Keep `main` as the first parent. For example, after fetching and reviewing a branch named `feature`, run the following on `main` before pushing.

```sh
date_for_git='1999-12-31T23:59:00-08:00'
GIT_AUTHOR_DATE="$date_for_git" GIT_COMMITTER_DATE="$date_for_git" git merge --no-ff feature
node scripts/check-source-policy.js --base origin/main --head HEAD
```

Correct unpublished commits before pushing. If a failing commit has reached shared history, stop publication and coordinate recovery before any rewrite.

- CI exports `GIT_AUTHOR_DATE` and `GIT_COMMITTER_DATE` before its release commit.
- Locally, `.githooks/post-commit` corrects either date or offset, including on empty commits. Its tree-preserving `--only --amend` leaves unrelated staged content intact.

Hook configuration does not survive a fresh clone, so run the installation command again after cloning.
