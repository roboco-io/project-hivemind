import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildApp } from '../apps/control-plane/src/app.js';
import { AutonomyDispatcher } from '../apps/control-plane/src/autonomy-dispatcher.js';
import { createGitHubStateFileChecker } from '../apps/control-plane/src/autonomy-snapshot.js';
import { ComputeOrchestrator } from '../apps/control-plane/src/compute-orchestrator.js';
import { DeliveryOrchestrator } from '../apps/control-plane/src/delivery-orchestrator.js';
import { loadComputeReleaseVerificationSpecFromS3 } from '../apps/worker/src/aws-compute-verifier-runtime.js';
import type { Ec2SpotTrainerPort } from '../packages/adapters/src/aws-ec2-spot-trainer.js';
import { AwsEcsFargateSpotDriver } from '../packages/adapters/src/aws-ecs-driver.js';
import type { S3ObjectPort } from '../packages/adapters/src/aws-s3-artifacts.js';
import { MergeConflictError, type GitHubDraftPrPort } from '../packages/adapters/src/draft-pr-publisher.js';
import { createGitHubDraftPrPort } from '../packages/adapters/src/github-draft-pr.js';
import type { CreateComputeJob } from '../packages/contracts/src/compute.js';
import { AutonomyTriggerStore } from '../packages/core/src/autonomy-trigger.js';
import { computeArtifactManifestDigest, computeInputsDigest, ComputeStore } from '../packages/core/src/compute.js';
import { DeliveryStore, computeAcceptanceTestDigest } from '../packages/core/src/delivery.js';

const OP = 'operator-p1-bounded-autonomy-999999';
const WK = 'worker-p1-bounded-autonomy-11111111';
const REPO = 'roboco-io/silicon-model-factory';
const HEAD = 'a'.repeat(40);
const TREE = 'b'.repeat(40);

function makeMemoryS3() {
  const objects = new Map<string, Uint8Array>();
  const s3: S3ObjectPort = {
    async putObject(key, body) {
      const bytes = typeof body === 'string' ? Buffer.from(body, 'utf8') : Buffer.from(body);
      objects.set(key, bytes);
      return { key, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.byteLength };
    },
    async getObject(key, expectedSha256) {
      const bytes = objects.get(key);
      if (!bytes) throw new Error(`S3 missing: ${key}`);
      if (expectedSha256) {
        const actual = createHash('sha256').update(bytes).digest('hex');
        if (actual !== expectedSha256.toLowerCase()) throw new Error('S3 SHA-256 mismatch');
      }
      return bytes;
    },
  };
  return { s3, objects };
}

test('P1-3 (#23): large 40-file verifier spec offloads to S3 acceptance/ key with SHA-256 and verifier loads it', async () => {
  const { s3, objects } = makeMemoryS3();
  const store = new ComputeStore(':memory:');
  const launches: Array<{ jobId: string; specBase64?: string; specS3Key?: string; specSha256?: string }> = [];
  const ec2: Ec2SpotTrainerPort = {
    async launchSpotInstance(input) {
      return { region: input.region, availabilityZone: 'us-east-2a', instanceId: 'i-0123456789abcdef0', instanceType: input.instanceType, amiId: input.amiId, state: 'pending' };
    },
    async describeInstance(region, instanceId) {
      return { region, instanceId, state: 'terminated', availabilityZone: 'us-east-2a', launchTime: null, stateReason: null, tags: {} };
    },
    async terminateInstance(_r, instanceId) {
      return { instanceId, state: 'terminated' };
    },
    async sweepExpiredSpotInstances(region) {
      return { region, checkedCount: 0, terminated: [] };
    },
  };
  const orchestrator = new ComputeOrchestrator({
    store,
    ec2,
    s3,
    verifierLauncher: {
      async launchModelReleaseVerifier(input) {
        launches.push(input);
        return { taskArn: 'arn:aws:ecs:ap-northeast-2:123456789012:task/c/v-s3-1' };
      },
    },
  });

  // 45 pinned input files easily exceed the 6,000-char inline base64 threshold and ECS 7,000-char limit.
  const inputFiles = Array.from({ length: 45 }, (_, i) => ({
    path: `tasks/chiplet-thermal-field-prediction/shard_${String(i).padStart(3, '0')}_thermal_grid.parquet`,
    sha256: createHash('sha256').update(`shard-${i}`).digest('hex'),
    sizeBytes: 1024 + i,
  }));
  const inputsPrefix = 'models/chiplet-thermal-field-prediction/inputs/v1';
  const artifactPrefix = 'models/chiplet-thermal-field-prediction/runs/r1';
  const jobSpec: CreateComputeJob = {
    title: 'Chiplet 45-file verifier offload test',
    workloadId: 'chiplet-thermal-field-prediction',
    repository: REPO,
    baseCommit: HEAD,
    compute: {
      region: 'us-east-2',
      instanceType: 'g5.xlarge',
      amiId: 'ami-0123456789abcdef0',
      maxLifetimeMs: 3_600_000,
      maxHourlyPriceUsd: 0.5,
      maxTotalCostMicros: 500_000,
      s3ArtifactPrefix: artifactPrefix,
      inputs: { s3Prefix: inputsPrefix, files: inputFiles, digest: computeInputsDigest(inputsPrefix, inputFiles) },
    },
    releasePolicy: { mode: 's3_artifact_only', visibility: 'private', releaseCheckCommand: ['python3', 'verify.py'] },
  };

  const created = await store.create(jobSpec);
  await store.approveLaunch(created.id, created.approvalFingerprint, 'ok');
  await store.recordInstanceLaunched(created.id, {
    region: 'us-east-2',
    availabilityZone: 'us-east-2a',
    instanceId: 'i-0123456789abcdef0',
    instanceType: 'g5.xlarge',
    amiId: 'ami-0123456789abcdef0',
    expiresAt: '2026-12-03T12:00:00Z',
    nextWakeAt: '2026-12-03T11:05:00Z',
  });
  const modelBytes = Buffer.from('weights');
  const receiptFiles = [{ path: 'model.bin', sha256: createHash('sha256').update(modelBytes).digest('hex'), sizeBytes: modelBytes.byteLength }];
  await store.recordArtifactReceipt(created.id, {
    version: 1,
    jobId: created.id,
    s3Bucket: 'bucket-a',
    s3Prefix: artifactPrefix,
    files: receiptFiles,
    manifestDigest: computeArtifactManifestDigest(receiptFiles),
    recordedAt: '2026-12-03T11:10:00Z',
  });

  const dispatched = await orchestrator.dispatchReleaseVerifier(created.id);
  assert.equal(dispatched.releaseVerifier?.ecsTaskArn, 'arn:aws:ecs:ap-northeast-2:123456789012:task/c/v-s3-1');
  assert.equal(launches.length, 1);
  assert.equal(launches[0]!.specBase64, undefined, 'large spec must not ride inline in ECS overrides');
  assert.equal(launches[0]!.specS3Key, `acceptance/compute-verify-${created.id}.json`);
  assert.match(launches[0]!.specSha256!, /^[a-f0-9]{64}$/);
  assert.ok(objects.has(launches[0]!.specS3Key!));

  // Verifier loads and verifies the S3 spec cleanly.
  const loaded = await loadComputeReleaseVerificationSpecFromS3(s3, launches[0]!.specS3Key!, launches[0]!.specSha256!);
  assert.equal(loaded.jobId, created.id);
  assert.equal(loaded.inputs?.files.length, 45);
  assert.deepEqual(loaded.releaseCheckCommand, ['python3', 'verify.py']);

  // Tampering with the S3 object or passing a wrong SHA-256 fails closed.
  await assert.rejects(
    () => loadComputeReleaseVerificationSpecFromS3(s3, launches[0]!.specS3Key!, '0'.repeat(64)),
    /SHA-256 mismatch/,
  );

  // AwsEcsFargateSpotDriver emits HIVEMIND_MF_VERIFY_SPEC_S3_KEY + SHA256 for S3 mode and rejects unsafe keys.
  let ecsBody: Record<string, unknown> | null = null;
  const driver = new AwsEcsFargateSpotDriver({
    region: 'ap-northeast-2',
    allowedRegions: ['ap-northeast-2'],
    clusterArn: 'arn:aws:ecs:ap-northeast-2:123456789012:cluster/c',
    workerTaskDefinition: 'td-worker',
    verifierTaskDefinition: 'td-verifier',
    subnets: ['subnet-1'],
    securityGroups: ['sg-1'],
    controlApiUrl: 'http://10.0.1.5:4310',
    allowVpcInternalHttp: true,
    artifactsBucket: 'bucket-a',
    credentials: async () => ({ accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' }),
    fetchImpl: (async (_url: string, init?: RequestInit) => {
      ecsBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({ tasks: [{ taskArn: 'arn:aws:ecs:ap-northeast-2:123456789012:task/c/v-s3-ecs' }] });
    }) as typeof fetch,
  });
  const ecsLaunched = await driver.launchModelReleaseVerifier({
    jobId: created.id,
    specS3Key: launches[0]!.specS3Key!,
    specSha256: launches[0]!.specSha256!,
  });
  assert.match(ecsLaunched.taskArn, /v-s3-ecs$/);
  const envNames = (
    ((ecsBody as unknown as { overrides: { containerOverrides: [{ environment: Array<{ name: string; value: string }> }] } }).overrides
      .containerOverrides[0].environment)
  ).map((e) => e.name);
  assert.deepEqual(envNames, [
    'HIVEMIND_CONTROL_API_URL',
    'HIVEMIND_ARTIFACTS_BUCKET',
    'HIVEMIND_MF_VERIFY_SPEC_S3_KEY',
    'HIVEMIND_MF_VERIFY_SPEC_SHA256',
  ]);
  await assert.rejects(
    () => driver.launchModelReleaseVerifier({ jobId: created.id, specS3Key: 'models/evil.json', specSha256: 'a'.repeat(64) }),
    /must be under acceptance/,
  );
  await store.close();
});

test('P1-1 (#25 item 3): stateFile with status=stopped skips at 0 cost before git clone or worker launch', async () => {
  const triggers = new AutonomyTriggerStore(':memory:');
  const delivery = new DeliveryStore(':memory:', Date.now, [REPO]);

  await triggers.configure('lane-stopped', {
    repository: REPO,
    baseBranch: 'main',
    branchPrefix: 'agent/lane/stopped/',
    stateFile: 'ops/autonomy/lanes/stopped.state.json',
    title: 'Stopped lane',
    instructions: 'Advance stopped lane',
    provider: 'codex',
    intervalMinutes: 30,
    maxIterations: 2,
    maxIterationDurationMs: 600_000,
    budgetMicros: 0,
    protectedPaths: ['ops/autonomy/policy.json'],
    testCommand: ['npm', 'test'],
  });
  await triggers.setEnabled('lane-stopped', true, 'test enable');

  await assert.rejects(
    () =>
      triggers.configure('bad-state-file', {
        repository: REPO,
        baseBranch: 'main',
        branchPrefix: 'agent/lane/bad/',
        stateFile: '../etc/passwd',
        title: 'Bad',
        instructions: 'Bad',
        provider: 'codex',
        intervalMinutes: 30,
        maxIterations: 2,
        maxIterationDurationMs: 600_000,
        budgetMicros: 0,
        protectedPaths: ['ops/autonomy/policy.json'],
        testCommand: ['npm', 'test'],
      }),
    /Invalid stateFile path/,
  );

  let laneStatus = 'stopped';
  let prepareCalls = 0;
  let dispatchCalls = 0;
  const checkStateFile = createGitHubStateFileChecker({
    resolveToken: async () => 'ghs_test_token',
    fetchImpl: (async (url: string) => {
      assert.match(String(url), /\/repos\/roboco-io\/silicon-model-factory\/contents\/ops\/autonomy\/lanes\/stopped\.state\.json\?ref=main$/);
      return new Response(JSON.stringify({ status: laneStatus, stop_reason: 'target_achieved' }), { status: 200 });
    }) as typeof fetch,
  });

  const dispatcher = new AutonomyDispatcher({
    triggers,
    delivery,
    primaryRegion: 'ap-northeast-2',
    checkStateFile,
    prepare: async () => {
      prepareCalls += 1;
      const files = [{ path: 'ops/autonomy/policy.json', sha256: 'a'.repeat(64) }];
      return {
        baseCommit: HEAD,
        bundle: { baseCommit: HEAD, bundleSha256: 'c'.repeat(64), sizeBytes: 128, fileCount: 1, s3Key: 'bundles/test.bundle' },
        acceptance: {
          baseCommit: HEAD,
          files,
          testCommand: ['npm', 'test'],
          digest: computeAcceptanceTestDigest({ baseCommit: HEAD, files, testCommand: ['npm', 'test'] }),
        },
      };
    },
    uploadAcceptance: async () => undefined,
    dispatchWorker: async () => {
      dispatchCalls += 1;
    },
  });

  // While stopped: 0-cost skip (no prepare, no worker launch).
  const first = await dispatcher.tick(AbortSignal.timeout(5000));
  assert.deepEqual(first, { dispatched: [], skipped: ['lane-stopped'] });
  assert.equal(prepareCalls, 0);
  assert.equal(dispatchCalls, 0);
  const afterSkip = await triggers.get('lane-stopped');
  assert.match(afterSkip.lastSkipReason ?? '', /status=stopped.*target_achieved/);

  // Once active again: dispatches normally.
  laneStatus = 'active';
  const second = await dispatcher.tick(AbortSignal.timeout(5000));
  assert.equal(second.dispatched.length, 1);
  assert.equal(prepareCalls, 1);
  assert.equal(dispatchCalls, 1);

  await triggers.close();
  await delivery.close();
});

test('P1-2 (#24): empty patch completes as completed_noop without creating Draft PR; behind/conflict PR is commented, closed, and trigger stays enabled', async () => {
  const workRoot = mkdtempSync(join(tmpdir(), 'hm-p1-24-'));
  try {
    // Part A: Empty verified patch -> completed_noop, zero Draft PR, zero refusal.
    const { s3 } = makeMemoryS3();
    const store = new DeliveryStore(':memory:', Date.now, [REPO]);
    const bundleBytes = Buffer.from('fake-bundle');
    const bundleSha = createHash('sha256').update(bundleBytes).digest('hex');
    await s3.putObject('bundles/b1.bundle', bundleBytes, 'application/octet-stream');

    const emptyPatch = '';
    const emptyPatchSha = createHash('sha256').update(emptyPatch, 'utf8').digest('hex');
    await s3.putObject('patches/placeholder', Buffer.from(emptyPatch), 'text/x-diff');

    const files = [{ path: 'ops/autonomy/policy.json', sha256: 'a'.repeat(64) }];
    const task = await store.create({
      title: 'Noop stage',
      instructions: 'Inspect state and exit if nothing to do',
      provider: 'codex',
      maxIterations: 1,
      budgetMicros: 0,
      acceptance: {
        baseCommit: HEAD,
        files,
        testCommand: ['npm', 'test'],
        digest: computeAcceptanceTestDigest({ baseCommit: HEAD, files, testCommand: ['npm', 'test'] }),
      },
      delivery: { mode: 'draft_pr', repository: REPO, baseBranch: 'main', branchPrefix: 'agent/lane/noop/', autoMerge: true, protectedPaths: ['ops/autonomy/policy.json'] },
      bundle: { baseCommit: HEAD, bundleSha256: bundleSha, sizeBytes: bundleBytes.byteLength, fileCount: 1, s3Key: 'bundles/b1.bundle' },
      spot: { maxSpotRetries: 1, checkpointFlushTimeoutMs: 30_000 },
    });
    await store.approve(task.id, task.approvalFingerprint, 'ok');
    await store.startIteration(task.id, 'wk-1', 'run-1');
    await s3.putObject(`patches/${task.id}/run-1.patch`, Buffer.from(emptyPatch, 'utf8'), 'text/x-diff');
    await store.recordVerification(task.id, {
      runId: 'run-1',
      iteration: 1,
      baseCommit: HEAD,
      acceptanceTestDigest: task.acceptance.digest,
      verifiedTreeHash: TREE,
      patchSha256: emptyPatchSha,
      checksPassed: true,
      acceptancePathsUnmodified: true,
      exitCode: 0,
      durationMs: 1200,
      summary: 'No changes needed',
      verifiedAt: '2026-12-03T11:00:00Z',
    });

    let publishCalled = 0;
    let refusedCalled = 0;
    const noopGithub: GitHubDraftPrPort = {
      async publishDraftPr() {
        publishCalled += 1;
        throw new Error('should not publish empty PR');
      },
    };
    const orchestrator = new DeliveryOrchestrator({
      store,
      s3,
      ecs: {
        async launchWorkload() { throw new Error('unused'); },
        async stop() { return; },
      },
      github: noopGithub,
      workRoot,
      onAutoMergeRefused: async () => {
        refusedCalled += 1;
      },
    });

    const result = await orchestrator.publishVerified(task.id, AbortSignal.timeout(5000));
    assert.equal(publishCalled, 0);
    assert.equal(refusedCalled, 0);
    assert.equal(result.publication, undefined);
    assert.equal(result.task.status, 'approved');
    assert.equal(result.task.publication, null);
    assert.equal(result.task.autoMerge?.outcome, 'noop');
    const events = await store.events(task.id);
    assert.ok(events.some((e) => e.type === 'delivery.completed_noop'));
    await store.close();

    // Part B: HTTP 405 with mergeable_state='behind' and HTTP 409 'Base branch was modified' -> MergeConflictError.
    for (const scenario of ['behind_405', 'base_modified_409'] as const) {
      const gh = createGitHubDraftPrPort(
        {
          token: 'ghs_test',
          retryDelayMs: 0,
          mergeableWaitMs: 0,
          fetchImpl: (async (url: string) => {
            const path = new URL(String(url)).pathname;
            if (path.endsWith('/pulls/12')) {
              return Response.json({
                node_id: 'PR_12',
                draft: false,
                state: 'open',
                head: { sha: HEAD },
                mergeable_state: scenario === 'behind_405' ? 'behind' : 'unknown',
              });
            }
            if (scenario === 'behind_405') {
              return Response.json({ message: 'Pull Request is not mergeable' }, { status: 405 });
            }
            return Response.json({ message: 'Base branch was modified. Review and try the merge again.' }, { status: 409 });
          }) as typeof fetch,
        },
        { async createIsolatedBranchCommit() { throw new Error('unused'); } },
      );
      await assert.rejects(
        gh.mergePullRequest!({ repository: REPO, prNumber: 12, expectedHeadSha: HEAD, title: 't' }, AbortSignal.timeout(5000)),
        MergeConflictError,
        scenario,
      );
    }

    // Part C: closePullRequest posts explanatory comment before closing PR and deleting branch.
    const calls: Array<{ method: string; path: string; body: unknown }> = [];
    const closer = createGitHubDraftPrPort(
      {
        token: 'ghs_test',
        fetchImpl: (async (url: string, init?: RequestInit) => {
          calls.push({ method: init?.method ?? 'GET', path: new URL(String(url)).pathname, body: init?.body ? JSON.parse(String(init.body)) : null });
          return init?.method === 'DELETE' ? new Response(null, { status: 204 }) : Response.json({ ok: true });
        }) as typeof fetch,
      },
      { async createIsolatedBranchCommit() { throw new Error('unused'); } },
    );
    await closer.closePullRequest!(
      { repository: REPO, prNumber: 12, branchName: 'agent/lane/x/dlv-1', comment: 'Stale base conflict — closing PR.' },
      AbortSignal.timeout(5000),
    );
    assert.deepEqual(calls, [
      { method: 'POST', path: `/repos/${REPO}/issues/12/comments`, body: { body: 'Stale base conflict — closing PR.' } },
      { method: 'PATCH', path: `/repos/${REPO}/pulls/12`, body: { state: 'closed' } },
      { method: 'DELETE', path: `/repos/${REPO}/git/refs/heads/agent/lane/x/dlv-1`, body: null },
    ]);
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
  }
});

test('P1-4 (#25 item 4): POST /api/autonomy/triggers/:id/recover recovers ONLY same-project merge_error disables', async (t) => {
  const app = buildApp({ operatorToken: OP, workerToken: WK });
  t.after(() => app.close());
  const call = (method: 'GET' | 'POST' | 'PUT', url: string, token: string, payload?: unknown) =>
    app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${token}` },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });

  // Create two projects and issue project-scoped agent tokens.
  const projA = await call('POST', '/api/projects', OP, {
    id: 'proj-alpha',
    name: 'Project Alpha',
    template: 'model-factory',
    delivery: { repositories: [REPO], autoMergeRepositories: [REPO] },
  });
  assert.equal(projA.statusCode, 201, projA.body);
  const tokenARes = await call('POST', '/api/projects/proj-alpha/tokens', OP, { label: 'alpha-supervisor' });
  assert.equal(tokenARes.statusCode, 201, tokenARes.body);
  const tokenA = (tokenARes.json() as { token: string }).token;

  const readOnlyTokenARes = await call('POST', '/api/projects/proj-alpha/tokens', OP, {
    label: 'alpha-readonly',
    scopes: ['autonomy:read'],
  });
  assert.equal(readOnlyTokenARes.statusCode, 201, readOnlyTokenARes.body);
  const readOnlyTokenA = (readOnlyTokenARes.json() as { token: string }).token;

  const projB = await call('POST', '/api/projects', OP, {
    id: 'proj-beta',
    name: 'Project Beta',
    template: 'model-factory',
    delivery: { repositories: ['roboco-io/other-repo'], autoMergeRepositories: ['roboco-io/other-repo'] },
  });
  assert.equal(projB.statusCode, 201, projB.body);
  const tokenBRes = await call('POST', '/api/projects/proj-beta/tokens', OP, { label: 'beta-supervisor' });
  const tokenB = (tokenBRes.json() as { token: string }).token;

  const baseTrigger = {
    projectId: 'proj-alpha',
    repository: REPO,
    baseBranch: 'main',
    branchPrefix: 'agent/lane/alpha/',
    title: 'Alpha lane',
    instructions: 'Run alpha lane',
    provider: 'codex',
    intervalMinutes: 30,
    protectedPaths: ['ops/autonomy/policy.json'],
    testCommand: ['npm', 'test'],
  };

  // 1. New trigger (disabledCategory='new') -> agent recover MUST return 403.
  const cfg = await call('PUT', '/api/autonomy/triggers/alpha-lane-1', OP, baseTrigger);
  assert.equal(cfg.statusCode, 200, cfg.body);
  assert.equal(cfg.json().disabledCategory, 'new');
  assert.equal((await call('POST', '/api/autonomy/triggers/alpha-lane-1/recover', tokenA, { reason: 'try new' })).statusCode, 403);

  // 2. Operator-disabled trigger (disabledCategory='operator') -> agent recover MUST return 403.
  await call('POST', '/api/autonomy/triggers/alpha-lane-1/enable', OP, { reason: 'start' });
  const opDisabled = await call('POST', '/api/autonomy/triggers/alpha-lane-1/disable', OP, { reason: 'operator paused for maintenance' });
  assert.equal(opDisabled.statusCode, 200);
  assert.equal(opDisabled.json().disabledCategory, 'operator');
  assert.equal((await call('POST', '/api/autonomy/triggers/alpha-lane-1/recover', tokenA, { reason: 'try op' })).statusCode, 403);

  // 3. Direct AutonomyTriggerStore verification for protected_path vs merge_error + legacy merge_error.
  const unitStore = new AutonomyTriggerStore(':memory:');
  await unitStore.configure('lane-p', baseTrigger);
  await unitStore.setEnabled('lane-p', false, 'Auto-merge of dlv-1 was refused: The change touches protected paths.', 'protected_path');
  await assert.rejects(() => unitStore.recoverMergeError('lane-p', 'agent', 'attempt'), /disabledCategory=protected_path/);

  await unitStore.setEnabled('lane-p', false, 'Auto-merge of dlv-2 was refused: GitHub merge failed with HTTP 405', 'merge_error');
  const recovered = await unitStore.recoverMergeError('lane-p', 'project_agent:proj-alpha:t1', 'Transient HTTP 405 cleared');
  assert.equal(recovered.enabled, true);
  assert.equal(recovered.disabledReason, null);
  assert.equal(recovered.disabledCategory, null);
  const unitEvents = await unitStore.events(20);
  assert.ok(unitEvents.some((e) => e.type === 'autonomy_trigger.recovered' && e.data.actor === 'project_agent:proj-alpha:t1'));

  // Legacy merge_error (pre-disabledCategory record in DSQL) is also recoverable; legacy protected_path is NOT.
  await unitStore.configure('lane-legacy', baseTrigger);
  // Simulate legacy disabledReason without disabledCategory via setEnabled then checking recover behavior.
  const storeRepo = (unitStore as unknown as { repository: { transaction: (fn: (s: { docs: Map<string, Record<string, unknown>>; dirtyIds: Set<string> }) => void) => Promise<void> } }).repository;
  await storeRepo.transaction((state) => {
    const d = state.docs.get('lane-legacy')!;
    d.enabled = false;
    d.disabledCategory = undefined;
    d.disabledReason = 'Auto-merge of dlv-9 was refused: GitHub merge failed with HTTP 405: Pull Request is not mergeable';
    state.dirtyIds.add('lane-legacy');
  });
  const recoveredLegacy = await unitStore.recoverMergeError('lane-legacy', 'project_agent:proj-alpha:t1', 'legacy 405 recovery');
  assert.equal(recoveredLegacy.enabled, true);
  await unitStore.close();

  // 4. Cross-project and read-only scope rejections on HTTP route.
  assert.equal((await call('POST', '/api/autonomy/triggers/alpha-lane-1/recover', tokenB, { reason: 'cross-project' })).statusCode, 404);
  assert.equal((await call('POST', '/api/autonomy/triggers/alpha-lane-1/recover', readOnlyTokenA, { reason: 'read-only' })).statusCode, 403);

  // 5. End-to-end HTTP 200 recovery via stopForRefusedMerge (merge_error) vs HTTP 403 (protected_path).
  let capturedDispatcher: AutonomyDispatcher | undefined;
  const app2 = buildApp({
    operatorToken: OP,
    workerToken: WK,
    autonomy: {
      dispatcherFactory: (triggers, delivery, _orch, projects) => {
        capturedDispatcher = new AutonomyDispatcher({
          triggers,
          delivery,
          projects,
          primaryRegion: 'ap-northeast-2',
          prepare: async () => { throw new Error('unused'); },
          uploadAcceptance: async () => undefined,
          dispatchWorker: async () => undefined,
        });
        return capturedDispatcher;
      },
    },
  });
  t.after(() => app2.close());
  const call2 = (method: 'GET' | 'POST' | 'PUT', url: string, token: string, payload?: unknown) =>
    app2.inject({
      method,
      url,
      headers: { authorization: `Bearer ${token}` },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
  await call2('POST', '/api/projects', OP, {
    id: 'proj-alpha',
    name: 'Project Alpha',
    template: 'model-factory',
    delivery: { repositories: [REPO], autoMergeRepositories: [REPO] },
  });
  const t2 = ((await call2('POST', '/api/projects/proj-alpha/tokens', OP, { label: 'meta-supervisor' })).json() as { token: string }).token;
  await call2('PUT', '/api/autonomy/triggers/alpha-lane-1', OP, baseTrigger);
  await call2('POST', '/api/autonomy/triggers/alpha-lane-1/enable', OP, { reason: 'enable' });
  const fakeTask = { id: 'dlv-merge-err-1', delivery: { repository: REPO, branchPrefix: 'agent/lane/alpha/' } } as never;

  // Protected path refusal -> HTTP 403 on recover.
  await capturedDispatcher!.stopForRefusedMerge(fakeTask, 'The change touches protected paths.');
  const refusedProtected = await call2('POST', '/api/autonomy/triggers/alpha-lane-1/recover', t2, { reason: 'should fail' });
  assert.equal(refusedProtected.statusCode, 403, refusedProtected.body);

  // Re-enable by operator, then simulate non-protected merge_error -> HTTP 200 on agent recover!
  await call2('POST', '/api/autonomy/triggers/alpha-lane-1/enable', OP, { reason: 'operator re-enable' });
  await capturedDispatcher!.stopForRefusedMerge(fakeTask, 'GitHub merge failed with HTTP 405');
  const recoveredHttp = await call2('POST', '/api/autonomy/triggers/alpha-lane-1/recover', t2, { reason: 'transient merge error cleared' });
  assert.equal(recoveredHttp.statusCode, 200, recoveredHttp.body);
  assert.equal(recoveredHttp.json().enabled, true);
  assert.equal(recoveredHttp.json().disabledCategory, null);
});
