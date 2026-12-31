import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAgyAdapter, buildAgyCommand, redactAgyOutput } from '../packages/adapters/src/agy.js';
import { getAdapter } from '../packages/adapters/src/index.js';
import { processEnvironment } from '../packages/adapters/src/process.js';
import { HiveStore } from '../packages/core/src/store.js';
import { buildApp } from '../apps/control-plane/src/app.js';
import { loadWorkerSettings } from '../apps/worker/src/config.js';
import { runOnce } from '../apps/worker/src/worker.js';
import { materializeProviderAuth, parseSealedModelAuthBundle } from '../apps/worker/src/aws-worker-auth.js';
import { buildWorkerCliCommand } from '../apps/worker/src/aws-worker-policy.js';
import type { Task } from '../packages/contracts/src/index.js';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

function fixture(body: string) {
  const dir = mkdtempSync(join(tmpdir(), 'hivemind-agy-'));
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  git(repo, 'init');
  writeFileSync(join(repo, 'value.txt'), 'before\n');
  git(repo, 'add', '.');
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fixture');
  writeFileSync(join(repo, 'value.txt'), 'original dirty content\n');
  const cli = join(dir, 'fake-agy.cjs');
  writeFileSync(cli, `#!${process.execPath}\n${body}`);
  chmodSync(cli, 0o755);
  const testCommand = [process.execPath, '-e', "console.log('test passed')"];
  const task: Task = {
    title: 'change with agy',
    instructions: 'change value',
    budgetMicros: 5000,
    provider: 'agy',
    runtime: 'local',
    repositoryId: 'local',
    baseCommit: git(repo, 'rev-parse', 'HEAD'),
    testProfile: 'default',
    testCommand: [...testCommand],
    id: 'task-agy',
    runId: 'run-agy',
    status: 'running',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    workerId: 'worker-agy-1',
    leaseExpiresAt: Date.now() + 30000,
    estimatedCostMicros: null,
    actualCostMicros: null,
    diff: null,
    summary: null,
  };
  return {
    dir,
    repo,
    task,
    options: { repositoryPath: repo, worktreeRoot: join(dir, 'worktrees'), agyCommand: cli, testCommand },
  };
}

const jsonSuccess = {
  status: 'success',
  response: 'Updated value.txt cleanly.',
  conversation_id: 'conv-agy-123',
  model: 'gemini-3-pro',
  usage: { input_tokens: 120, cached_input_tokens: 40, output_tokens: 35 },
  total_cost_usd: 12.34,
};

const successScript = `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (!args.some(a => a.startsWith('-p=')) || !args.includes('--sandbox') || !args.includes('--disable-slash-commands')) process.exit(7);
if (args[args.indexOf('--output-format') + 1] !== 'json') process.exit(8);
if (args[args.indexOf('--mode') + 1] !== 'accept-edits') process.exit(9);
if (args.some(a => a.includes('dangerously'))) process.exit(10);
if (process.env.GEMINI_API_KEY || process.env.AGY_ADC_AUTH || process.env.GOOGLE_API_KEY || process.env.GOOGLE_APPLICATION_CREDENTIALS || process.env.HIVEMIND_WORKER_TOKEN || process.env.CODEX_API_KEY || process.env.ANTHROPIC_API_KEY) process.exit(11);
fs.writeFileSync('value.txt', 'after-agy\\n');
fs.writeFileSync('fresh.txt', 'new agy file\\n');
console.log(${JSON.stringify(JSON.stringify(jsonSuccess))});
`;

test('Antigravity (agy) adapter executes official non-interactive CLI, collects real diff/tests, and keeps cost null', async () => {
  const f = fixture(successScript);
  try {
    const r = await createAgyAdapter(f.options).execute(f.task, new AbortController().signal);
    assert.equal(r.execution!.status, 'succeeded');
    assert.equal(r.execution!.agy!.status, 'passed');
    assert.equal(r.execution!.codex, undefined);
    assert.equal(r.execution!.claude, undefined);
    assert.equal(r.summary, 'Updated value.txt cleanly.');
    assert.equal(r.actualCostMicros, null);
    assert.equal(r.execution!.agy!.threadId, 'conv-agy-123');
    assert.equal(r.execution!.agy!.model, 'gemini-3-pro');
    assert.deepEqual(r.execution!.agy!.usage, { inputTokens: 120, cachedInputTokens: 40, outputTokens: 35 });
    assert.match(r.diff, /\+after-agy/);
    assert.match(r.diff, /fresh\.txt/);
    assert.equal(r.execution!.tests.exitCode, 0);
    assert.match(r.execution!.tests.stdout, /test passed/);
    assert.equal(readFileSync(join(f.repo, 'value.txt'), 'utf8'), 'original dirty content\n');
    assert.equal(git(f.repo, 'diff', '--cached'), '');
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('Antigravity (agy) adapter supports stream-json output, --model, and --conversation resume', async () => {
  const streamScript = `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[args.indexOf('--output-format') + 1] !== 'stream-json') process.exit(7);
if (args[args.indexOf('--model') + 1] !== 'agy-custom-model') process.exit(8);
if (args[args.indexOf('--conversation') + 1] !== 'conv-prev-42') process.exit(9);
fs.writeFileSync('value.txt', 'streamed-agy\\n');
console.log(JSON.stringify({ type: 'text_delta', delta: 'Streaming ', conversation_id: 'conv-prev-42' }));
console.log(JSON.stringify({ type: 'text_delta', delta: 'done.' }));
console.log(JSON.stringify({ type: 'result', status: 'completed', is_error: false, response: 'Streaming done.', conversation_id: 'conv-prev-42', usage: { input_tokens: 50, cached_input_tokens: 10, output_tokens: 20 } }));
`;
  const f = fixture(streamScript);
  try {
    const r = await createAgyAdapter({
      ...f.options,
      outputFormat: 'stream-json',
      model: 'agy-custom-model',
      conversationId: 'conv-prev-42',
    }).execute(f.task, new AbortController().signal);
    assert.equal(r.execution!.status, 'succeeded');
    assert.equal(r.execution!.agy!.status, 'passed');
    assert.equal(r.execution!.agy!.threadId, 'conv-prev-42');
    assert.equal(r.execution!.agy!.model, 'agy-custom-model');
    assert.deepEqual(r.execution!.agy!.usage, { inputTokens: 50, cachedInputTokens: 10, outputTokens: 20 });
    assert.equal(r.summary, 'Streaming done.');
    assert.match(r.diff, /\+streamed-agy/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('Antigravity (agy) fails closed on JSON error, permission denial, refusal, auth expiry, malformed and truncated output', async () => {
  const badOutputs = [
    { status: 'error', is_error: true, error: 'execution failed' },
    { status: 'auth_expired', error_code: 'unauthenticated', error: 'session expired: Bearer ya29.secret-oauth-token-123456' },
    { ...jsonSuccess, permission_denials: [{ tool_name: 'run_command' }] },
    { ...jsonSuccess, stop_reason: 'refusal' },
    { status: 'unknown', response: 'ambiguous' },
    { status: 'success' },
    'not-valid-json',
  ];
  for (const output of badOutputs) {
    const text = typeof output === 'string' ? output : JSON.stringify(output);
    const f = fixture(`console.log(${JSON.stringify(text)})`);
    try {
      const r = await createAgyAdapter(f.options).execute(f.task, new AbortController().signal);
      assert.equal(r.execution!.status, 'failed');
      assert.equal(r.execution!.agy!.status, 'error');
      assert.equal(r.execution!.tests.status, 'not_run');
      assert.equal(r.actualCostMicros, null);
      assert.ok(!r.summary.includes('ya29.secret-oauth-token-123456'));
      assert.ok(!r.execution!.agy!.stderr.includes('ya29.secret-oauth-token-123456'));
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  }

  // Non-zero exit with auth expiry stderr also fails cleanly and redacts credentials.
  const fAuth = fixture(`console.error('Error: not logged in / token expired AIzaSyTestKey123456789012345678901'); process.exit(1);`);
  try {
    const r = await createAgyAdapter(fAuth.options).execute(fAuth.task, new AbortController().signal);
    assert.equal(r.execution!.status, 'failed');
    assert.equal(r.execution!.agy!.status, 'failed');
    assert.match(r.summary, /authentication expired or missing/i);
    assert.ok(!r.summary.includes('AIzaSyTestKey123456789012345678901'));
    assert.ok(!r.execution!.agy!.stderr.includes('AIzaSyTestKey123456789012345678901'));
  } finally {
    rmSync(fAuth.dir, { recursive: true, force: true });
  }

  // Truncated output cannot succeed.
  const fTrunc = fixture(`console.log(' '.repeat(1100000) + ${JSON.stringify(JSON.stringify(jsonSuccess))})`);
  try {
    const r = await createAgyAdapter(fTrunc.options).execute(fTrunc.task, new AbortController().signal);
    assert.equal(r.execution!.status, 'failed');
    assert.equal(r.execution!.tests.status, 'not_run');
  } finally {
    rmSync(fTrunc.dir, { recursive: true, force: true });
  }
});

test('Antigravity (agy) timeout keeps partial diff and cancellation aborts cleanly', async () => {
  for (const aborted of [false, true]) {
    const f = fixture("require('node:fs').writeFileSync('value.txt', 'partial-agy\\n'); setInterval(() => {}, 1000)");
    const controller = new AbortController();
    try {
      const pending = createAgyAdapter({ ...f.options, timeoutMs: aborted ? 5000 : 2500 }).execute(f.task, controller.signal);
      if (aborted) {
        setTimeout(() => controller.abort(new Error('operator cancelled agy')), 180);
        await assert.rejects(pending, /operator cancelled agy/);
      } else {
        const r = await pending;
        assert.equal(r.execution!.agy!.status, 'timed_out');
        assert.equal(r.execution!.tests.status, 'not_run');
        assert.equal(r.execution!.status, 'failed');
        assert.match(r.diff, /partial-agy/);
      }
    } finally {
      controller.abort();
      rmSync(f.dir, { recursive: true, force: true });
    }
  }
});

test('Antigravity (agy) enforces out-of-scope auth boundaries: blocks GEMINI_API_KEY, AGY_ADC_AUTH, Secrets Manager OAuth extraction, and Fargate Spot dispatch', async () => {
  const forbidden = [
    'GEMINI_API_KEY',
    'AGY_ADC_AUTH',
    'GOOGLE_API_KEY',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'CODEX_API_KEY',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'ANTHROPIC_API_KEY',
    'HIVEMIND_WORKER_TOKEN',
  ] as const;
  const saved = forbidden.map((k) => process.env[k]);
  try {
    for (const key of forbidden) process.env[key] = 'secret-fixture-value-123456';
    const agyEnv = processEnvironment('/host-home', 'agy');
    assert.equal(agyEnv.HOME, '/host-home');
    for (const key of forbidden) {
      assert.equal(agyEnv[key], undefined, `agy processEnvironment must not forward ${key}`);
    }
    const testEnv = processEnvironment('/isolated-home');
    for (const key of forbidden) {
      assert.equal(testEnv[key], undefined, `test processEnvironment must not forward ${key}`);
    }
  } finally {
    forbidden.forEach((k, i) => {
      if (saved[i] === undefined) delete process.env[k];
      else process.env[k] = saved[i];
    });
  }

  // Command builder never enables --dangerously-skip-permissions and rejects invalid options.
  const cmd = buildAgyCommand({});
  assert.ok(!cmd.some((a) => a.includes('dangerously')));
  assert.ok(cmd.includes('--sandbox'));
  assert.throws(() => buildAgyCommand({ mode: 'unsafe' as never }), /Invalid agy mode/);
  assert.throws(() => buildAgyCommand({ outputFormat: 'text' as never }), /Invalid agy outputFormat/);
  assert.throws(() => buildAgyCommand({ conversationId: 'bad id; rm -rf' }), /Invalid agy conversationId/);
  assert.throws(() => getAdapter('agy'), /requires.*configuration/i);

  // Redaction strips Google OAuth/API keys and env-style token leaks.
  const scrubbed = redactAgyOutput(
    'token=ya29.abc1234567890 key=AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz123 refresh=1//0abcdef12345678901234 GEMINI_API_KEY=my-secret-key AGY_ADC_AUTH=adc-secret',
    ['custom-worker-token-99999'],
  );
  assert.ok(!scrubbed.includes('ya29.abc'));
  assert.ok(!scrubbed.includes('AIzaSy'));
  assert.ok(!scrubbed.includes('1//0abcdef'));
  assert.ok(!scrubbed.includes('my-secret-key'));
  assert.ok(!scrubbed.includes('adc-secret'));

  // Secrets Manager sealed auth bundle & ECS Fargate Spot support agy while still rejecting unknown keys.
  assert.deepEqual(
    parseSealedModelAuthBundle(JSON.stringify({ agy: { oauthTokenJson: '{"token":{"refresh_token":"1//test"}}' } })),
    { agy: { oauthTokenJson: '{"token":{"refresh_token":"1//test"}}' } },
  );
  assert.throws(() => parseSealedModelAuthBundle(JSON.stringify({ gemini: { oauthToken: 'forbidden' } })), /Unsupported provider/);
  const root = mkdtempSync(join(tmpdir(), 'hivemind-agy-auth-'));
  try {
    await assert.rejects(
      () => materializeProviderAuth('agy', JSON.stringify({ codex: { apiKey: 'k' } }), root),
      /missing agy credentials/i,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  const agyWorkerCmd = buildWorkerCliCommand({
    provider: 'agy',
    cliBin: '/usr/local/bin/agy',
    workspacePath: '/tmp/ws',
    lastMessageFile: '/tmp/last.txt',
    model: 'gemini-3-pro',
  });
  assert.deepEqual(agyWorkerCmd.cmd, [
    '/usr/local/bin/agy',
    '--output-format',
    'json',
    '--mode',
    'accept-edits',
    '--sandbox',
    '--disable-slash-commands',
    '--model',
    'gemini-3-pro',
    '-p',
  ]);
  const agyWithPrompt = buildAgyCommand({ prompt: '-leading-dash\nhello' });
  assert.equal(agyWithPrompt.at(-1), '-p=-leading-dash\nhello');
  assert.equal(agyWithPrompt[1], '--output-format');
});

test('loadWorkerSettings supports HIVEMIND_PROVIDER=agy for local and self-hosted delivery modes', () => {
  assert.throws(() => loadWorkerSettings({ HIVEMIND_PROVIDER: 'agy' }), /REPO_PATH/);
  const local = loadWorkerSettings({
    HIVEMIND_PROVIDER: 'agy',
    HIVEMIND_REPO_PATH: '.',
    HIVEMIND_AGY_BIN: '/usr/local/bin/agy',
    HIVEMIND_AGY_MODEL: 'gemini-3-pro',
    HIVEMIND_AGY_MODE: 'auto',
    HIVEMIND_AGY_OUTPUT_FORMAT: 'stream-json',
    HIVEMIND_AGY_SANDBOX: 'true',
    HIVEMIND_AGY_TIMEOUT_MS: '180000',
    HIVEMIND_TEST_COMMAND: '["node","--test"]',
  });
  assert.equal(local.provider, 'agy');
  assert.equal(local.workerMode, 'local');
  assert.equal(local.workerId, 'worker-agy-1');
  assert.equal(local.repositoryId, 'local');
  assert.equal(local.agy!.agyCommand, '/usr/local/bin/agy');
  assert.equal(local.agy!.model, 'gemini-3-pro');
  assert.equal(local.agy!.mode, 'auto');
  assert.equal(local.agy!.outputFormat, 'stream-json');
  assert.equal(local.agy!.sandbox, true);
  assert.equal(local.agy!.timeoutMs, 180000);

  const delivery = loadWorkerSettings({
    HIVEMIND_PROVIDER: 'agy',
    HIVEMIND_WORKER_MODE: 'delivery',
    HIVEMIND_AGY_BIN: '/opt/agy',
    HIVEMIND_DELIVERY_LEASE_MS: '45000',
    HIVEMIND_DELIVERY_HEARTBEAT_MS: '10000',
  });
  assert.equal(delivery.workerMode, 'delivery');
  assert.equal(delivery.repositoryId, undefined);
  assert.equal(delivery.delivery!.cliCommand, '/opt/agy');
  assert.equal(delivery.delivery!.leaseMs, 45000);
  assert.equal(delivery.delivery!.heartbeatMs, 10000);

  assert.throws(() => loadWorkerSettings({ HIVEMIND_PROVIDER: 'mock', HIVEMIND_WORKER_MODE: 'delivery' }), /delivery requires/);
  assert.throws(() => loadWorkerSettings({ HIVEMIND_PROVIDER: 'agy', HIVEMIND_REPO_PATH: '.', HIVEMIND_AGY_MODE: 'yolo' }), /HIVEMIND_AGY_MODE/);
});

test('local HiveStore and HTTP worker enforce agy approval, claim contention, lease expiry, cancel, persistence, and end-to-end execution', async () => {
  const f = fixture(successScript);
  const dbPath = join(f.dir, 'state.sqlite');
  const repository = {
    id: 'local',
    name: 'repo',
    baseCommit: f.task.baseCommit!,
    testProfile: 'default',
    testCommand: [...f.options.testCommand],
  };

  // 1. Core store: approval, claim contention, lease expiry, cancel, cross-provider rejection, SQLite persistence.
  let clock = 10_000;
  const store = new HiveStore(dbPath, () => clock, repository);
  try {
    store.register('agy-1', 'agy', 'local', 'local');
    store.register('agy-2', 'agy', 'local', 'local');
    store.register('codex-1', 'codex', 'local', 'local');

    const t1 = store.create({
      title: 'Agy local task',
      instructions: 'Update file',
      budgetMicros: 0,
      provider: 'agy',
      runtime: 'local',
      repositoryId: 'local',
      baseCommit: repository.baseCommit,
      testProfile: 'default',
    });
    assert.equal(t1.estimatedCostMicros, null);
    assert.equal(store.claim('agy-1'), null);
    store.decision(t1.id, 'approve', 'approved for agy');
    assert.equal(store.claim('codex-1'), null);
    const lease1 = store.claim('agy-1')!;
    assert.equal(lease1.task.id, t1.id);
    assert.equal(store.claim('agy-2'), null);

    // Cross-provider execution metadata is rejected.
    assert.throws(
      () =>
        store.result(t1.id, 'agy-1', lease1.leaseToken, {
          summary: 'wrong provider',
          diff: '',
          actualCostMicros: null,
          execution: {
            repositoryId: 'local',
            baseCommit: repository.baseCommit,
            headCommit: repository.baseCommit,
            worktreePath: '/tmp/w',
            diffTruncated: false,
            status: 'succeeded',
            tests: { command: repository.testCommand, status: 'passed', exitCode: 0, durationMs: 10, stdout: '', stderr: '', truncated: false },
            codex: { status: 'passed', exitCode: 0, threadId: null, model: null, usage: null, stderr: '' },
          },
        }),
      /provider metadata/i,
    );

    // Lease expiry rejects stale result.
    clock += 31_000;
    assert.throws(
      () => store.heartbeat(t1.id, 'agy-1', lease1.leaseToken),
      /lease|running/i,
    );
    assert.equal(store.state().tasks.find((t) => t.id === t1.id)!.status, 'failed');

    // Cancellation rejects late result.
    const t2 = store.create({
      title: 'Cancelled agy task',
      instructions: 'Stop me',
      budgetMicros: 0,
      provider: 'agy',
      runtime: 'local',
      repositoryId: 'local',
      baseCommit: repository.baseCommit,
      testProfile: 'default',
    });
    store.decision(t2.id, 'approve', 'go');
    const lease2 = store.claim('agy-2')!;
    store.cancel(t2.id, 'operator cancelled');
    assert.throws(() => store.heartbeat(t2.id, 'agy-2', lease2.leaseToken), /lease|running/i);
  } finally {
    store.close();
  }

  // Persistence check after reopening SQLite.
  const reopened = new HiveStore(dbPath, () => clock, repository);
  assert.equal(reopened.state().tasks.length, 2);
  reopened.close();

  // 2. Full HTTP control plane + runOnce with fake agy CLI (using app.inject fetch adapter, no TCP socket needed).
  const opToken = 'operator-agy-token-1234567890';
  const wkToken = 'worker-agy-token-0987654321';
  const app = buildApp({ operatorToken: opToken, workerToken: wkToken, repository });
  try {
    const injectFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const res = await app.inject({
        method: (init?.method ?? 'GET') as 'GET' | 'POST',
        url: url.pathname + url.search,
        headers: (init?.headers ?? {}) as Record<string, string>,
        payload: init?.body ? String(init.body) : undefined,
      });
      return new Response(res.body, { status: res.statusCode, headers: { 'content-type': 'application/json' } });
    };

    const created = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: { authorization: `Bearer ${opToken}` },
      payload: {
        title: 'HTTP agy task',
        instructions: 'Edit value.txt',
        budgetMicros: 0,
        provider: 'agy',
        runtime: 'local',
        repositoryId: 'local',
        baseCommit: repository.baseCommit,
        testProfile: 'default',
      },
    });
    assert.equal(created.statusCode, 201);
    const taskId = created.json().id as string;

    const approved = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/decision`,
      headers: { authorization: `Bearer ${opToken}` },
      payload: { decision: 'approve', reason: 'run agy' },
    });
    assert.equal(approved.statusCode, 200);

    const processed = await runOnce({
      apiUrl: 'http://127.0.0.1:4310',
      workerId: 'worker-agy-http-1',
      workerToken: wkToken,
      provider: 'agy',
      repositoryId: 'local',
      adapter: createAgyAdapter(f.options),
      fetchImpl: injectFetch,
    });
    assert.equal(processed, true);

    const detail = (await app.inject({
      method: 'GET',
      url: `/api/tasks/${taskId}`,
      headers: { authorization: `Bearer ${opToken}` },
    })).json();
    assert.equal(detail.task.status, 'awaiting_review');
    assert.equal(detail.task.actualCostMicros, null);
    assert.equal(detail.task.execution.status, 'succeeded');
    assert.equal(detail.task.execution.agy.threadId, 'conv-agy-123');
    assert.match(detail.task.diff, /\+after-agy/);
    assert.equal(existsSync(detail.task.execution.worktreePath), true);
  } finally {
    await app.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});
