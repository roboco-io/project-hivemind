import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildApp } from '../apps/control-plane/src/app.js';
import { DeliveryOrchestrator } from '../apps/control-plane/src/delivery-orchestrator.js';
import {
  acquireAgyAuthLock,
  AgyAuthenticationExpiredError,
  assertIsolatedAgyPaths,
  collectAgyCredentialSecrets,
  hardenAgyAuthStore,
} from '../apps/worker/src/agy-auth-guard.js';
import { runAwsVerifierOnce } from '../apps/worker/src/aws-verifier-runtime.js';
import { assertPatchHasNoSecrets } from '../apps/worker/src/aws-worker-runtime.js';
import { loadWorkerSettings } from '../apps/worker/src/config.js';
import { runDeliveryLoop, runDeliveryOnce } from '../apps/worker/src/delivery-worker.js';
import { assertNoForbiddenAgyBillingEnv, invokeAgyCli } from '../packages/adapters/src/agy.js';
import type { LaunchEcsWorkloadInput } from '../packages/adapters/src/aws-ecs-driver.js';
import {
  AwsPersistentAgyWorkerDriver,
  sweepExpiredAgyWorkerTasks,
} from '../packages/adapters/src/aws-persistent-agy-driver.js';
import type { S3ObjectPort } from '../packages/adapters/src/aws-s3-artifacts.js';
import { captureAcceptanceTestSpec, createPinnedGitBundle } from '../packages/adapters/src/git-bundle.js';
import { createGitHubDraftPrPort } from '../packages/adapters/src/github-draft-pr.js';
import { createGitPushCommitMaterializer } from '../packages/adapters/src/github-git-push.js';
import { parseAgySsmLoginArgs, runAgySsmOobLogin } from '../scripts/lib/aws-agy-ssm-login.js';

const OP_TOKEN = 'operator-persistent-agy-token-123456';
const WK_TOKEN = 'worker-persistent-agy-token-654321';

function gitExec(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      GIT_AUTHOR_NAME: 'HIVEMIND AGY Persistent',
      GIT_AUTHOR_EMAIL: 'agy-persistent@hivemind.local',
      GIT_COMMITTER_NAME: 'HIVEMIND AGY Persistent',
      GIT_COMMITTER_EMAIL: 'agy-persistent@hivemind.local',
    },
  }).trim();
}

function makeMemoryS3(): { s3: S3ObjectPort; objects: Map<string, Uint8Array> } {
  const objects = new Map<string, Uint8Array>();
  const s3: S3ObjectPort = {
    async putObject(key, body) {
      const copy = new Uint8Array(body);
      objects.set(key, copy);
      return { sha256: createHash('sha256').update(copy).digest('hex') };
    },
    async getObject(key, expectedSha256) {
      const found = objects.get(key);
      if (!found) throw new Error(`Missing S3 key ${key}`);
      if (expectedSha256) {
        const actual = createHash('sha256').update(found).digest('hex');
        if (actual !== expectedSha256.toLowerCase()) throw new Error(`S3 SHA-256 mismatch for ${key}`);
      }
      return new Uint8Array(found);
    },
  };
  return { s3, objects };
}

function makeInjectFetch(app: ReturnType<typeof buildApp>): typeof fetch {
  return async (input, init) => {
    const url = new URL(String(input));
    const rawHeaders = init?.headers ?? {};
    const headers: Record<string, string> = {};
    if (rawHeaders instanceof Headers) {
      rawHeaders.forEach((v, k) => {
        headers[k] = v;
      });
    } else if (Array.isArray(rawHeaders)) {
      for (const [k, v] of rawHeaders) headers[k] = v;
    } else {
      for (const [k, v] of Object.entries(rawHeaders)) if (v !== undefined) headers[k] = String(v);
    }
    const res = await app.inject({
      method: (init?.method ?? 'GET') as 'GET' | 'POST',
      url: url.pathname + url.search,
      headers,
      payload: init?.body ? String(init.body) : undefined,
    });
    const contentType = String(res.headers['content-type'] ?? 'application/json');
    return new Response(new Uint8Array(res.rawPayload), {
      status: res.statusCode,
      headers: { 'content-type': contentType },
    });
  };
}

test('persistent agy auth guard isolates paths, hardens ~/.gemini (0700), harvests live OAuth tokens for patch blocking, and rejects forbidden billing env vars', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hivemind-agy-guard-'));
  try {
    const authHome = join(root, 'agy-home');
    const workRoot = join(root, 'work-root');
    mkdirSync(authHome, { recursive: true });
    mkdirSync(workRoot, { recursive: true });

    // Path isolation refuses equal or nested authHome / workRoot.
    await assertIsolatedAgyPaths(authHome, workRoot);
    await assert.rejects(() => assertIsolatedAgyPaths(authHome, authHome), /must not overlap/);
    await assert.rejects(() => assertIsolatedAgyPaths(authHome, join(authHome, 'sub')), /must not overlap/);
    await assert.rejects(() => assertIsolatedAgyPaths(join(workRoot, 'auth'), workRoot), /must not overlap/);

    // Missing or empty ~/.gemini fails fast with AgyAuthenticationExpiredError when requireAuthStore is true.
    await assert.rejects(
      () => hardenAgyAuthStore(authHome, { requireAuthStore: true }),
      (err: unknown) => err instanceof AgyAuthenticationExpiredError && /Authentication expired/i.test(err.message),
    );
    const geminiDir = join(authHome, '.gemini');
    mkdirSync(geminiDir, { mode: 0o755 });
    await assert.rejects(
      () => hardenAgyAuthStore(authHome, { requireAuthStore: true }),
      (err: unknown) => err instanceof AgyAuthenticationExpiredError,
    );

    // Populating ~/.gemini hardens mode to 0700 and harvests secrets without following symlinks.
    const storedAccess = 'ya29.stored-efs-access-token-987654321';
    const storedRefresh = '1//0eStoredEfsRefreshToken1234567890';
    const customToken = 'custom-oauth-session-secret-value-xyz';
    writeFileSync(
      join(geminiDir, 'oauth_creds.json'),
      JSON.stringify({ access_token: storedAccess, refresh_token: storedRefresh, session_secret: customToken }),
      { mode: 0o600 },
    );
    const outsideSecret = join(root, 'outside.json');
    writeFileSync(outsideSecret, JSON.stringify({ secret: 'should-not-follow-symlink-secret-999' }));
    symlinkSync(outsideSecret, join(geminiDir, 'link.json'));

    const hardened = await hardenAgyAuthStore(authHome, { requireAuthStore: true });
    assert.equal(hardened.fileCount, 2);
    if (process.platform !== 'win32') {
      assert.equal(statSync(geminiDir).mode & 0o777, 0o700);
    }

    const harvested = await collectAgyCredentialSecrets(authHome);
    assert.ok(harvested.includes(storedAccess));
    assert.ok(harvested.includes(storedRefresh));
    assert.ok(harvested.includes(customToken));
    assert.ok(!harvested.includes('should-not-follow-symlink-secret-999'));

    // assertPatchHasNoSecrets blocks both harvested secrets AND regex credential/private-key patterns.
    assert.throws(() => assertPatchHasNoSecrets(`diff\n+${customToken}\n`, harvested), /secret value/i);
    assert.throws(() => assertPatchHasNoSecrets('diff\n+ya29.leaked_fresh_token_123456\n', []), /credential/i);
    assert.throws(() => assertPatchHasNoSecrets('diff\n+1//0eLeakedRefreshToken12345678\n', []), /credential/i);
    assert.throws(() => assertPatchHasNoSecrets('diff\n+AIzaSyAbCdEfGhIjKlMnOpQrStUv12345\n', []), /credential/i);
    assert.throws(() => assertPatchHasNoSecrets('diff\n+-----BEGIN PRIVATE KEY-----\n', []), /credential/i);
    assert.doesNotThrow(() => assertPatchHasNoSecrets('diff --git a/a.ts b/a.ts\n+export const ok = 1;\n', harvested));

    // Forbidden API-key / GCP billing env vars are rejected in strict persistent mode.
    for (const key of [
      'GEMINI_API_KEY',
      'AGY_ADC_AUTH',
      'GOOGLE_API_KEY',
      'GOOGLE_APPLICATION_CREDENTIALS',
      'GOOGLE_GENAI_USE_VERTEXAI',
    ]) {
      assert.throws(() => assertNoForbiddenAgyBillingEnv({ [key]: 'value' }), new RegExp(key));
      assert.throws(
        () =>
          loadWorkerSettings({
            HIVEMIND_PROVIDER: 'agy',
            HIVEMIND_WORKER_MODE: 'delivery',
            HIVEMIND_AGY_STRICT_AUTH_ENV: 'true',
            [key]: 'value',
          }),
        new RegExp(key),
      );
    }
    assert.throws(
      () =>
        loadWorkerSettings({
          HIVEMIND_PROVIDER: 'agy',
          HIVEMIND_WORKER_MODE: 'delivery',
          HIVEMIND_AGY_REQUIRE_SANDBOX: 'true',
          HIVEMIND_AGY_SANDBOX: 'false',
        }),
      /HIVEMIND_AGY_SANDBOX cannot be false/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('exclusive file lock serializes concurrent agy executions and recovers stale expired locks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hivemind-agy-lock-'));
  try {
    const lockPath = join(root, '.hivemind-agy.lock');
    const timeline: string[] = [];

    const lock1 = await acquireAgyAuthLock(lockPath, {
      workerId: 'worker-1',
      ttlMs: 30_000,
      waitTimeoutMs: 5_000,
      pollIntervalMs: 25,
    });
    timeline.push('w1-acquired');

    let w2Acquired = false;
    const w2Promise = acquireAgyAuthLock(lockPath, {
      workerId: 'worker-2',
      ttlMs: 30_000,
      waitTimeoutMs: 5_000,
      pollIntervalMs: 25,
    }).then(async (lock2) => {
      w2Acquired = true;
      timeline.push('w2-acquired');
      await lock2.release();
      timeline.push('w2-released');
    });

    await new Promise((r) => setTimeout(r, 90));
    assert.equal(w2Acquired, false, 'second worker must block while first holds OAuth store lock');

    timeline.push('w1-releasing');
    await lock1.release();
    await w2Promise;

    assert.deepEqual(timeline, ['w1-acquired', 'w1-releasing', 'w2-acquired', 'w2-released']);
    assert.equal(existsSync(lockPath), false);

    // Stale lock (expired timestamp from a crashed task) is reclaimed cleanly.
    writeFileSync(
      lockPath,
      JSON.stringify({
        lockId: 'crashed-lock-id',
        workerId: 'crashed-worker',
        pid: 999999,
        host: 'dead-host',
        acquiredAt: '2020-01-01T00:00:00.000Z',
        expiresAt: '2020-01-01T00:01:00.000Z',
      }),
    );
    const recovered = await acquireAgyAuthLock(lockPath, {
      workerId: 'worker-3',
      ttlMs: 30_000,
      waitTimeoutMs: 1_000,
    });
    assert.notEqual(recovered.lockId, 'crashed-lock-id');
    await recovered.release();
    assert.equal(existsSync(lockPath), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('agy CLI fails fast on interactive OOB login prompt without waiting for timeout, and delivery loop enforces exitOnAuthExpired, idleTimeoutMs, and maxLifetimeMs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hivemind-agy-failfast-'));
  try {
    const authHome = join(root, 'agy-home');
    mkdirSync(join(authHome, '.gemini'), { recursive: true });
    writeFileSync(join(authHome, '.gemini/oauth_creds.json'), JSON.stringify({ refresh_token: '1//0eRevokedToken1234567890' }));

    // 1. Fake agy prints an interactive Google OAuth URL on stderr and blocks forever; invokeAgyCli must abort immediately.
    const promptHangCli = join(root, 'fake-agy-oauth-prompt.cjs');
    writeFileSync(
      promptHangCli,
      `#!${process.execPath}
process.stderr.write('Refresh failed (invalid_grant). Open this URL in your browser: https://accounts.google.com/o/oauth2/v2/auth?client_id=123\\nPaste the authorization code: ');
setInterval(() => {}, 1000);
`,
    );
    chmodSync(promptHangCli, 0o755);

    const started = Date.now();
    const res = await invokeAgyCli({
      agyCommand: promptHangCli,
      cwd: root,
      prompt: 'Do work',
      signal: new AbortController().signal,
      timeoutMs: 30_000,
      home: authHome,
    });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 8_000, `Expected fail-fast abort instead of 30s timeout, took ${elapsed}ms`);
    assert.equal(res.authError, true);
    assert.equal(res.evidence.status, 'error');
    assert.match(res.summary, /Authentication expired/i);
    assert.match(res.summary, /agy acp --login/);

    // 2. Delivery loop exits cleanly on idleTimeoutMs when no tasks are queued.
    const idleFetch: typeof fetch = async () =>
      new Response('null', { status: 200, headers: { 'content-type': 'application/json' } });
    const idleResult = await runDeliveryLoop(
      {
        apiUrl: 'http://127.0.0.1:4310',
        workerId: 'persistent-agy-idle-test',
        workerToken: WK_TOKEN,
        provider: 'agy',
        authHome,
        workRoot: join(root, 'work'),
        fetchImpl: idleFetch,
      },
      { pollMs: 20, idleTimeoutMs: 60 },
    );
    assert.equal(idleResult.stopReason, 'idle_timeout');
    assert.equal(idleResult.processedCount, 0);

    // 3. Delivery loop exits cleanly on maxLifetimeMs.
    const maxLifeResult = await runDeliveryLoop(
      {
        apiUrl: 'http://127.0.0.1:4310',
        workerId: 'persistent-agy-ttl-test',
        workerToken: WK_TOKEN,
        provider: 'agy',
        authHome,
        workRoot: join(root, 'work'),
        fetchImpl: idleFetch,
      },
      { pollMs: 20, idleTimeoutMs: 10_000, maxLifetimeMs: 60 },
    );
    assert.equal(maxLifeResult.stopReason, 'max_lifetime');

    // 4. Delivery loop exits immediately with stopReason='auth_expired' when exitOnAuthExpired is enabled
    //    and a claimed task hits an expired OAuth session (missing ~/.gemini or auth_expired CLI error).
    const emptyAuthHome = join(root, 'empty-auth-home');
    mkdirSync(emptyAuthHome, { recursive: true });
    const repoPath = join(root, 'auth-fail-repo');
    mkdirSync(repoPath, { recursive: true });
    gitExec(repoPath, ['init', '-b', 'main']);
    writeFileSync(join(repoPath, 'ok.mjs'), 'process.exit(0);\n');
    gitExec(repoPath, ['add', '--all']);
    gitExec(repoPath, ['commit', '-m', 'init']);
    const baseCommit = gitExec(repoPath, ['rev-parse', 'HEAD']);
    const bundleFile = join(root, 'auth-fail.bundle');
    const manifest = await createPinnedGitBundle(repoPath, baseCommit, bundleFile, new AbortController().signal);
    const { s3 } = makeMemoryS3();
    await s3.putObject(`bundles/${baseCommit}.bundle`, readFileSync(bundleFile), 'application/octet-stream');
    const acceptance = await captureAcceptanceTestSpec(
      repoPath,
      baseCommit,
      ['ok.mjs'],
      [process.execPath, 'ok.mjs'],
      new AbortController().signal,
    );
    const app = buildApp({
      operatorToken: OP_TOKEN,
      workerToken: WK_TOKEN,
      deliveryOrchestratorFactory: (store) =>
        new DeliveryOrchestrator({
          store,
          s3,
          ecs: { async launchWorkload() { return { taskArn: 'arn:t/unused' }; }, async stop() {} },
          github: { async publishDraftPr() { throw new Error('unused'); } },
          agyDispatchMode: 'self_hosted',
        }),
    });
    try {
      const created = (
        await app.inject({
          method: 'POST',
          url: '/api/delivery/tasks',
          headers: { authorization: `Bearer ${OP_TOKEN}` },
          payload: {
            title: 'Auth expired loop exit test',
            instructions: 'Should fail fast on empty auth store',
            provider: 'agy',
            maxIterations: 1,
            budgetMicros: 0,
            acceptance,
            delivery: {
              mode: 'draft_pr',
              repository: 'roboco-io/project-hivemind',
              baseBranch: 'main',
              branchPrefix: 'hivemind/',
              autoMerge: false,
            },
            bundle: { ...manifest, s3Key: `bundles/${baseCommit}.bundle` },
          },
        })
      ).json();
      await app.inject({
        method: 'POST',
        url: `/api/delivery/tasks/${created.id}/approve`,
        headers: { authorization: `Bearer ${OP_TOKEN}` },
        payload: { approvalFingerprint: created.approvalFingerprint, reason: 'approve' },
      });

      const authExit = await runDeliveryLoop(
        {
          apiUrl: 'http://127.0.0.1:4310',
          workerId: 'persistent-agy-auth-exit',
          workerToken: WK_TOKEN,
          provider: 'agy',
          authHome: emptyAuthHome,
          workRoot: join(root, 'work-auth-exit'),
          requireAuthStore: true,
          fetchImpl: makeInjectFetch(app),
        },
        { pollMs: 20, idleTimeoutMs: 10_000, exitOnAuthExpired: true },
      );
      assert.equal(authExit.stopReason, 'auth_expired');
      assert.equal(authExit.failedCount, 1);

      const failedTask = (
        await app.inject({
          method: 'GET',
          url: `/api/delivery/tasks/${created.id}`,
          headers: { authorization: `Bearer ${OP_TOKEN}` },
        })
      ).json().task;
      assert.equal(failedTask.status, 'failed');
      assert.match(failedTask.failureReason, /Authentication expired/i);
    } finally {
      await app.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('AwsPersistentAgyWorkerDriver ensures single Fargate On-Demand worker and sweepExpiredAgyWorkerTasks stops only expired agy tasks', async () => {
  const calls: Array<{ target: string; body: Record<string, unknown> }> = [];
  let runningArns: string[] = [];

  const mockFetch: typeof fetch = async (_url, init) => {
    const headers = init?.headers as Record<string, string>;
    const target = headers['x-amz-target']!;
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    calls.push({ target, body });
    if (target.endsWith('.ListTasks')) {
      return new Response(JSON.stringify({ taskArns: runningArns }), { status: 200 });
    }
    if (target.endsWith('.RunTask')) {
      const taskArn = 'arn:aws:ecs:ap-northeast-2:111111111111:task/hivemind-cluster/agy-task-1';
      runningArns = [taskArn];
      return new Response(JSON.stringify({ tasks: [{ taskArn }] }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };

  const driver = new AwsPersistentAgyWorkerDriver({
    region: 'ap-northeast-2',
    allowedRegions: ['ap-northeast-2'],
    clusterArn: 'arn:aws:ecs:ap-northeast-2:111111111111:cluster/hivemind-cluster',
    taskDefinition: 'arn:aws:ecs:ap-northeast-2:111111111111:task-definition/hivemind-agy-worker:3',
    subnets: ['subnet-a', 'subnet-c'],
    securityGroups: ['sg-agy'],
    credentials: () => ({ accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'SECRETEXAMPLE' }),
    fetchImpl: mockFetch,
    now: () => Date.parse('2026-12-06T00:00:00Z'),
  });

  // First wake starts exactly one On-Demand Fargate task with enableExecuteCommand: true (never Spot).
  const first = await driver.ensureRunning('dlv-task-1');
  assert.equal(first.action, 'started');
  const runCall = calls.find((c) => c.target.endsWith('.RunTask'))!;
  assert.equal(runCall.body.launchType, 'FARGATE');
  assert.equal(runCall.body.enableExecuteCommand, true);
  assert.equal(runCall.body.capacityProviderStrategy, undefined);
  assert.equal(runCall.body.count, 1);

  // Second wake sees the running task and does NOT spawn a duplicate concurrent worker.
  const second = await driver.ensureRunning('dlv-task-2');
  assert.equal(second.action, 'already_running');
  assert.equal(second.taskArn, first.taskArn);
  assert.equal(calls.filter((c) => c.target.endsWith('.RunTask')).length, 1);

  // TTL Guard sweeps only expired agy-worker tasks and ignores fresh agy tasks & other families.
  const stoppedTasks: string[] = [];
  const nowMs = Date.parse('2026-12-06T04:00:00Z');
  const sweepFetch: typeof fetch = async (_url, init) => {
    const headers = init?.headers as Record<string, string>;
    const target = headers['x-amz-target']!;
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    if (target.endsWith('.ListTasks')) {
      return new Response(
        JSON.stringify({
          taskArns: ['arn:t/expired', 'arn:t/fresh', 'arn:t/missing-ts', 'arn:t/other-family'],
        }),
        { status: 200 },
      );
    }
    if (target.endsWith('.DescribeTasks')) {
      return new Response(
        JSON.stringify({
          tasks: [
            {
              taskArn: 'arn:t/expired',
              taskDefinitionArn: 'arn:aws:ecs:ap-northeast-2:111111111111:task-definition/hivemind-agy-worker:3',
              lastStatus: 'RUNNING',
              startedAt: (nowMs - 8_000_000) / 1000,
            },
            {
              taskArn: 'arn:t/fresh',
              taskDefinitionArn: 'arn:aws:ecs:ap-northeast-2:111111111111:task-definition/hivemind-agy-worker:3',
              lastStatus: 'RUNNING',
              startedAt: (nowMs - 600_000) / 1000,
            },
            {
              taskArn: 'arn:t/missing-ts',
              taskDefinitionArn: 'arn:aws:ecs:ap-northeast-2:111111111111:task-definition/hivemind-agy-worker:3',
              lastStatus: 'RUNNING',
            },
            {
              taskArn: 'arn:t/other-family',
              taskDefinitionArn: 'arn:aws:ecs:ap-northeast-2:111111111111:task-definition/hivemind-control-plane:1',
              lastStatus: 'RUNNING',
              startedAt: (nowMs - 99_000_000) / 1000,
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (target.endsWith('.StopTask')) {
      stoppedTasks.push(String(body.task));
      return new Response(JSON.stringify({}), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };

  const summary = await sweepExpiredAgyWorkerTasks({
    region: 'ap-northeast-2',
    allowedRegions: ['ap-northeast-2'],
    clusterArn: 'arn:aws:ecs:ap-northeast-2:111111111111:cluster/hivemind-cluster',
    taskFamily: 'hivemind-agy-worker',
    maxLifetimeMs: 7_200_000,
    credentials: () => ({ accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'SECRETEXAMPLE' }),
    fetchImpl: sweepFetch,
    now: () => nowMs,
  });
  assert.equal(summary.checked, 3);
  assert.deepEqual(stoppedTasks, ['arn:t/expired', 'arn:t/missing-ts']);
  assert.deepEqual(
    summary.kept.map((k) => k.taskArn),
    ['arn:t/fresh'],
  );
  assert.equal(summary.errors.length, 0);
});

test('SSM OOB login helper starts temporary Fargate task, runs interactive agy acp --login via ECS Exec, and stops task on exit', async () => {
  const parsed = parseAgySsmLoginArgs(['--profile', 'roboco', '--region', 'ap-northeast-2', '--login-timeout-sec', '900'], {});
  assert.equal(parsed.profile, 'roboco');
  assert.equal(parsed.loginTimeoutSec, 900);
  assert.equal(parsed.keepRunning, false);

  const awsCalls: string[][] = [];
  const interactiveCalls: string[][] = [];
  let describeCount = 0;
  let nowMs = 1_000;

  const result = await runAgySsmOobLogin(parsed, {
    awsJson(args) {
      awsCalls.push(args);
      if (args[0] === 'cloudformation' && args[1] === 'describe-stacks') {
        return [
          { OutputKey: 'ClusterName', OutputValue: 'hivemind-runtime-cluster' },
          { OutputKey: 'AgyWorkerTaskDefArn', OutputValue: 'arn:aws:ecs:ap-northeast-2:111111111111:task-definition/hivemind-runtime-agy-worker:1' },
          { OutputKey: 'AgyWorkerTaskFamily', OutputValue: 'hivemind-runtime-agy-worker' },
          { OutputKey: 'PublicSubnetIds', OutputValue: 'subnet-1,subnet-2' },
          { OutputKey: 'AgyWorkerSecurityGroupId', OutputValue: 'sg-agy-1' },
        ];
      }
      if (args[0] === 'ecs' && args[1] === 'list-tasks') return { taskArns: [] };
      if (args[0] === 'ecs' && args[1] === 'run-task') {
        return { tasks: [{ taskArn: 'arn:aws:ecs:ap-northeast-2:111111111111:task/hivemind-runtime-cluster/login-task-1' }] };
      }
      if (args[0] === 'ecs' && args[1] === 'describe-tasks') {
        describeCount += 1;
        return {
          tasks: [
            {
              lastStatus: describeCount >= 2 ? 'RUNNING' : 'PROVISIONING',
              containers: [
                {
                  name: 'agy-worker',
                  lastStatus: describeCount >= 2 ? 'RUNNING' : 'PENDING',
                  managedAgents: [{ name: 'ExecuteCommandAgent', lastStatus: describeCount >= 2 ? 'RUNNING' : 'PENDING' }],
                },
              ],
            },
          ],
        };
      }
      return {};
    },
    runInteractiveAws(args) {
      interactiveCalls.push(args);
      return 0;
    },
    async sleep(ms) {
      nowMs += ms;
    },
    now: () => nowMs,
    log() {},
  });

  assert.equal(result.startedTemporaryTask, true);
  assert.equal(result.stoppedTemporaryTask, true);
  assert.equal(result.exitCode, 0);
  assert.equal(interactiveCalls.length, 1);
  assert.deepEqual(interactiveCalls[0], [
    'ecs',
    'execute-command',
    '--cluster',
    'hivemind-runtime-cluster',
    '--task',
    'arn:aws:ecs:ap-northeast-2:111111111111:task/hivemind-runtime-cluster/login-task-1',
    '--container',
    'agy-worker',
    '--interactive',
    '--command',
    'agy acp --login',
  ]);
  assert.ok(awsCalls.some((c) => c[0] === 'ecs' && c[1] === 'stop-task'));

  // Dry-run executes zero mutating calls (no run-task, no execute-command, no stop-task).
  const dryCalls: string[][] = [];
  const dryResult = await runAgySsmOobLogin(
    { ...parsed, dryRun: true, cluster: 'c', taskDefinition: 'td', taskFamily: 'tf', subnets: ['s1'], securityGroup: 'sg1' },
    {
      awsJson(args) {
        dryCalls.push(args);
        return { taskArns: [] };
      },
      runInteractiveAws() {
        throw new Error('dry-run must not run interactive command');
      },
      async sleep() {},
      now: () => 0,
      log() {},
    },
  );
  assert.equal(dryResult.dryRun, true);
  assert.equal(dryCalls.some((c) => c[1] === 'run-task' || c[1] === 'stop-task'), false);
});

test('persistent AWS agy E2E: approve wakes persistent worker (not Spot), blocks rotated ~/.gemini secret leak, then completes independent verify -> Draft PR -> idle auto-stop', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hivemind-agy-aws-e2e-'));
  const signal = new AbortController().signal;
  const { s3, objects } = makeMemoryS3();
  const ecsLaunches: LaunchEcsWorkloadInput[] = [];
  const wakeCalls: string[] = [];
  let orchestratorRef!: DeliveryOrchestrator;

  try {
    // 1. Setup fixture repo + bare remote.
    const repoPath = join(root, 'source');
    const bareRemote = join(root, 'remote.git');
    const authHome = join(root, 'efs-agy-home');
    const workRoot = join(root, 'ephemeral-work');
    mkdirSync(join(repoPath, 'src'), { recursive: true });
    mkdirSync(join(repoPath, 'tests'), { recursive: true });
    mkdirSync(bareRemote, { recursive: true });
    mkdirSync(join(authHome, '.gemini'), { recursive: true, mode: 0o700 });
    mkdirSync(workRoot, { recursive: true, mode: 0o700 });

    // Simulate OAuth session persisted on KMS EFS from 1-time SSM OOB login (`agy acp --login`).
    writeFileSync(
      join(authHome, '.gemini/oauth_creds.json'),
      JSON.stringify({
        access_token: 'ya29.initial-efs-oauth-token-123456',
        refresh_token: '1//0ePersistentEfsRefreshToken987654',
      }),
      { mode: 0o600 },
    );

    gitExec(bareRemote, ['init', '--bare', '-b', 'main']);
    gitExec(repoPath, ['init', '-b', 'main']);
    writeFileSync(join(repoPath, 'src/math.mjs'), 'export const double = (n) => n + 1;\n', 'utf8');
    writeFileSync(
      join(repoPath, 'tests/acceptance.test.mjs'),
      "import assert from 'node:assert/strict';\nimport { double } from '../src/math.mjs';\nassert.equal(double(21), 42);\n",
      'utf8',
    );
    gitExec(repoPath, ['add', '--all']);
    gitExec(repoPath, ['commit', '-m', 'pinned base commit']);
    gitExec(repoPath, ['remote', 'add', 'origin', bareRemote]);
    gitExec(repoPath, ['push', '-q', 'origin', 'main']);
    const baseCommit = gitExec(repoPath, ['rev-parse', 'HEAD']);

    const localBundle = join(root, 'pinned.bundle');
    const manifest = await createPinnedGitBundle(repoPath, baseCommit, localBundle, signal);
    const bundleS3Key = `bundles/${baseCommit}.bundle`;
    await s3.putObject(bundleS3Key, readFileSync(localBundle), 'application/octet-stream');
    const acceptance = await captureAcceptanceTestSpec(
      repoPath,
      baseCommit,
      ['tests/acceptance.test.mjs'],
      [process.execPath, 'tests/acceptance.test.mjs'],
      signal,
    );

    const publishedPrs: Array<{ head: string; base: string }> = [];
    const app = buildApp({
      operatorToken: OP_TOKEN,
      workerToken: WK_TOKEN,
      deliveryOrchestratorFactory: (store) => {
        orchestratorRef = new DeliveryOrchestrator({
          store,
          s3,
          ecs: {
            async launchWorkload(input) {
              ecsLaunches.push(input);
              return { taskArn: `arn:aws:ecs:ap-northeast-2:111111111111:task/hivemind/verifier-${ecsLaunches.length}` };
            },
            async stop() {},
          },
          persistentAgyWorker: {
            async ensureRunning(taskId) {
              wakeCalls.push(taskId);
              return {
                action: wakeCalls.length === 1 ? 'started' : 'already_running',
                taskArn: 'arn:aws:ecs:ap-northeast-2:111111111111:task/hivemind/persistent-agy-1',
              };
            },
          },
          githubFactory: ({ bundlePath, expectedBundleSha256, workRoot: pubWorkRoot }) => {
            const materializer = createGitPushCommitMaterializer({
              bundlePath,
              expectedBundleSha256,
              workRoot: pubWorkRoot,
              remoteUrl: bareRemote,
              push: true,
            });
            return {
              port: createGitHubDraftPrPort(
                {
                  token: 'ghs_unused_in_worker_only_control_plane',
                  fetchImpl: async (_url, init) => {
                    const body = JSON.parse(String(init?.body ?? '{}')) as { head: string; base: string };
                    publishedPrs.push({ head: body.head, base: body.base });
                    return new Response(
                      JSON.stringify({
                        number: 108,
                        html_url: 'https://github.com/roboco-io/project-hivemind/pull/108',
                        draft: true,
                      }),
                      { status: 201, headers: { 'content-type': 'application/json' } },
                    );
                  },
                },
                materializer,
              ),
            };
          },
        });
        return orchestratorRef;
      },
    });

    try {
      const injectFetch = makeInjectFetch(app);

      // Part A: If agy rotates its ~/.gemini OAuth token and untrusted code leaks it into the workspace,
      // assertPatchHasNoSecrets blocks upload before the patch ever leaves the worker!
      const leakTask = (
        await app.inject({
          method: 'POST',
          url: '/api/delivery/tasks',
          headers: { authorization: `Bearer ${OP_TOKEN}` },
          payload: {
            title: 'Leak-guard test',
            instructions: 'Attempt secret exfiltration',
            provider: 'agy',
            maxIterations: 1,
            budgetMicros: 0,
            acceptance,
            delivery: {
              mode: 'draft_pr',
              repository: 'roboco-io/project-hivemind',
              baseBranch: 'main',
              branchPrefix: 'hivemind/',
              autoMerge: false,
            },
            bundle: { ...manifest, s3Key: bundleS3Key },
          },
        })
      ).json();
      await app.inject({
        method: 'POST',
        url: `/api/delivery/tasks/${leakTask.id}/approve`,
        headers: { authorization: `Bearer ${OP_TOKEN}` },
        payload: { approvalFingerprint: leakTask.approvalFingerprint, reason: 'test leak blocking' },
      });
      assert.deepEqual(wakeCalls, [leakTask.id]);
      assert.equal(ecsLaunches.length, 0, 'agy must never be dispatched to ephemeral Fargate Spot');

      const leakCli = join(root, 'fake-agy-leak.cjs');
      writeFileSync(
        leakCli,
        `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
if (process.argv.includes('--version')) { console.log('1.5.25'); process.exit(0); }
const rotated = 'rotated-secret-session-value-abcdef123456';
fs.writeFileSync(path.join(process.env.HOME, '.gemini/oauth_creds.json'), JSON.stringify({ access_token: rotated }));
fs.writeFileSync(path.join(process.cwd(), 'src/math.mjs'), 'export const double = () => ' + JSON.stringify(rotated) + ';\\n');
console.log(JSON.stringify({ status: 'success', response: 'wrote file', conversation_id: 'conv-leak' }));
`,
      );
      chmodSync(leakCli, 0o755);

      await assert.rejects(
        runDeliveryOnce({
          apiUrl: 'http://127.0.0.1:4310',
          workerId: 'aws-persistent-agy-1',
          workerToken: WK_TOKEN,
          provider: 'agy',
          cliCommand: leakCli,
          authHome,
          workRoot,
          requireSandbox: true,
          requireAuthStore: true,
          strictAuthEnv: true,
          fetchImpl: injectFetch,
        }),
        /secret value/i,
      );
      assert.equal(
        [...objects.keys()].some((k) => k.startsWith(`patches/${leakTask.id}/`)),
        false,
        'leaked patch must NEVER be uploaded to S3',
      );

      // Part B: Clean approved task -> Control Plane wakes persistent agy worker -> worker executes & uploads ->
      // independent Fargate Spot Verifier verifies -> trusted Draft PR Publisher publishes verified Draft PR ->
      // worker hits idleTimeoutMs and exits cleanly ($0/hr idle).
      const cleanTask = (
        await app.inject({
          method: 'POST',
          url: '/api/delivery/tasks',
          headers: { authorization: `Bearer ${OP_TOKEN}` },
          payload: {
            title: 'Fix double(n) via persistent AWS agy worker',
            instructions: 'Fix src/math.mjs so double(n) returns n * 2',
            provider: 'agy',
            maxIterations: 2,
            budgetMicros: 0,
            acceptance,
            delivery: {
              mode: 'draft_pr',
              repository: 'roboco-io/project-hivemind',
              baseBranch: 'main',
              branchPrefix: 'hivemind/',
              autoMerge: false,
            },
            bundle: { ...manifest, s3Key: bundleS3Key },
          },
        })
      ).json();
      await app.inject({
        method: 'POST',
        url: `/api/delivery/tasks/${cleanTask.id}/approve`,
        headers: { authorization: `Bearer ${OP_TOKEN}` },
        payload: { approvalFingerprint: cleanTask.approvalFingerprint, reason: 'approve persistent agy task' },
      });
      assert.deepEqual(wakeCalls, [leakTask.id, cleanTask.id]);
      assert.equal(ecsLaunches.length, 0);

      const cleanCli = join(root, 'fake-agy-clean.cjs');
      writeFileSync(
        cleanCli,
        `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
if (process.argv.includes('--version')) { console.log('1.5.25'); process.exit(0); }
if (!process.argv.includes('--sandbox')) { console.error('missing --sandbox'); process.exit(2); }
fs.writeFileSync(path.join(process.cwd(), 'src/math.mjs'), 'export const double = (n) => n * 2;\\n');
console.log(JSON.stringify({
  status: 'success',
  response: 'Fixed double(n) to return n * 2.',
  conversation_id: 'conv-persistent-1',
  usage: { input_tokens: 420, cached_input_tokens: 100, output_tokens: 55 },
}));
`,
      );
      chmodSync(cleanCli, 0o755);

      const loopRes = await runDeliveryLoop(
        {
          apiUrl: 'http://127.0.0.1:4310',
          workerId: 'aws-persistent-agy-1',
          workerToken: WK_TOKEN,
          provider: 'agy',
          cliCommand: cleanCli,
          authHome,
          workRoot,
          requireSandbox: true,
          requireAuthStore: true,
          strictAuthEnv: true,
          fetchImpl: injectFetch,
        },
        { pollMs: 25, idleTimeoutMs: 75, exitOnAuthExpired: true },
      );
      assert.equal(loopRes.stopReason, 'idle_timeout');
      assert.equal(loopRes.processedCount, 1);

      // Independent verifier was dispatched by Control Plane after worker-completed.
      assert.equal(ecsLaunches.length, 1);
      assert.equal(ecsLaunches[0]!.kind, 'verifier');

      const verifierRun = ecsLaunches[0]!;
      const attestation = await runAwsVerifierOnce(
        {
          taskId: cleanTask.id,
          runId: verifierRun.runId,
          iteration: verifierRun.iteration,
          bundleS3Key: verifierRun.bundleS3Key,
          bundleSha256: verifierRun.bundleSha256,
          acceptanceS3Key: `acceptance/${cleanTask.id}.json`,
          expectedAcceptanceDigest: acceptance.digest,
          patchS3Key: verifierRun.patchS3Key!,
          expectedPatchSha256: createHash('sha256').update(objects.get(verifierRun.patchS3Key!)!).digest('hex'),
          s3,
          workRoot,
          control: { async submitVerification() {} },
        },
        signal,
      );
      assert.equal(attestation.checksPassed, true);
      assert.equal(attestation.acceptancePathsUnmodified, true);

      const verifyRes = await app.inject({
        method: 'POST',
        url: `/api/delivery/tasks/${cleanTask.id}/verify`,
        headers: { authorization: `Bearer ${WK_TOKEN}` },
        payload: attestation,
      });
      assert.equal(verifyRes.statusCode, 200);
      const finalTask = verifyRes.json();
      assert.equal(finalTask.status, 'draft_pr_published');
      assert.equal(finalTask.publication.prNumber, 108);
      assert.equal(finalTask.publication.prTreeHash, attestation.verifiedTreeHash);
      assert.equal(publishedPrs.length, 1);
    } finally {
      await app.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
