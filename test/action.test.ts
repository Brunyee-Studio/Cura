import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { gitTestEnv } from './git-env.ts';
import { runBlocks } from './yaml-lines.ts';

const root = join(import.meta.dirname, '..');
const action = readFileSync(join(root, 'action.yml'), 'utf8');
const lines = action.split('\n');
const cliSource = readFileSync(join(root, 'src', 'cli.ts'), 'utf8');

// CURA_* vars the CLI reads but the action deliberately leaves unset: the CLI's default applies.
// CURA_MIN_SEVERITY: no action input; the consumer config's `min_severity` (else P2) is the default.
const OPTIONAL_ENV = new Set(['CURA_MIN_SEVERITY']);

/** Keys of a top-level YAML map (`inputs:` / `outputs:`), read from its two-space-indented children. */
function topLevelKeys(section: string): string[] {
  const start = lines.indexOf(`${section}:`);
  expect(start, `${section}: block`).toBeGreaterThanOrEqual(0);
  const keys: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    const key = /^ {2}([a-z_]+):/.exec(line)?.[1];
    if (key) keys.push(key);
  }
  return keys;
}

/** Each composite step's text, keyed by its `id:` (or its name when it has none), in file order. */
function steps(): { key: string; text: string }[] {
  const starts = lines.flatMap((line, i) => (/^ {4}- name: /.test(line) ? [i] : []));
  return starts.map((start, n) => {
    const text = lines.slice(start, starts[n + 1] ?? lines.length).join('\n');
    const key = /^ {6}id: (\S+)$/m.exec(text)?.[1] ?? /- name: (.+)/.exec(text)![1]!;
    return { key, text };
  });
}

function step(key: string): string {
  const found = steps().find((s) => s.key === key);
  expect(found, `step ${key}`).toBeDefined();
  return found!.text;
}

describe('action.yml', () => {
  test('every declared input is used', () => {
    const inputs = topLevelKeys('inputs');
    expect(inputs).toContain('claude_code_oauth_token');
    expect(inputs).toContain('bot_login');
    expect(inputs).not.toContain('timeout_minutes');
    for (const name of inputs) expect(action, `inputs.${name}`).toMatch(new RegExp(`inputs\\.${name}\\b`));
  });

  test('every CURA_* env var the CLI reads is set by some step', () => {
    const read = new Set([...cliSource.matchAll(/\b(CURA_[A-Z_]+)\b/g)].map((m) => m[1]!));
    expect(read.size).toBeGreaterThan(5);
    for (const name of read) {
      if (OPTIONAL_ENV.has(name)) continue;
      expect(action, name).toMatch(new RegExp(`^\\s+${name}:`, 'm'));
    }
  });

  test('outputs come from the publish step', () => {
    const outputs = topLevelKeys('outputs');
    expect(outputs).toEqual(['score', 'findings', 'summary_url']);
    for (const name of outputs) expect(action).toContain(`\${{ steps.publish.outputs.${name} }}`);
  });

  test('run scripts take no ${{ }} expressions; untrusted data goes through env', () => {
    const blocks = runBlocks(lines);
    expect(blocks.length).toBeGreaterThanOrEqual(5);
    for (const body of blocks) {
      for (const line of body) expect(line).not.toContain('${{');
    }
    expect(action).not.toMatch(/^\s*(?:- )?run: [^|\n]*\$\{\{/m);
  });

  test('publish fails closed on the agent outcome and reads its structured output from the execution file', () => {
    const publish = step('publish');
    expect(publish).toContain('AGENT_OUTCOME: ${{ steps.claude.outcome }}');
    expect(publish).toContain('CURA_EXECUTION_FILE: ${{ steps.claude.outputs.execution_file }}');
    // REVIEW is only a fallback: a large structured_output in env would exceed Linux's 128 KiB per-string limit.
    expect(publish).toContain("REVIEW: ${{ steps.claude.outputs.execution_file == '' && steps.claude.outputs.structured_output || '' }}");
  });

  // Under `claude -p` subagents run in the background by default, and the lead
  // returned its review while its reviewers were still running. claude-code-action's
  // step env shadows only the vars it lists, so the setting goes through $GITHUB_ENV.
  test('runs subagents in the foreground so the lead cannot return before them', () => {
    const keys = steps().map((s) => s.key);
    const setter = steps().findIndex((s) => s.text.includes('CLAUDE_CODE_DISABLE_BACKGROUND_TASKS'));
    expect(setter, 'step setting CLAUDE_CODE_DISABLE_BACKGROUND_TASKS').toBeGreaterThanOrEqual(0);
    expect(setter).toBeLessThan(keys.indexOf('claude'));
    expect(steps()[setter]!.text).toContain('echo "CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1" >> "$GITHUB_ENV"');
  });

  describe('/code-review pass', () => {
    test('runs after background tasks are off and is saved before the review step', () => {
      const keys = steps().map((s) => s.key);
      const setter = steps().findIndex((s) => s.text.includes('CLAUDE_CODE_DISABLE_BACKGROUND_TASKS'));
      const save = keys.indexOf('code_review_findings');
      expect(setter).toBeLessThan(keys.indexOf('code_review'));
      expect(save).toBe(keys.indexOf('code_review') + 1);
      expect(save).toBeLessThan(keys.indexOf('claude'));
    });

    test('runs only when enabled, and its failure does not stop the review', () => {
      const condition = "if: steps.context.outputs.skip_agent == 'false' && inputs.code_review != 'off'";
      expect(step('code_review')).toContain(condition);
      expect(step('code_review')).toMatch(/^ {6}continue-on-error: true$/m);
      expect(step('code_review_findings')).toContain(condition);
      expect(action).toMatch(/^ {2}code_review:\n(?: {4}.*\n)* {4}default: 'off'$/m);
    });

    test('takes its prompt and tool rules from the prompt step, and saves the result from its execution file', () => {
      expect(step('prompt')).toContain('CURA_CODE_REVIEW: ${{ inputs.code_review }}');
      expect(step('code_review')).toContain('prompt: ${{ steps.prompt.outputs.code_review_prompt }}');
      expect(step('code_review')).toContain('claude_args: ${{ steps.prompt.outputs.code_review_args }}');
      expect(step('code_review')).toContain('allowed_bots: ${{ inputs.allowed_bots }}');
      const save = step('code_review_findings');
      expect(save).toContain('CURA_CODE_REVIEW_EXECUTION_FILE: ${{ steps.code_review.outputs.execution_file }}');
      expect(save).toContain('node "$GITHUB_ACTION_PATH/src/cli.ts" code-review');
    });

    // The lead was told to read a findings file and sometimes skipped it; its prompt carries them instead.
    test('hands the lead the prompt with the findings, else the plain prompt', () => {
      expect(step('claude')).toContain('prompt: ${{ steps.code_review_findings.outputs.prompt || steps.prompt.outputs.prompt }}');
    });
  });

  test('passes allowed_bots through to claude-code-action', () => {
    expect(step('claude')).toContain('allowed_bots: ${{ inputs.allowed_bots }}');
  });

  describe('Claude Code binary', () => {
    /** Runs the claude_code step's script with CLAUDE_CODE_PATH set; returns its exit code, output and GITHUB_OUTPUT. */
    function resolve(claudeCodePath: string, home: string) {
      const script = runBlocks(step('claude_code').split('\n'))[0]!.map((l) => l.trim()).join('\n');
      const outputFile = join(home, 'github-output');
      const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], {
        env: { PATH: process.env.PATH, CLAUDE_CODE_PATH: claudeCodePath, GITHUB_OUTPUT: outputFile },
        encoding: 'utf8',
      });
      const githubOutput = existsSync(outputFile) ? readFileSync(outputFile, 'utf8') : '';
      return { code: result.status, out: result.stdout + result.stderr, githubOutput };
    }

    function fakeClaude(dir: string, name = 'claude', script = 'echo "2.1.284 (Claude Code)"'): string {
      const bin = join(dir, name);
      writeFileSync(bin, `#!/bin/sh\n${script}\n`);
      chmodSync(bin, 0o755);
      return bin;
    }

    function withTempDir(fn: (dir: string) => void) {
      const dir = mkdtempSync(join(tmpdir(), 'cura-claude-'));
      try {
        fn(dir);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    test('is resolved before the first Claude step and passed to both', () => {
      const keys = steps().map((s) => s.key);
      expect(keys.indexOf('claude_code')).toBeLessThan(keys.indexOf('code_review'));
      expect(step('claude_code')).toContain("if: steps.context.outputs.skip_agent == 'false'");
      expect(step('claude_code')).toContain('CLAUDE_CODE_PATH: ${{ inputs.claude_code_path }}');
      expect(step('code_review')).toContain('path_to_claude_code_executable: ${{ steps.claude_code.outputs.path }}');
      expect(step('claude')).toContain(
        'path_to_claude_code_executable: ${{ steps.claude_code.outputs.path || steps.claude_code_reuse.outputs.path }}',
      );
      expect(action).toMatch(/^ {2}claude_code_path:\n(?: {4}.*\n)* {4}default: ''$/m);
    });

    // A successful /code-review step proves claude-code-action installed its pinned version in this job, so a binary
    // left in HOME by an earlier job on a self-hosted runner is never picked up.
    test('reuses the install from the /code-review step only after that step succeeded', () => {
      const keys = steps().map((s) => s.key);
      const reuse = step('claude_code_reuse');
      expect(keys.indexOf('claude_code_reuse')).toBeGreaterThan(keys.indexOf('code_review'));
      expect(keys.indexOf('claude_code_reuse')).toBeLessThan(keys.indexOf('claude'));
      expect(reuse).toContain("if: steps.code_review.outcome == 'success' && steps.claude_code.outputs.path == ''");
      expect(reuse).toContain('claude="$HOME/.local/bin/claude"');
      expect(reuse).toContain('echo "path=$claude" >> "$GITHUB_OUTPUT"');
    });

    test('with no path, outputs nothing so claude-code-action installs Claude Code', () => {
      withTempDir((dir) => {
        const r = resolve('', dir);
        expect(r.code).toBe(0);
        expect(r.githubOutput).toBe('');
      });
    });

    test('with a working binary, outputs its path and logs its version', () => {
      withTempDir((dir) => {
        const bin = fakeClaude(dir);
        const r = resolve(bin, dir);
        expect(r.code).toBe(0);
        expect(r.githubOutput).toBe(`path=${bin}\n`);
        expect(r.out).toContain('2.1.284 (Claude Code)');
      });
    });

    test.each([
      ['a relative path', () => 'bin/claude', 'must be an absolute path'],
      ['a missing file', (dir: string) => join(dir, 'claude'), 'no executable file'],
      ['a file that is not executable', (dir: string) => {
        const bin = join(dir, 'claude');
        writeFileSync(bin, '#!/bin/sh\n');
        return bin;
      }, 'no executable file'],
      ['a file not named claude', (dir: string) => fakeClaude(dir, 'claude-2.1.284'), 'named `claude`'],
      ['a binary whose --version fails', (dir: string) => fakeClaude(dir, 'claude', 'exit 3'), '--version` failed'],
      ['a path with a newline', (dir: string) => `${fakeClaude(dir)}\nx`, 'control characters'],
    ])('fails on %s', (_, makePath, message) => {
      withTempDir((dir) => {
        const r = resolve(makePath(dir), dir);
        expect(r.code).not.toBe(0);
        expect(r.out).toContain('::error::');
        expect(r.out).toContain(message);
        expect(r.githubOutput).toBe('');
      });
    });
  });

  // A stalled session logs nothing, so a watchdog stops it on silence instead of the job timeout (src/watchdog.ts).
  test('watches both Claude steps in the background and stops the watchdog before publish', () => {
    const keys = steps().map((s) => s.key);
    const start = step('watchdog');
    expect(keys.indexOf('watchdog')).toBeLessThan(keys.indexOf('code_review'));
    expect(start).toContain("if: steps.context.outputs.skip_agent == 'false'");
    expect(start).toContain('CURA_IDLE_MINUTES: ${{ inputs.idle_timeout_minutes }}');
    expect(start).toContain('if [[ ! "$CURA_IDLE_MINUTES" =~ ^[1-9][0-9]*$ ]]; then');
    // Backgrounded with its output in a file, so the step does not wait on it.
    expect(start).toContain('node "$GITHUB_ACTION_PATH/src/cli.ts" watch < /dev/null > "$CURA_CTX/watchdog.log" 2>&1 &');
    expect(start).toContain('echo "$!" > "$CURA_CTX/watchdog.pid"');
    const stop = steps().findIndex((s) => s.key === 'Stop Claude Code watchdog');
    expect(stop).toBeGreaterThan(keys.indexOf('claude'));
    expect(stop).toBeLessThan(keys.indexOf('publish'));
    expect(steps()[stop]!.text).toContain("if: always() && steps.watchdog.outcome == 'success'");
    expect(steps()[stop]!.text).toContain('kill "$pid" 2>/dev/null || true');
    expect(steps()[stop]!.text).toContain('kill -0 "$pid" 2>/dev/null || break');
    // Its log goes to the job log, so a run shows which transcripts the watchdog found.
    expect(steps()[stop]!.text).toContain('cat "$CURA_CTX/watchdog.log" "$CURA_CTX/watchdog.json" 2>/dev/null || true');
    expect(action).toMatch(/^ {2}idle_timeout_minutes:\n(?: {4}.*\n)* {4}default: '10'$/m);
  });

  test("removes claude-code-action's git credentials right after the Claude step, always", () => {
    const keys = steps().map((s) => s.key);
    const cleanup = steps()[keys.indexOf('claude') + 1]!;
    expect(cleanup.key).toBe('Remove Claude Code git credentials');
    expect(cleanup.text).toMatch(/^ {6}if: always\(\)$/m);
    expect(cleanup.text).toContain('git remote set-url origin "$GITHUB_SERVER_URL/$GITHUB_REPOSITORY.git"');
    expect(cleanup.text).toContain('--unset-all credential.helper');
    expect(cleanup.text).toContain('extraheader');
  });

  test('the credential cleanup removes plain and URL-scoped extraheaders, helpers and the token URL', () => {
    const cleanup = steps().find((s) => s.key === 'Remove Claude Code git credentials')!.text.split('\n');
    const script = runBlocks(cleanup)[0]!.map((l) => l.trim()).join('\n');
    const repo = mkdtempSync(join(tmpdir(), 'cura-action-'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: gitTestEnv() });
    try {
      git('init', '-q');
      git('remote', 'add', 'origin', 'https://x-access-token:SECRET@github.com/o/r.git');
      git('config', '--local', 'http.extraheader', 'AUTHORIZATION: basic SECRET');
      git('config', '--local', 'http.https://github.com/.extraheader', 'AUTHORIZATION: basic SECRET');
      git('config', '--local', 'credential.helper', 'store');
      git('config', '--local', 'http.sslVerify', 'true');
      execFileSync('bash', ['-c', script], {
        cwd: repo,
        env: gitTestEnv({ GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'o/r' }),
      });
      const config = git('config', '--local', '--list');
      expect(config).not.toContain('SECRET');
      expect(config).not.toMatch(/extraheader|credential\.helper/);
      expect(config).toContain('http.sslverify=true');
      expect(git('remote', 'get-url', 'origin').trim()).toBe('https://github.com/o/r.git');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  describe('rescore mode', () => {
    test('re-scores with the CLI and no model, token or checkout', () => {
      expect(action).toMatch(/^ {2}mode:\n(?: {4}.*\n)* {4}default: review$/m);
      const rescore = step('rescore');
      expect(rescore).toMatch(/^ {6}if: inputs\.mode == 'rescore'$/m);
      expect(rescore).toContain('node "$GITHUB_ACTION_PATH/src/cli.ts" rescore');
      expect(rescore).toContain('CURA_PR: ${{ inputs.pr || github.event.pull_request.number }}');
      expect(rescore).toContain('CURA_BOT_LOGIN: ${{ inputs.bot_login }}');
      expect(rescore).not.toContain('claude_code_oauth_token');
    });

    test('skips the review steps', () => {
      for (const key of ['pr', 'Install OpenCodeReview', 'context']) expect(step(key), key).toMatch(/^ {6}if: inputs\.mode != 'rescore'$/m);
      // A skipped context step has no outputs, so these must not run on `!= 'true'`.
      for (const key of ['prompt', 'claude']) expect(step(key), key).toMatch(/^ {6}if: steps\.context\.outputs\.skip_agent == 'false'$/m);
      expect(step('publish')).toContain("steps.context.outcome == 'success'");
    });

    test('a mode other than review or rescore fails the run', () => {
      const pr = step('pr');
      expect(pr).toContain('MODE: ${{ inputs.mode }}');
      expect(pr).toContain('if [[ "$MODE" != review ]]; then');
    });
  });

  test('pins third-party actions by commit SHA', () => {
    const uses = [...action.matchAll(/uses: (\S+)/g)].map((m) => m[1]!);
    expect(uses).toHaveLength(3);
    for (const ref of uses) expect(ref).toMatch(/@[0-9a-f]{40}$/);
    expect(uses).toContain('anthropics/claude-code-action@8ce9314fa9a404564fa7e954cd84f25bcba2b829');
  });
});
