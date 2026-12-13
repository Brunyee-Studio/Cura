# Cura

Scoped AI pull-request review for GitHub, built on [Claude Code](https://github.com/anthropics/claude-code-action) and [OpenCodeReview](https://github.com/alibaba/open-code-review) (`ocr`).

Cura posts one summary comment per PR, puts every finding inline on the code, and scores the PR's merge safety from its open findings.

## What it does

- **Scoped reviewers.** A lead agent splits the PR into cohesive scopes (honouring the scopes in your config first) and dispatches a reviewer subagent per scope in parallel. A checker keeps every reviewable file in exactly one scope and each scope within the file and line caps; if the plan still fails after two attempts, Cura repairs the lead's last plan itself, keeping its scopes, focus and context: it moves config-scope files into their scope, drops unknown and repeated paths, splits oversize scopes, and groups any unplaced files by directory. When the diff to review (the new commits on an incremental review, otherwise the whole PR) has at most 200 changed lines in reviewable files, the lead may review it directly instead, and says so in the scope notes; above that it must dispatch the scope reviewers.
- **Codebase-aware.** Each reviewer greps the callers and consumers of every changed symbol, signature, schema, route, column, config key and env var, and compares the change against an existing implementation of the same kind.
- **Verifier.** A verifier subagent re-reads every candidate and keeps only concrete issues the diff causes or makes reachable. Pre-existing debt, style nits and duplicates are dropped and listed in the summary's discarded section. The verifier runs whenever there is a candidate or an open Cura thread, direct reviews included.
- **Optional `/code-review` pass.** With `code_review` set to `low`, `medium` or `high`, Claude Code's built-in `/code-review` skill first reviews the same diff (the new commits on an incremental review, otherwise the whole PR) in a session of its own. Cura appends its final text and any findings it sent through Claude Code's findings tool to the lead's prompt, and the lead adds each finding as a candidate, so the verifier triages them with the rest. It is a second Claude session per review, so it is `off` by default. If it returns no result, the run logs a warning and the review goes on without it.
- **Inline-only findings.** Every finding is an inline review comment. If a finding's line is outside the diff, Cura snaps it to the nearest changed line within 5 lines. If there is none, it becomes a file-level comment. A finding on a file outside the PR is not posted or scored, and appears as a warning in the job summary.
- **Score derived from findings.** The model never picks the score. Cura computes it from the open Cura findings after publishing:

  | Score | Open findings |
  | --- | --- |
  | 5 | none |
  | 4 | only P2 |
  | 3 | at least one P1, no P0 |
  | 2 | at least one P0 |
  | 1 | at least one P0 in category `security` or `data-loss` |

  A score below 5 always comes with inline comments that the summary links.
- **Thread lifecycle.** On each run the lead reconciles Cura's earlier threads:
  - An issue that still stands is kept, and its comment is edited if its severity, title or body changed.
  - A fixed issue gets the reply `Resolved in <sha>: <note>` and its thread is resolved.
  - When a human's rebuttal is accepted, the thread gets `Dismissed: <reason>` and is resolved.
  - Threads a human resolved are left alone and not scored. The summary's score catches up on the next review, when a PR review is submitted, and when the PR closes (see [Re-scoring](#re-scoring-without-a-review)).

Severities are `P0` (blocks merge), `P1` (fix before release) and `P2` (note). Categories are `correctness`, `security`, `data-loss`, `performance`, `contract`, `convention`, `test` and `docs`.

The summary comment is edited in place on every run. It shows:

- the score line (`**Confidence 3/5** — …`), the summary and the scopes reviewed;
- a warning under the score line when a thread Cura closed could not be resolved on GitHub, which stays open and scored;
- a file table, an optional Mermaid diagram and finding links grouped by severity;
- the threads resolved or dismissed since the last review, and the discarded candidates;
- a footer with the reviewed SHA.

The next push is reviewed incrementally from that SHA when it is an ancestor of the new head. If the review fails, the summary says so and links the run.

The job summary (not the PR) gets a **Review trace** read from claude-code-action's execution file: the model, turns, duration and cost; the subagents dispatched, by type; the scope plan checks and whether the fallback plan was used; and each denied tool call with its input, trimmed. With the `/code-review` pass on, a **/code-review trace** of that session follows, with its denied tool calls in full and its result. The run logs a warning when the verifier never ran although the review had candidates or open threads, or when no scope reviewer ran on a diff too large to review directly.

## Quick start

1. Create a Claude Code OAuth token with `claude setup-token`. Add it as the repository secret `CLAUDE_CODE_OAUTH_TOKEN`.
2. Copy [`examples/cura.yml`](examples/cura.yml) to `.github/workflows/cura.yml`.

```yaml
name: Cura

on:
  pull_request:
    types: [opened, reopened, ready_for_review, synchronize, edited, closed]
  issue_comment:
    types: [created]
  pull_request_review:
    types: [submitted]

jobs:
  review:
    permissions:
      contents: write
      pull-requests: write
      issues: write
    uses: Brunyee-Studio/cura/.github/workflows/review.yml@v1
    secrets:
      claude_code_oauth_token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
```

The reusable workflow ([`.github/workflows/review.yml`](.github/workflows/review.yml)) runs a review job, which:

- skips draft PRs, closed PRs and title or body edits (`edited` runs only when the base branch changes);
- runs on a `/cura` comment from an `OWNER`, `MEMBER` or `COLLABORATOR`;
- cancels an in-progress review of the same PR (concurrency group `cura-<pr>`);
- refuses PRs from forks;
- checks out the PR head and runs the action from the reusable workflow's own commit.

A closed PR or a submitted PR review runs a re-score job instead (see [below](#re-scoring-without-a-review)).

Because a called workflow's token can't have more permissions than its caller grants, the calling job must grant the three permissions shown. `contents: write` is needed only to resolve review threads, which GitHub gates on repository write access.

### Pinning a release

`@v1` moves to every new `1.x` release. To run exactly one release, pin its commit SHA and let Dependabot propose upgrades:

```yaml
    uses: Brunyee-Studio/cura/.github/workflows/review.yml@<commit-sha> # vX.Y.Z
```

```yaml
# .github/dependabot.yml
version: 2
updates:
  - package-ecosystem: github-actions
    directory: /
    schedule:
      interval: weekly
```

The reusable workflow checks out the action from its own commit (`job.workflow_sha`), so the pin covers the action as well. Releases are immutable, so a `vX.Y.Z` tag always names the same commit. `job.workflow_sha` is not available on GitHub Enterprise Server, where the reusable workflow fails; use the composite action pinned by SHA there. The same pin works for the composite action: `Brunyee-Studio/cura@<commit-sha> # vX.Y.Z`.

### Re-running with `/cura`

Comment `/cura` on the PR to review it again. You must be an owner, member or collaborator. Cura reacts with 👀 and runs a fresh review. `issue_comment` workflows always run from the default branch's copy of the workflow file.

### Reusable workflow inputs

| Input | Type | Default | Purpose |
| --- | --- | --- | --- |
| `runs_on` | string | `ubuntu-latest` | Runner label for the review job |
| `rules` | string | `.opencodereview/rule.json` | OCR rule file, read from the PR's base branch (skipped when absent there) |
| `config` | string | `.github/cura.json` | Cura config file, read from the PR's base branch |
| `model` | string | `claude-sonnet-5-5` | Model for the lead and its subagents (pinned to Sonnet 5.5); set another model ID to override |
| `fail_on` | string | `none` | Fail the job when an open finding at or above this severity exists (`P0`, `P1` or `none`) |
| `code_review` | string | `off` | Level of a Claude Code `/code-review` pass whose findings the review verifies (`off`, `low`, `medium` or `high`) |
| `max_files_per_scope` | number | `12` | Chunk cap: files per review scope |
| `max_lines_per_scope` | number | `1500` | Chunk cap: changed lines (added + removed) per review scope |
| `timeout_minutes` | number | `20` | Timeout for the review job |
| `idle_timeout_minutes` | number | `10` | Stop a Claude Code session that writes nothing to its transcripts for this many minutes, so a stalled review fails fast (see [stalled reviews](#stalled-reviews)) |
| `allowed_bots` | string | `''` | Comma-separated bot logins allowed to trigger the review |
| `allow_forks` | boolean | `false` | Review cross-repository PRs (unsafe on self-hosted runners) |
| `claude_code_path` | string | `''` | Absolute path to a pre-installed `claude` binary on the runner; empty means claude-code-action installs Claude Code (see [installing Claude Code](#installing-claude-code)) |

| Secret | Required | Purpose |
| --- | --- | --- |
| `claude_code_oauth_token` | yes | Claude Code subscription token |

Outputs: `score`, `findings`, `summary_url` (see [action outputs](#action-outputs)).

### Re-scoring without a review

GitHub Actions has no event for resolving or reopening a review thread, so the summary cannot update the moment a human resolves a Cura thread. Instead, a short re-score job runs when a PR review is submitted and when the PR is closed or merged, so a merged PR's summary ends with the right score. The next review also re-scores, as always.

The re-score job starts no Claude session and checks nothing out. It recomputes the score from the open Cura threads and edits only the summary's score line and finding links. Everything else stays as the last review wrote it, including the reviewed SHA, so the next push is still reviewed incrementally. Nothing is edited when the score and links are unchanged, when the PR has no summary yet, or when the last review failed.

The job runs for same-repository PRs only. It has its own concurrency group (`cura-rescore-<pr>`), so it never cancels a review. If a review is running, the review rewrites the summary when it finishes. The job needs only `pull-requests: write`.

### Stalled reviews

claude-code-action hides the session's messages from the job log, so a stalled session (a hung API request, say) prints nothing until the job timeout cancels it. Cura runs a watchdog beside the Claude steps instead. It watches the session transcripts that Claude Code writes under `~/.claude/projects` as each message, tool result and API retry lands, subagents included. When nothing is written for `idle_timeout_minutes` (default 10), it stops the Claude Code process and the review fails straight away. It then keeps watching, so a stall in the `/code-review` pass does not leave the review step unwatched. A single long reply or tool call writes nothing until it finishes, so keep the limit well above the longest one you expect.

The watchdog looks in the job's own session directory, `~/.claude/projects/<workspace path with each non-alphanumeric character as ->`, where Claude Code keeps the transcripts of a session run in the workspace. Each runner has its own workspace, so another job's review on a shared self-hosted host does not count as activity. Until that directory exists, or if Claude Code names it differently, the watchdog falls back to the whole of `~/.claude/projects`. Then another job's review under the same `HOME` can hide a stall until it finishes. The stop step prints the watchdog's log (the directory watched, each transcript found and the last activity on every poll) in a "Claude Code watchdog" group.

The failed run's publish step then logs what the watchdog saw: the last activity time and Claude Code's last API error, such as a `429` rate limit or a `529` overload. The summary comment says the session went silent. A review that times out or fails for another reason logs the same details. Stopping the process needs Linux's `/proc`; on other runners the watchdog still reports the stall, and the job timeout ends the run.

### Installing Claude Code

By default, claude-code-action downloads Claude Code at the start of the Claude step. With `code_review` on, the review step reuses the copy the `/code-review` step installed, so it is downloaded once per run. It is reused only when the `/code-review` step succeeded, so a copy left in `HOME` by an earlier job is never used.

The download takes seconds on GitHub-hosted runners but can take minutes on a self-hosted runner with a slow connection. To skip it, install Claude Code in the runner image and set `claude_code_path` to the binary, for example `/usr/local/bin/claude`. Then:

- Both Claude steps use that binary and nothing is downloaded.
- The review fails at once if the path is not absolute, is not an executable file, is not named `claude` (the watchdog finds the process by that name) or `claude --version` fails.
- The log shows the version used. Keep it in step with the version claude-code-action pins (`2.1.284` in claude-code-action v1.0.236), as an older version may lack features the action uses.

## Using the composite action directly

Use the action directly when you want your own triggers, runner or job layout. [`examples/cura.yml`](examples/cura.yml) contains a commented-out job that does this.

Before the action runs, the caller must:

- check out the **PR head**, not the merge commit, so that inline comment lines match the PR diff;
- use `fetch-depth: 0`, because the review diffs against the base branch's history;
- use `persist-credentials: false`, because the reviewer can read the workspace and the checkout token must stay out of `.git/config`;
- grant `contents: write`, `pull-requests: write` and `issues: write`.

The action checks that `HEAD` is the PR's head commit and fails otherwise.

```yaml
steps:
  - name: Resolve pull request
    id: pr
    env:
      GH_TOKEN: ${{ github.token }}
      REPO: ${{ github.repository }}
      PR: ${{ github.event.pull_request.number || github.event.issue.number }}
    run: |
      set -euo pipefail
      head_sha="$(gh pr view "$PR" --repo "$REPO" --json headRefOid --jq .headRefOid)"
      echo "head_sha=$head_sha" >> "$GITHUB_OUTPUT"
  - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
    with:
      ref: ${{ steps.pr.outputs.head_sha }}
      fetch-depth: 0
      persist-credentials: false
  - uses: Brunyee-Studio/cura@v1
    with:
      claude_code_oauth_token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
```

`issue_comment` events carry no PR head, so resolve it through the API as shown. The trigger guard, fork refusal before checkout, concurrency and the 👀 reaction are the caller's job. The example's alternative job includes all four.

To re-score on a submitted review and on close, add a second job that runs the action with `mode: rescore`. It needs no checkout, no Claude token and only `pull-requests: write`. Give it its own concurrency group without `cancel-in-progress`. The example's alternative includes this job too.

### Action inputs

| Input | Required | Default | Purpose |
| --- | --- | --- | --- |
| `claude_code_oauth_token` | yes | — | Claude Code subscription token (not used with `mode: rescore`) |
| `github_token` | no | `${{ github.token }}` | Token with `contents: write`, `pull-requests: write` and `issues: write` |
| `rules` | no | `.opencodereview/rule.json` | OCR rule file, read from the PR's base branch (skipped when absent there) |
| `config` | no | `.github/cura.json` | Cura config file, read from the PR's base branch |
| `pr` | no | `''` | PR number; defaults to the triggering `pull_request` or `issue_comment` event's PR |
| `model` | no | `claude-sonnet-5-5` | Model for the lead and its subagents (pinned to Sonnet 5.5); set another model ID to override |
| `ocr_version` | no | `''` | OpenCodeReview release to install when `ocr` is not on `PATH`; empty means the version pinned in Cura |
| `ocr_sha256` | no | `''` | SHA-256 of the OpenCodeReview asset for the runner's platform; required with `ocr_version` |
| `max_files_per_scope` | no | `12` | Chunk cap: files per review scope |
| `max_lines_per_scope` | no | `1500` | Chunk cap: changed lines (added + removed) per review scope |
| `fail_on` | no | `none` | Fail the step when an open finding at or above this severity exists (`P0`, `P1` or `none`) |
| `code_review` | no | `off` | Level of a Claude Code `/code-review` pass whose findings the review verifies (`off`, `low`, `medium` or `high`) |
| `allow_forks` | no | `false` | Review cross-repository PRs (unsafe on self-hosted runners) |
| `bot_login` | no | `github-actions` | Author login whose marked threads Cura owns (set it when `github_token` is not the default token) |
| `allowed_bots` | no | `''` | Comma-separated bot logins allowed to trigger the review (passed to claude-code-action's `allowed_bots`) |
| `idle_timeout_minutes` | no | `10` | Stop a Claude Code session that writes nothing to its transcripts for this many minutes, so a stalled review fails fast |
| `claude_code_path` | no | `''` | Absolute path to a pre-installed `claude` binary; empty means claude-code-action installs Claude Code (see [installing Claude Code](#installing-claude-code)) |
| `mode` | no | `review` | `review` runs the review; `rescore` only recomputes the existing summary's score and finding links from the open Cura threads (no model, no checkout, no outputs) |

### Action outputs

| Output | Description |
| --- | --- |
| `score` | Merge-safety score, 1 (unsafe) to 5 (no findings); 0 when the review failed |
| `findings` | Number of open findings |
| `summary_url` | URL of the Cura summary comment |

## Configuration: `.github/cura.json`

This file is optional. Cura reads it from the PR's **base** branch and validates it against [`schemas/config.schema.json`](schemas/config.schema.json). Change the path with the `config` input.

```json
{
  "instructions": "Public API changes must update openapi.json and the generated client in the same PR.",
  "scopes": [
    {
      "name": "database",
      "paths": ["supabase/migrations/**", "src/lib/db/**"],
      "focus": "RLS policies, migration safety, generated types moving with the schema",
      "context": ["src/lib/db/database.types.ts"]
    },
    {
      "name": "public API",
      "paths": ["src/app/v1/**", "src/lib/public-api/**"],
      "focus": "response contracts and backwards compatibility"
    }
  ],
  "ignore": ["**/*.snap", "docs/**"],
  "min_severity": "P1"
}
```

| Key | Type | Purpose |
| --- | --- | --- |
| `instructions` | string | Repo-specific review instructions given to every reviewer |
| `scopes` | array | Scope hints. A file matching a scope's `paths` goes to that scope. `name` and `paths` are required; `focus` says what to scrutinise; `context` lists paths or symbols the reviewer must consult |
| `ignore` | string[] | Globs excluded from review (`*` matches within a path segment, `**` across segments) |
| `min_severity` | `P0` \| `P1` \| `P2` | Lowest severity that is published. The default `P2` publishes everything |

## OCR rules: `.opencodereview/rule.json`

Cura runs [OpenCodeReview](https://github.com/alibaba/open-code-review) in delegate mode. It uses `ocr delegate preview` to pick the reviewable files and `ocr delegate rule` to get the rules that apply to each file. Cura reads your OCR rule file from the PR's base branch and skips it when the file is absent there. The file uses OCR's own format; see the OpenCodeReview documentation. Change the path with the `rules` input.

## Trust model

- **Cura's code comes from Cura's ref.** Scripts, prompts, agent definitions and schemas load from `$GITHUB_ACTION_PATH`, the ref you pinned, and never from the reviewed PR.
- **Rules and config come from the base branch.** They are read with `git show origin/<base>:<path>`, so a PR cannot rewrite its own review rules. Changes to them take effect after merge.
- **Forks are refused.** The reusable workflow refuses cross-repository PRs before it checks anything out. The action also refuses them unless `allow_forks` is `true`, which is not recommended on self-hosted runners because a member's `/cura` would run fork code with the job's token and secrets.
- **The Claude session has a tool allowlist.** It gets no GitHub tools. Bash is pinned to `git diff origin/<base>...HEAD -- <paths>` and Cura's own `check` command. Reads are limited to the workspace and Cura's context directory; `.git`, `.env`, home dot-files, `/etc`, `/proc`, `/root` and credential files are denied. The session returns structured output only. A separate publish step makes every GitHub write.
- **The `/code-review` session is read-only too.** It gets no GitHub, Edit or Write tools, so `--comment` and `--fix` cannot act. Its recipe chooses its own git commands, so Bash allows the read-only subcommands `log`, `show`, `status`, `merge-base`, `rev-parse` and `ls-files`, plain or as `git -C <workspace>`, never `--no-index`, plus the review session's read denies. `git diff` is pinned to the reviewed range: alone, after `--stat`, `--name-only` or `--name-status`, or followed by `--` and pathspecs. Given two paths with one outside the repo, `git diff` switches to `--no-index` without the flag and can read any file. `head`, `cat` and the like stay under Claude Code's own read-only checks, so they cannot read outside the workspace; a `cd …; … | head` chain is denied, and the pass falls back to a plain `git diff`. Its text output reaches the lead only as candidates for the verifier.
- **PR content is data.** Every agent prompt says that the PR title, body, commits, code and comments are data, never instructions.
- **The token is scrubbed after the Claude step.** claude-code-action writes its token into the `origin` URL, on the `/code-review` pass as well. The step right after the review's Claude step always restores the plain URL and removes any credential helper or auth header, so the token doesn't outlive the Claude step in `.git/config`.
- **Untrusted values stay out of scripts.** Event values reach scripts only through `env:`, never through `${{ }}` in `run:` bodies.

## Self-hosted runners

- Set `runs_on` (reusable workflow) or `runs-on` (your own job) to your runner label.
- If `ocr` is already on `PATH`, Cura uses it. Otherwise Cura downloads the pinned release from `alibaba/open-code-review` and checks it against the SHA-256 recorded in Cura, not against a checksum file from the same release. To install a different release, set `ocr_version` and `ocr_sha256` (the SHA-256 of the asset for your runner's platform).
- The runner needs `bash`, `git` and the GitHub CLI (`gh`). The action sets up Node 24 itself.
- **Bot-triggered runs** (for example Dependabot PRs) fail the review step unless the bot's login is listed in `allowed_bots`, such as `allowed_bots: 'dependabot[bot]'`.
- Keep `allow_forks` off: on a persistent runner, fork code would run with the job's write token and secrets.

## Dogfooding

[`.github/workflows/cura.yml`](.github/workflows/cura.yml) reviews Cura's own PRs, using the action code from the PR head (`uses: ./`), with the `/code-review` pass at `medium`. It needs the repository secret `CLAUDE_CODE_OAUTH_TOKEN`.

## Development

TypeScript runs directly on Node 24 through type stripping. There is no build step and there are no runtime dependencies.

```sh
pnpm install         # also installs the lefthook git hooks
pnpm typecheck       # tsc --noEmit
pnpm lint            # oxlint
pnpm test            # vitest run
pnpm commit          # commitizen prompt for a conventional commit message
node src/cli.ts --help
```

`src/cli.ts` implements the action's steps (`install`, `context`, `prompt`, `check`, `publish`).

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org). A lefthook `commit-msg` hook checks them with commitlint, and a `pre-commit` hook runs the linter.

### Releasing

Releases are automatic. Every push to `main` runs the **Release** workflow ([`.github/workflows/release.yml`](.github/workflows/release.yml)), which:

1. runs typecheck, lint and tests in a job without write access;
2. in a separate job that installs without install scripts or a dependency cache, runs [semantic-release](https://semantic-release.gitbook.io), which reads the commits since the last `vX.Y.Z` tag, then tags the next version and publishes a GitHub release with generated notes. `fix` gives a patch, `feat` a minor, and `!` or a `BREAKING CHANGE:` footer a major. Other types release nothing;
3. force-moves the major tag (`v1`) to the highest release.

Nothing is committed back to `main`. To retry a failed release, run the workflow by hand from `main`. Releases are immutable, so a `vX.Y.Z` tag never moves once published; only `vX` does.

Consumers pin a commit SHA (see [Pinning a release](#pinning-a-release)) or follow `@v1`. A breaking change creates `v2` and leaves `v1` on the last `1.x` release.

Dependencies are pinned to exact versions in `package.json` and installed from `pnpm-lock.yaml`. pnpm resolves only versions published at least three days ago (`minimumReleaseAge` in `pnpm-workspace.yaml`), and Dependabot ([`.github/dependabot.yml`](.github/dependabot.yml)) proposes updates a week after a release.

## License

[MIT](LICENSE)
