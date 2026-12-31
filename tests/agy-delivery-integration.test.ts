import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildApp } from '../apps/control-plane/src/app.js';
import { DeliveryOrchestrator } from '../apps/control-plane/src/delivery-orchestrator.js';
import { runAwsVerifierOnce } from '../apps/worker/src/aws-verifier-runtime.js';
import { runDeliveryOnce } from '../apps/worker/src/delivery-worker.js';
import type { LaunchEcsWorkloadInput } from '../packages/adapters/src/aws-ecs-driver.js';
import type { S3ObjectPort } from '../packages/adapters/src/aws-s3-artifacts.js';
import { captureAcceptanceTestSpec, createPinnedGitBundle } from '../packages/adapters/src/git-bundle.js';
import { createGitHubDraftPrPort } from '../packages/adapters/src/github-draft-pr.js';
import { createGitPushCommitMaterializer } from '../packages/adapters/src/github-git-push.js';
import { createHivemindMcpServer } from '../apps/mcp-server/src/server.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const OP_TOKEN = 'operator-agy-delivery-token-123456';
const WK_TOKEN = 'worker-agy-delivery-token-654321';

function gitExec(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      GIT_AUTHOR_NAME: 'HIVEMIND AGY E2E',
      GIT_AUTHOR_EMAIL: 'agy-e2e@hivemind.local',
      GIT_COMMITTER_NAME: 'HIVEMIND AGY E2E',
      GIT_COMMITTER_EMAIL: 'agy-e2e@hivemind.local',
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
      rawHeaders.forEach((v, k) => { headers[k] = v; });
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

test('self-hosted agy SW delivery E2E: pull/claim over HTTP relay -> Ralph fail/resume --conversation -> independent verifier -> verifiedTreeHash === prTreeHash Draft PR', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hivemind-agy-dlv-e2e-'));
  const signal = new AbortController().signal;
  const { s3, objects } = makeMemoryS3();
  const ecsLaunches: LaunchEcsWorkloadInput[] = [];
  let orchestratorRef!: DeliveryOrchestrator;

  try {
    // 1. Setup fixture repo + bare remote.
    const repoPath = join(root, 'source');
    const bareRemote = join(root, 'remote.git');
    mkdirSync(join(repoPath, 'src'), { recursive: true });
    mkdirSync(join(repoPath, 'tests'), { recursive: true });
    mkdirSync(bareRemote, { recursive: true });
    gitExec(bareRemote, ['init', '--bare', '-b', 'main']);
    gitExec(repoPath, ['init', '-b', 'main']);
    writeFileSync(join(repoPath, 'src/calc.mjs'), 'export const multiply = (a, b) => a + b;\n', 'utf8');
    writeFileSync(
      join(repoPath, 'tests/acceptance.test.mjs'),
      "import assert from 'node:assert/strict';\nimport { multiply } from '../src/calc.mjs';\nassert.equal(multiply(6, 7), 42);\n",
      'utf8',
    );
    gitExec(repoPath, ['add', '--all']);
    gitExec(repoPath, ['commit', '-m', 'base pinned commit']);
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

    const materializer = createGitPushCommitMaterializer({
      bundlePath: localBundle,
      expectedBundleSha256: manifest.bundleSha256,
      workRoot: root,
      remoteUrl: bareRemote,
      push: true,
    });
    let createdPrPayload: Record<string, unknown> | null = null;
    const github = createGitHubDraftPrPort(
      {
        token: 'ghp_agy_e2e_token',
        fetchImpl: async (_url, init) => {
          createdPrPayload = JSON.parse(String(init?.body ?? '{}'));
          return new Response(
            JSON.stringify({
              number: 99,
              html_url: 'https://github.com/roboco-io/project-hivemind/pull/99',
              draft: true,
            }),
            { status: 201, headers: { 'content-type': 'application/json' } },
          );
        },
      },
      materializer,
    );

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
              return { taskArn: `arn:aws:ecs:ap-northeast-2:123456789012:task/hivemind/${input.kind}-${ecsLaunches.length}` };
            },
            async stop() {},
          },
          github,
          agyDispatchMode: 'self_hosted',
          workRoot: root,
        });
        return orchestratorRef;
      },
    });

    try {
      // 2. Register and approve an `agy` SW delivery task.
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/delivery/tasks',
        headers: { authorization: `Bearer ${OP_TOKEN}` },
        payload: {
          title: 'Fix multiply() via self-hosted agy worker',
          instructions: 'Fix multiply(a, b) in src/calc.mjs without modifying tests/acceptance.test.mjs.',
          provider: 'agy',
          maxIterations: 3,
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
      });
      assert.equal(createRes.statusCode, 201);
      const created = createRes.json();

      const approveRes = await app.inject({
        method: 'POST',
        url: `/api/delivery/tasks/${created.id}/approve`,
        headers: { authorization: `Bearer ${OP_TOKEN}` },
        payload: { approvalFingerprint: created.approvalFingerprint, reason: 'Approved for self-hosted agy' },
      });
      assert.equal(approveRes.statusCode, 200);
      const approved = approveRes.json();
      assert.equal(approved.status, 'queued');
      assert.equal(approved.waitReason, 'queued_for_self_hosted_worker');
      // NEVER launches an ephemeral Fargate Spot worker for agy!
      assert.equal(ecsLaunches.length, 0);
      await assert.rejects(() => orchestratorRef.dispatchWorker(created.id, signal), /self-hosted agy/i);

      // 3. Create fake `agy` CLI script: iteration 1 writes wrong fix and returns conv-iter-1;
      //    iteration 2 verifies `--conversation conv-iter-1` and writes the right fix!
      const agyCli = join(root, 'fake-agy-delivery.cjs');
      const stateFile = join(root, 'agy-calls.json');
      writeFileSync(
        agyCli,
        `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('1.5.25'); process.exit(0); }
if (process.env.GEMINI_API_KEY || process.env.AGY_ADC_AUTH || process.env.HIVEMIND_WORKER_TOKEN) process.exit(12);
const statePath = ${JSON.stringify(stateFile)};
const calls = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : [];
const convIdx = args.indexOf('--conversation');
const convArg = convIdx !== -1 ? args[convIdx + 1] : null;
calls.push({ args, convArg });
fs.writeFileSync(statePath, JSON.stringify(calls));
if (calls.length === 1) {
  fs.writeFileSync('src/calc.mjs', 'export const multiply = (a, b) => a - b;\\n');
  console.log(JSON.stringify({ status: 'success', response: 'Attempt 1 edit', conversation_id: 'conv-iter-1', model: 'gemini-3-pro', usage: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 30 } }));
} else {
  if (convArg !== 'conv-iter-1') { console.error('Expected --conversation conv-iter-1'); process.exit(13); }
  fs.writeFileSync('src/calc.mjs', 'export const multiply = (a, b) => a * b;\\n');
  console.log(JSON.stringify({ status: 'success', response: 'Attempt 2 fixed multiply()', conversation_id: 'conv-iter-1', model: 'gemini-3-pro', usage: { input_tokens: 140, cached_input_tokens: 80, output_tokens: 25 } }));
}
`,
      );
      chmodSync(agyCli, 0o755);

      const injectFetch = makeInjectFetch(app);

      // 4. Iteration 1: self-hosted agy worker claims over HTTP, downloads bundle via HTTP relay, runs agy, uploads patch via HTTP relay!
      const processed1 = await runDeliveryOnce({
        apiUrl: 'http://127.0.0.1:4310',
        workerId: 'self-hosted-agy-mac-1',
        workerToken: WK_TOKEN,
        provider: 'agy',
        cliCommand: agyCli,
        workRoot: root,
        fetchImpl: injectFetch,
      });
      assert.equal(processed1, true);
      // Control plane dispatched the independent verifier (and NEVER an ECS worker!).
      assert.equal(ecsLaunches.length, 1);
      assert.equal(ecsLaunches[0]!.kind, 'verifier');
      const v1Input = ecsLaunches[0]!;
      assert.ok(objects.has(v1Input.patchS3Key!));

      // Run independent verifier for iteration 1 -> fails acceptance test -> requeues for self-hosted agy without ECS worker!
      const att1 = await runAwsVerifierOnce(
        {
          taskId: created.id,
          runId: v1Input.runId,
          iteration: 1,
          bundleS3Key,
          bundleSha256: manifest.bundleSha256,
          acceptanceS3Key: `acceptance/${created.id}.json`,
          expectedAcceptanceDigest: acceptance.digest,
          patchS3Key: v1Input.patchS3Key!,
          expectedPatchSha256: createHash('sha256').update(objects.get(v1Input.patchS3Key!)!).digest('hex'),
          s3,
          workRoot: root,
          control: { async submitVerification() {} },
        },
        signal,
      );
      assert.equal(att1.checksPassed, false);
      const verify1Res = await app.inject({
        method: 'POST',
        url: `/api/delivery/tasks/${created.id}/verify`,
        headers: { authorization: `Bearer ${WK_TOKEN}` },
        payload: att1,
      });
      assert.equal(verify1Res.statusCode, 200);
      assert.equal(verify1Res.json().status, 'queued');
      assert.equal(verify1Res.json().waitReason, 'queued_for_self_hosted_worker');
      // Still only 1 ECS launch (the verifier); no ECS worker launched on retry!
      assert.equal(ecsLaunches.length, 1);

      // 5. Iteration 2: self-hosted agy worker claims again, resumes --conversation conv-iter-1, submits clean fix!
      const processed2 = await runDeliveryOnce({
        apiUrl: 'http://127.0.0.1:4310',
        workerId: 'self-hosted-agy-mac-1',
        workerToken: WK_TOKEN,
        provider: 'agy',
        cliCommand: agyCli,
        workRoot: root,
        fetchImpl: injectFetch,
      });
      assert.equal(processed2, true);
      assert.equal(ecsLaunches.length, 2);
      assert.equal(ecsLaunches[1]!.kind, 'verifier');
      const v2Input = ecsLaunches[1]!;

      const att2 = await runAwsVerifierOnce(
        {
          taskId: created.id,
          runId: v2Input.runId,
          iteration: 2,
          bundleS3Key,
          bundleSha256: manifest.bundleSha256,
          acceptanceS3Key: `acceptance/${created.id}.json`,
          expectedAcceptanceDigest: acceptance.digest,
          patchS3Key: v2Input.patchS3Key!,
          expectedPatchSha256: createHash('sha256').update(objects.get(v2Input.patchS3Key!)!).digest('hex'),
          s3,
          workRoot: root,
          control: { async submitVerification() {} },
        },
        signal,
      );
      assert.equal(att2.checksPassed, true);
      assert.equal(att2.acceptancePathsUnmodified, true);

      const verify2Res = await app.inject({
        method: 'POST',
        url: `/api/delivery/tasks/${created.id}/verify`,
        headers: { authorization: `Bearer ${WK_TOKEN}` },
        payload: att2,
      });
      assert.equal(verify2Res.statusCode, 200);
      const published = verify2Res.json();
      assert.equal(published.status, 'draft_pr_published');
      assert.equal(published.publication.prNumber, 99);
      assert.equal(published.publication.verifiedTreeHash, att2.verifiedTreeHash);
      assert.equal(published.publication.prTreeHash, att2.verifiedTreeHash);
      assert.equal((createdPrPayload as Record<string, unknown> | null)?.draft, true);
      assert.equal(published.modelUsage.length, 2);
      assert.equal(published.modelUsage[0].provider, 'agy');
      assert.equal(published.modelUsage[0].source, 'agy_json');
      assert.equal(published.modelUsage[1].inputTokens, 140);

      // Verify bare remote branch tree matches verifiedTreeHash and main is untouched!
      assert.equal(gitExec(bareRemote, ['rev-parse', 'refs/heads/main']), baseCommit);
      assert.equal(
        gitExec(bareRemote, ['rev-parse', `refs/heads/${published.publication.branchName}^{tree}`]),
        att2.verifiedTreeHash,
      );

      // No more queued tasks -> idle poll returns false.
      const idle = await runDeliveryOnce({
        apiUrl: 'http://127.0.0.1:4310',
        workerId: 'self-hosted-agy-mac-1',
        workerToken: WK_TOKEN,
        provider: 'agy',
        cliCommand: agyCli,
        workRoot: root,
        fetchImpl: injectFetch,
      });
      assert.equal(idle, false);
    } finally {
      await app.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('self-hosted delivery API enforces claim contention, lease expiry, cancellation, secret rejection, and hides lease tokens from operator state', async () => {
  let clock = Date.parse('2026-12-06T00:00:00.000Z');
  const { s3 } = makeMemoryS3();
  const baseCommit = 'a'.repeat(40);
  const fileSha = 'b'.repeat(64);
  const bundleSha = 'c'.repeat(64);
  const app = buildApp({
    operatorToken: OP_TOKEN,
    workerToken: WK_TOKEN,
    now: () => clock,
    deliveryOrchestratorFactory: (store) =>
      new DeliveryOrchestrator({
        store,
        s3,
        ecs: {
          async launchWorkload(input) {
            return { taskArn: `arn:aws:ecs:ap-northeast-2:123456789012:task/c/${input.kind}` };
          },
          async stop() {},
        },
        github: {
          async publishDraftPr() {
            throw new Error('not called');
          },
        },
        agyDispatchMode: 'self_hosted',
      }),
  });

  try {
    const createPayload = {
      title: 'Contention & lease test',
      instructions: 'Do work safely',
      provider: 'agy',
      maxIterations: 2,
      budgetMicros: 0,
      acceptance: {
        baseCommit,
        files: [{ path: 'tests/a.test.ts', sha256: fileSha }],
        testCommand: ['npm', 'run', 'check'],
      },
      delivery: {
        mode: 'draft_pr',
        repository: 'roboco-io/project-hivemind',
        baseBranch: 'main',
        branchPrefix: 'hivemind/',
        autoMerge: false,
      },
      bundle: {
        baseCommit,
        bundleSha256: bundleSha,
        sizeBytes: 128,
        fileCount: 2,
        s3Key: 'bundles/test.bundle',
      },
    };

    const c1 = (await app.inject({
      method: 'POST',
      url: '/api/delivery/tasks',
      headers: { authorization: `Bearer ${OP_TOKEN}` },
      payload: createPayload,
    })).json();
    await app.inject({
      method: 'POST',
      url: `/api/delivery/tasks/${c1.id}/approve`,
      headers: { authorization: `Bearer ${OP_TOKEN}` },
      payload: { approvalFingerprint: c1.approvalFingerprint, reason: 'go' },
    });

    // Concurrent claims -> exactly one wins; wrong provider gets null.
    const wrongProv = await app.inject({
      method: 'POST',
      url: '/api/delivery/workers/claim',
      headers: { authorization: `Bearer ${WK_TOKEN}` },
      payload: { workerId: 'w-codex', provider: 'codex' },
    });
    assert.equal(wrongProv.json(), null);

    const [claimA, claimB] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/delivery/workers/claim',
        headers: { authorization: `Bearer ${WK_TOKEN}` },
        payload: { workerId: 'w-agy-a', provider: 'agy', leaseMs: 10_000 },
      }),
      app.inject({
        method: 'POST',
        url: '/api/delivery/workers/claim',
        headers: { authorization: `Bearer ${WK_TOKEN}` },
        payload: { workerId: 'w-agy-b', provider: 'agy', leaseMs: 10_000 },
      }),
    ]);
    const winner = claimA.json() ?? claimB.json();
    const loser = claimA.json() ? claimB.json() : claimA.json();
    assert.ok(winner && winner.leaseToken);
    assert.equal(loser, null);

    // Operator state & events NEVER expose leaseToken or leaseTokenHash.
    const opState = (await app.inject({
      method: 'GET',
      url: `/api/delivery/tasks/${c1.id}`,
      headers: { authorization: `Bearer ${OP_TOKEN}` },
    })).body;
    assert.ok(!opState.includes(winner.leaseToken));
    assert.ok(!opState.includes('activeLeaseTokenHash'));

    // Patch containing Google OAuth / API key or worker token is rejected.
    const leakedPatch = `diff --git a/x b/x\n+token = ya29.leaked-oauth-token-123456\n`;
    const leakRes = await app.inject({
      method: 'POST',
      url: `/api/delivery/tasks/${c1.id}/patch`,
      headers: { authorization: `Bearer ${WK_TOKEN}` },
      payload: {
        workerId: winner.task.activeWorkerId,
        runId: winner.runId,
        leaseToken: winner.leaseToken,
        patch: leakedPatch,
        patchSha256: createHash('sha256').update(leakedPatch, 'utf8').digest('hex'),
      },
    });
    assert.equal(leakRes.statusCode, 400);

    // Lease expiry rejects late heartbeat and worker-completed and transitions task to failed.
    clock += 11_000;
    const lateHb = await app.inject({
      method: 'POST',
      url: `/api/delivery/tasks/${c1.id}/heartbeat`,
      headers: { authorization: `Bearer ${WK_TOKEN}` },
      payload: { workerId: winner.task.activeWorkerId, runId: winner.runId, leaseToken: winner.leaseToken },
    });
    assert.equal(lateHb.statusCode, 409);
    const expiredTask = (await app.inject({
      method: 'GET',
      url: `/api/delivery/tasks/${c1.id}`,
      headers: { authorization: `Bearer ${OP_TOKEN}` },
    })).json().task;
    assert.equal(expiredTask.status, 'failed');
    assert.match(expiredTask.failureReason, /lease expired/i);

    // Task 2: auth error reported via worker-failed; Task 3: operator cancel rejects late completion.
    const c2 = (await app.inject({
      method: 'POST',
      url: '/api/delivery/tasks',
      headers: { authorization: `Bearer ${OP_TOKEN}` },
      payload: createPayload,
    })).json();
    await app.inject({
      method: 'POST',
      url: `/api/delivery/tasks/${c2.id}/approve`,
      headers: { authorization: `Bearer ${OP_TOKEN}` },
      payload: { approvalFingerprint: c2.approvalFingerprint, reason: 'go 2' },
    });
    const lease2 = (await app.inject({
      method: 'POST',
      url: '/api/delivery/workers/claim',
      headers: { authorization: `Bearer ${WK_TOKEN}` },
      payload: { workerId: 'w-agy-a', provider: 'agy', leaseMs: 30_000 },
    })).json();
    const failRes = await app.inject({
      method: 'POST',
      url: `/api/delivery/tasks/${c2.id}/worker-failed`,
      headers: { authorization: `Bearer ${WK_TOKEN}` },
      payload: {
        workerId: 'w-agy-a',
        runId: lease2.runId,
        leaseToken: lease2.leaseToken,
        reason: 'Antigravity authentication expired; run agy to log in again.',
      },
    });
    assert.equal(failRes.statusCode, 200);
    assert.equal(failRes.json().status, 'failed');

    const c3 = (await app.inject({
      method: 'POST',
      url: '/api/delivery/tasks',
      headers: { authorization: `Bearer ${OP_TOKEN}` },
      payload: createPayload,
    })).json();
    await app.inject({
      method: 'POST',
      url: `/api/delivery/tasks/${c3.id}/approve`,
      headers: { authorization: `Bearer ${OP_TOKEN}` },
      payload: { approvalFingerprint: c3.approvalFingerprint, reason: 'go 3' },
    });
    const lease3 = (await app.inject({
      method: 'POST',
      url: '/api/delivery/workers/claim',
      headers: { authorization: `Bearer ${WK_TOKEN}` },
      payload: { workerId: 'w-agy-a', provider: 'agy', leaseMs: 30_000 },
    })).json();
    await app.inject({
      method: 'POST',
      url: `/api/delivery/tasks/${c3.id}/cancel`,
      headers: { authorization: `Bearer ${OP_TOKEN}` },
      payload: { reason: 'operator stopped' },
    });
    const lateComplete = await app.inject({
      method: 'POST',
      url: `/api/delivery/tasks/${c3.id}/worker-completed`,
      headers: { authorization: `Bearer ${WK_TOKEN}` },
      payload: {
        workerId: 'w-agy-a',
        runId: lease3.runId,
        leaseToken: lease3.leaseToken,
        patchS3Key: `patches/${c3.id}/${lease3.runId}.patch`,
        patchSha256: '0'.repeat(64),
      },
    });
    assert.equal(lateComplete.statusCode, 409);
  } finally {
    await app.close();
  }
});

test('self-hosted delivery worker reports redacted auth failure, aborts on cancelled heartbeat, and MCP delivery create accepts agy', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hivemind-agy-dlv-err-'));
  const signal = new AbortController().signal;
  const { s3 } = makeMemoryS3();
  try {
    const repoPath = join(root, 'source');
    mkdirSync(repoPath, { recursive: true });
    gitExec(repoPath, ['init', '-b', 'main']);
    writeFileSync(join(repoPath, 'check.mjs'), 'process.exit(0);\n', 'utf8');
    gitExec(repoPath, ['add', '--all']);
    gitExec(repoPath, ['commit', '-m', 'init']);
    const baseCommit = gitExec(repoPath, ['rev-parse', 'HEAD']);
    const localBundle = join(root, 'pinned.bundle');
    const manifest = await createPinnedGitBundle(repoPath, baseCommit, localBundle, signal);
    const bundleS3Key = `bundles/${baseCommit}.bundle`;
    await s3.putObject(bundleS3Key, readFileSync(localBundle), 'application/octet-stream');
    const acceptance = await captureAcceptanceTestSpec(repoPath, baseCommit, ['check.mjs'], [process.execPath, 'check.mjs'], signal);

    const app = buildApp({
      operatorToken: OP_TOKEN,
      workerToken: WK_TOKEN,
      deliveryOrchestratorFactory: (store) =>
        new DeliveryOrchestrator({
          store,
          s3,
          ecs: { async launchWorkload() { return { taskArn: 'arn:aws:ecs:ap-northeast-2:1:task/c/v' }; }, async stop() {} },
          github: { async publishDraftPr() { throw new Error('unused'); } },
          agyDispatchMode: 'self_hosted',
        }),
    });

    try {
      const injectFetch = makeInjectFetch(app);
      // 1. MCP `hivemind_delivery_create` accepts `agy` and rejects `gemini`.
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const mcpServer = createHivemindMcpServer({
        apiUrl: 'http://127.0.0.1:4310',
        operatorToken: OP_TOKEN,
        profile: 'delivery',
        fetchImpl: injectFetch,
      });
      const mcpClient = new Client({ name: 'test-client', version: '1.0.0' });
      await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);
      try {
        const createdMcp = await mcpClient.callTool({
          name: 'hivemind_delivery_create',
          arguments: {
            title: 'MCP agy delivery task',
            instructions: 'Test agy via MCP',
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
        });
        assert.equal(createdMcp.isError, undefined);
        const task = (createdMcp.structuredContent as { task: { id: string; provider: string; approvalFingerprint: string } }).task;
        assert.equal(task.provider, 'agy');

        const badMcp = await mcpClient.callTool({
          name: 'hivemind_delivery_create',
          arguments: {
            title: 'MCP gemini rejected',
            instructions: 'Should fail',
            provider: 'gemini',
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
          },
        });
        assert.equal(badMcp.isError, true);

        // 2. Approve task and run fake agy that fails with auth expiry containing a secret -> worker-failed records redacted error.
        await app.inject({
          method: 'POST',
          url: `/api/delivery/tasks/${task.id}/approve`,
          headers: { authorization: `Bearer ${OP_TOKEN}` },
          payload: { approvalFingerprint: task.approvalFingerprint, reason: 'approve auth failure test' },
        });
        const authFailCli = join(root, 'fake-agy-auth-fail.cjs');
        writeFileSync(
          authFailCli,
          `#!${process.execPath}
if (process.argv.includes('--version')) { console.log('1.5.25'); process.exit(0); }
console.log(JSON.stringify({ status: 'auth_expired', error_code: 'unauthenticated', error: 'token expired ya29.super-secret-oauth-999999' }));
process.exit(1);
`,
        );
        chmodSync(authFailCli, 0o755);

        await assert.rejects(
          runDeliveryOnce({
            apiUrl: 'http://127.0.0.1:4310',
            workerId: 'self-hosted-agy-auth-test',
            workerToken: WK_TOKEN,
            provider: 'agy',
            cliCommand: authFailCli,
            workRoot: root,
            fetchImpl: injectFetch,
          }),
          /agy CLI failed/i,
        );
        const failedDetail = (await app.inject({
          method: 'GET',
          url: `/api/delivery/tasks/${task.id}`,
          headers: { authorization: `Bearer ${OP_TOKEN}` },
        })).json();
        assert.equal(failedDetail.task.status, 'failed');
        assert.match(failedDetail.task.failureReason, /authentication expired/i);
        assert.ok(!JSON.stringify(failedDetail).includes('ya29.super-secret-oauth-999999'));
        assert.ok(!JSON.stringify(failedDetail).includes(WK_TOKEN));

        // 3. Cancellation during execution aborts hanging agy via heartbeat rejection.
        const c2 = (await app.inject({
          method: 'POST',
          url: '/api/delivery/tasks',
          headers: { authorization: `Bearer ${OP_TOKEN}` },
          payload: {
            title: 'Cancel mid-flight agy delivery',
            instructions: 'Wait until cancelled',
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
        })).json();
        await app.inject({
          method: 'POST',
          url: `/api/delivery/tasks/${c2.id}/approve`,
          headers: { authorization: `Bearer ${OP_TOKEN}` },
          payload: { approvalFingerprint: c2.approvalFingerprint, reason: 'approve cancel test' },
        });
        const hangingCli = join(root, 'fake-agy-hang.cjs');
        const startedMarker = join(root, 'agy-started.flag');
        writeFileSync(
          hangingCli,
          `#!${process.execPath}
const fs = require('node:fs');
if (process.argv.includes('--version')) { console.log('1.5.25'); process.exit(0); }
fs.writeFileSync(${JSON.stringify(startedMarker)}, 'started');
setInterval(() => {}, 1000);
`,
        );
        chmodSync(hangingCli, 0o755);

        const runningPromise = runDeliveryOnce({
          apiUrl: 'http://127.0.0.1:4310',
          workerId: 'self-hosted-agy-cancel-test',
          workerToken: WK_TOKEN,
          provider: 'agy',
          cliCommand: hangingCli,
          heartbeatMs: 50,
          workRoot: root,
          fetchImpl: injectFetch,
        });
        const pollCancel = setInterval(() => {
          if (!existsSync(startedMarker)) return;
          clearInterval(pollCancel);
          void app.inject({
            method: 'POST',
            url: `/api/delivery/tasks/${c2.id}/cancel`,
            headers: { authorization: `Bearer ${OP_TOKEN}` },
            payload: { reason: 'operator cancelled mid-run' },
          });
        }, 20);
        try {
          await assert.rejects(runningPromise, /heartbeat|aborted/i);
        } finally {
          clearInterval(pollCancel);
        }
        const cancelledTask = (await app.inject({
          method: 'GET',
          url: `/api/delivery/tasks/${c2.id}`,
          headers: { authorization: `Bearer ${OP_TOKEN}` },
        })).json().task;
        assert.equal(cancelledTask.status, 'cancelled');
      } finally {
        await mcpClient.close();
        await mcpServer.close();
      }
    } finally {
      await app.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('default spot mode dispatches agy delivery tasks to ephemeral ECS Fargate Spot on approve and verification retry (Issue #31)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hivemind-agy-spot-'));
  const signal = AbortSignal.timeout(30_000);
  try {
    const { s3 } = makeMemoryS3();
    const ecsLaunches: LaunchEcsWorkloadInput[] = [];
    const repoPath = join(root, 'repo');
    mkdirSync(join(repoPath, 'tests'), { recursive: true });
    gitExec(repoPath, ['init', '-b', 'main']);
    writeFileSync(join(repoPath, 'tests/acceptance.test.mjs'), 'process.exit(0);\n', 'utf8');
    gitExec(repoPath, ['add', '--all']);
    gitExec(repoPath, ['commit', '-m', 'base']);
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

    const app = buildApp({
      operatorToken: OP_TOKEN,
      workerToken: WK_TOKEN,
      deliveryOrchestratorFactory: (store) =>
        new DeliveryOrchestrator({
          store,
          s3,
          ecs: {
            async launchWorkload(input) {
              ecsLaunches.push(input);
              return { taskArn: `arn:aws:ecs:ap-northeast-2:123456789012:task/hivemind/${input.kind}-${ecsLaunches.length}` };
            },
            async stop() {},
          },
          github: {
            async publishDraftPr() {
              throw new Error('not called in dispatch test');
            },
          },
          workRoot: root,
        }),
    });

    try {
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/delivery/tasks',
        headers: { authorization: `Bearer ${OP_TOKEN}` },
        payload: {
          title: 'Spot agy task',
          instructions: 'Run on ephemeral Fargate Spot',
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
      });
      assert.equal(createRes.statusCode, 201);
      const created = createRes.json();

      const approveRes = await app.inject({
        method: 'POST',
        url: `/api/delivery/tasks/${created.id}/approve`,
        headers: { authorization: `Bearer ${OP_TOKEN}` },
        payload: { approvalFingerprint: created.approvalFingerprint, reason: 'Approve for Spot agy' },
      });
      assert.equal(approveRes.statusCode, 200);
      const approved = approveRes.json();
      assert.equal(approved.status, 'running');
      assert.equal(approved.currentIteration, 1);
      assert.equal(ecsLaunches.length, 1);
      assert.equal(ecsLaunches[0]!.kind, 'worker');
      assert.equal(ecsLaunches[0]!.taskId, created.id);

      // Failed verification on iteration 1 automatically dispatches iteration 2 to Fargate Spot.
      const verifyFailRes = await app.inject({
        method: 'POST',
        url: `/api/delivery/tasks/${created.id}/verify`,
        headers: { authorization: `Bearer ${WK_TOKEN}` },
        payload: {
          runId: approved.activeRunId,
          iteration: 1,
          baseCommit,
          acceptanceTestDigest: acceptance.digest,
          verifiedTreeHash: baseCommit,
          patchSha256: 'a'.repeat(64),
          checksPassed: false,
          acceptancePathsUnmodified: true,
          durationMs: 100,
          exitCode: 1,
          summary: 'iter 1 failed',
          verifiedAt: new Date().toISOString(),
        },
      });
      assert.equal(verifyFailRes.statusCode, 200);
      const retried = verifyFailRes.json();
      assert.equal(retried.status, 'running');
      assert.equal(retried.currentIteration, 2);
      assert.equal(ecsLaunches.length, 2);
      assert.equal(ecsLaunches[1]!.kind, 'worker');
      assert.equal(ecsLaunches[1]!.iteration, 2);
    } finally {
      await app.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
