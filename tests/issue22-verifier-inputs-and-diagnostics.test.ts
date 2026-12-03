import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { buildApp } from '../apps/control-plane/src/app.js';
import {
  ComputeOrchestrator,
  composeComputeUserData,
  sanitizeDiagnosticsLog,
} from '../apps/control-plane/src/compute-orchestrator.js';
import {
  decodeComputeReleaseVerificationSpec,
  runComputeReleaseVerification,
} from '../apps/worker/src/aws-compute-verifier-runtime.js';
import { createPinnedGitBundle, restoreFromGitBundle } from '../packages/adapters/src/git-bundle.js';
import type { S3ObjectPort } from '../packages/adapters/src/aws-s3-artifacts.js';
import { planAgentCredentials } from '../packages/core/src/agent-credential-purposes.js';
import { ComputeStore, computeArtifactManifestDigest, computeInputsDigest } from '../packages/core/src/compute.js';

const execFileAsync = promisify(execFile);
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

const OP = 'op-issue22-test-token-1234567890abcdef';
const WK = 'wk-issue22-test-token-1234567890abcdef';
const opHeaders = { authorization: `Bearer ${OP}` };

function makeMemoryS3(initial: Record<string, string | Uint8Array> = {}): S3ObjectPort & { store: Map<string, Uint8Array> } {
  const store = new Map<string, Uint8Array>(
    Object.entries(initial).map(([k, v]) => [k, typeof v === 'string' ? new TextEncoder().encode(v) : v]),
  );
  return {
    store,
    async putObject(key, body) {
      const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
      store.set(key, bytes);
      return {
        bucket: 'test-bucket',
        key,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        sizeBytes: bytes.byteLength,
      };
    },
    async getObject(key, expectedSha256) {
      const bytes = store.get(key);
      if (!bytes) throw new Error(`NoSuchKey: ${key}`);
      if (expectedSha256) {
        const actual = createHash('sha256').update(bytes).digest('hex');
        if (actual !== expectedSha256.toLowerCase()) throw new Error(`SHA-256 mismatch for ${key}`);
      }
      return bytes;
    },
    async headObject(key) {
      const bytes = store.get(key);
      if (!bytes) throw new Error(`NoSuchKey: ${key}`);
      return { contentLength: bytes.byteLength };
    },
    async copyObject(sourceKey, destinationKey) {
      const bytes = store.get(sourceKey);
      if (!bytes) throw new Error(`NoSuchKey: ${sourceKey}`);
      store.set(destinationKey, new Uint8Array(bytes));
    },
  };
}

test('issue #22.1: restoreFromGitBundle exposes both refs/hivemind/base and refs/remotes/origin/main at verified baseCommit', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hivemind-issue22-git-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const srcRepo = join(root, 'src');
  const restoreDir = join(root, 'restored');
  const bundlePath = join(root, 'pinned.bundle');

  await execFileAsync('git', ['init', '-b', 'main', srcRepo]);
  await execFileAsync('git', ['-C', srcRepo, 'config', 'user.email', 'test@example.com']);
  await execFileAsync('git', ['-C', srcRepo, 'config', 'user.name', 'Test']);
  await writeFile(join(srcRepo, 'README.md'), 'hello\n');
  await execFileAsync('git', ['-C', srcRepo, 'add', 'README.md']);
  await execFileAsync('git', ['-C', srcRepo, 'commit', '-m', 'init']);
  const head = (await execFileAsync('git', ['-C', srcRepo, 'rev-parse', 'HEAD'])).stdout.trim();

  const manifest = await createPinnedGitBundle(srcRepo, head, bundlePath, AbortSignal.timeout(10_000));
  await restoreFromGitBundle(bundlePath, manifest.bundleSha256, head, restoreDir, AbortSignal.timeout(10_000));

  const baseRef = (await execFileAsync('git', ['-C', restoreDir, 'rev-parse', 'refs/hivemind/base'])).stdout.trim();
  const originMain = (await execFileAsync('git', ['-C', restoreDir, 'rev-parse', 'refs/remotes/origin/main'])).stdout.trim();
  assert.equal(baseRef, head);
  assert.equal(originMain, head);
  await execFileAsync('git', ['-C', restoreDir, 'merge-base', '--is-ancestor', 'HEAD', 'refs/remotes/origin/main']);
});

test('issue #22.2: verifierInputs is pinned in fingerprint, hidden from training userData, scoped via IAM purposes, and verified only by independent verifier', async (t) => {
  // 1) Credential purposes for verifier-inputs-upload target verifier-inputs/ prefix only
  const catalog = {
    enabledPurposes: ['model-verifier-inputs-upload', 'project-verifier-inputs-upload'] as const,
    artifactsBucket: 'hivemind-test-artifacts',
    artifactsKmsKeyArn: 'arn:aws:kms:ap-northeast-2:123456789012:key/12345678-1234-1234-1234-123456789012',
    allowedRegions: ['us-east-2'],
  };
  const modelPlan = planAgentCredentials(catalog, { purpose: 'model-verifier-inputs-upload', workloadId: 'abc-recipe-qor' });
  assert.equal(modelPlan.target.s3Prefix, 'models/abc-recipe-qor/verifier-inputs/');
  assert.match(modelPlan.policy, /models\/abc-recipe-qor\/verifier-inputs\/\*/);

  const projPlan = planAgentCredentials(
    catalog,
    { purpose: 'project-verifier-inputs-upload', projectId: 'smf', workloadId: 'abc-recipe-qor' },
    {
      projectId: 'smf',
      allowedPrefixes: ['projects/smf/', 'models/'],
      allowedRegions: ['us-east-2'],
      allowedPurposes: ['project-verifier-inputs-upload', 'model-verifier-inputs-upload'],
    },
  );
  assert.equal(projPlan.target.s3Prefix, 'projects/smf/abc-recipe-qor/verifier-inputs/');

  // 2) ComputeStore rejects verifierInputs under inputs/ (anti-leak boundary)
  const store = new ComputeStore(':memory:');
  t.after(() => store.close());

  const trainData = 'train-row-1\n';
  const answerKey = '{"expected": 42}\n';
  const checkScript = 'process.exit(0);\n';

  const baseSpec = {
    title: 'ABC Recipe QoR',
    workloadId: 'abc-recipe-qor',
    repository: 'roboco-io/silicon-model-factory',
    baseCommit: 'a'.repeat(40),
    compute: {
      region: 'us-east-2',
      instanceType: 'g6e.xlarge',
      amiId: 'ami-0123456789abcdef0',
      maxLifetimeMs: 3_600_000,
      maxHourlyPriceUsd: 1.5,
      maxTotalCostMicros: 5_000_000,
      s3ArtifactPrefix: 'models/abc-recipe-qor/runs/r1',
      userDataScript: '#!/bin/bash\necho training\n',
      inputs: {
        s3Prefix: 'models/abc-recipe-qor/inputs/v1',
        files: [{ path: 'training/train.csv', sha256: sha256(trainData), sizeBytes: Buffer.byteLength(trainData) }],
      },
      verifierInputs: {
        s3Prefix: 'models/abc-recipe-qor/verifier-inputs/v1',
        files: [
          { path: 'verifier/answers.json', sha256: sha256(answerKey), sizeBytes: Buffer.byteLength(answerKey) },
          { path: 'verifier/check.mjs', sha256: sha256(checkScript), sizeBytes: Buffer.byteLength(checkScript) },
        ],
      },
    },
    releasePolicy: {
      mode: 's3_artifact_only' as const,
      visibility: 'private' as const,
      releaseCheckCommand: ['node', 'verifier/check.mjs'],
    },
  };

  await assert.rejects(
    () =>
      store.create({
        ...baseSpec,
        compute: {
          ...baseSpec.compute,
          verifierInputs: {
            ...baseSpec.compute.verifierInputs,
            s3Prefix: 'models/abc-recipe-qor/inputs/leaked',
          },
        },
      }),
    /compute\.verifierInputs\.s3Prefix must start with/,
  );

  const jobWithVerifierInputs = await store.create(baseSpec);
  const jobWithoutVerifierInputs = await store.create({
    ...baseSpec,
    compute: { ...baseSpec.compute, verifierInputs: undefined },
  });
  assert.notEqual(
    jobWithVerifierInputs.approvalFingerprint,
    jobWithoutVerifierInputs.approvalFingerprint,
    'verifierInputs digest must be pinned in approvalFingerprint',
  );
  assert.equal(
    jobWithVerifierInputs.compute.verifierInputs?.digest,
    computeInputsDigest(baseSpec.compute.verifierInputs.s3Prefix, baseSpec.compute.verifierInputs.files),
  );

  // 3) Training EC2 userData MUST NEVER receive verifierInputs prefix or manifest
  const userData = composeComputeUserData(jobWithVerifierInputs, {
    artifactsBucket: 'test-bucket',
    artifactsRegion: 'ap-northeast-2',
    stagingRoleId: 'AROA1234567890ABCDEF',
  })!;
  assert.match(userData, /HIVEMIND_INPUTS_PREFIX/);
  assert.doesNotMatch(userData, /verifier-inputs/);
  assert.doesNotMatch(userData, /HIVEMIND_VERIFIER_INPUTS/);

  // 4) Independent verifier verifies SHA-256 of verifierInputs and passes HIVEMIND_VERIFIER_INPUTS_DIR
  const modelWeights = 'weights-bytes';
  const artifactFiles = [{ path: 'model.bin', sha256: sha256(modelWeights), sizeBytes: Buffer.byteLength(modelWeights) }];
  const manifestDigest = computeArtifactManifestDigest(artifactFiles);
  const receipt = {
    version: 1 as const,
    jobId: jobWithVerifierInputs.id,
    s3Bucket: 'test-bucket',
    s3Prefix: 'models/abc-recipe-qor/runs/r1',
    manifestDigest,
    files: artifactFiles,
    recordedAt: '2026-12-02T00:00:00Z',
  };
  const s3 = makeMemoryS3({
    'models/abc-recipe-qor/runs/r1/receipt.json': JSON.stringify(receipt),
    'models/abc-recipe-qor/runs/r1/model.bin': modelWeights,
    'models/abc-recipe-qor/inputs/v1/training/train.csv': trainData,
    'models/abc-recipe-qor/verifier-inputs/v1/verifier/answers.json': answerKey,
    'models/abc-recipe-qor/verifier-inputs/v1/verifier/check.mjs': checkScript,
  });

  let dispatchedSpecB64 = '';
  const orchestrator = new ComputeOrchestrator({
    store,
    s3,
    ec2: {
      async launchSpotInstance() {
        throw new Error('not called');
      },
      async describeInstance() {
        throw new Error('not called');
      },
      async terminateInstance() {
        throw new Error('not called');
      },
      async sweepExpiredSpotInstances() {
        return { region: 'us-east-2', checkedCount: 0, terminated: [] };
      },
    },
    verifierLauncher: {
      async launchModelReleaseVerifier({ specBase64 }) {
        dispatchedSpecB64 = specBase64 ?? '';
        return { taskArn: 'arn:aws:ecs:ap-northeast-2:123456789012:task/verifier-1' };
      },
    },
  });

  await store.approveLaunch(jobWithVerifierInputs.id, jobWithVerifierInputs.approvalFingerprint, 'approved');
  await store.recordInstanceLaunched(jobWithVerifierInputs.id, {
    region: 'us-east-2',
    availabilityZone: 'us-east-2a',
    instanceId: 'i-0abc1234567890def',
    instanceType: 'g6e.xlarge',
    amiId: 'ami-0123456789abcdef0',
    expiresAt: '2026-12-02T01:00:00Z',
    nextWakeAt: '2026-12-02T00:05:00Z',
  });
  await store.recordArtifactReceipt(jobWithVerifierInputs.id, receipt);
  await orchestrator.dispatchReleaseVerifier(jobWithVerifierInputs.id);
  assert.ok(dispatchedSpecB64.length > 0);

  const decoded = decodeComputeReleaseVerificationSpec(dispatchedSpecB64);
  assert.equal(decoded.verifierInputs?.s3Prefix, 'models/abc-recipe-qor/verifier-inputs/v1');
  assert.equal(decoded.verifierInputs?.files.length, 2);

  let observedVerifierAnswers = '';
  const attestation = await runComputeReleaseVerification({
    ...decoded,
    s3,
    async runCheck(_cmd, opts) {
      assert.ok(opts.env.HIVEMIND_VERIFIER_INPUTS_DIR, 'HIVEMIND_VERIFIER_INPUTS_DIR must be injected');
      observedVerifierAnswers = await readFile(join(opts.env.HIVEMIND_VERIFIER_INPUTS_DIR!, 'verifier/answers.json'), 'utf8');
      return { command: _cmd, status: 'passed', exitCode: 0, durationMs: 10, stdout: '{"score":0.95}\n', stderr: '', truncated: false };
    },
  });
  assert.equal(observedVerifierAnswers, answerKey);
  assert.equal(attestation.releaseCheckPassed, true);
  assert.equal(attestation.metrics.pinnedVerifierInputFileCount, 2);
  assert.equal(attestation.metrics.score, 0.95);
});

test('issue #22.3: GET /api/compute/jobs/:id/diagnostics reads staging log, redacts secrets, enforces project isolation, and reports missing logs explicitly', async (t) => {
  const roleId = 'AROA1234567890ABCDEF';
  const instanceId = 'i-0fa11ed1234567890';
  const rawLog = [
    '2026-12-02T00:00:01Z boot: starting training script',
    'Authorization: Bearer super_secret_token_999999999',
    'AWS_SECRET_ACCESS_KEY=my_secret_aws_key_123456',
    'HF_TOKEN=hf_abcdefghijklmnopqrstuvwxyz1234',
    'fatal error: An error occurred (AccessDenied) when calling the ListObjectsV2 operation',
    '2026-12-02T00:00:12Z exiting with status 1',
  ].join('\n');

  assert.doesNotMatch(sanitizeDiagnosticsLog(rawLog), /super_secret_token|my_secret_aws_key|hf_abcdef/);

  const s3 = makeMemoryS3({
    [`staging/${roleId}:${instanceId}/diagnostics/instance.log`]: rawLog,
  });

  const app = buildApp({
    operatorToken: OP,
    workerToken: WK,
    computeOrchestratorFactory: (computeStore, projectStore) =>
      new ComputeOrchestrator({
        store: computeStore,
        projects: projectStore,
        s3,
        trainingRoleId: roleId,
        ec2: {
          async launchSpotInstance() {
            return { instanceId, region: 'us-east-2', availabilityZone: 'us-east-2a', instanceType: 'g6e.xlarge', amiId: 'ami-0123456789abcdef0', state: 'running' as const };
          },
          async describeInstance() {
            return { instanceId, region: 'us-east-2', availabilityZone: 'us-east-2a', state: 'terminated' as const, launchTime: null, stateReason: 'Client.InstanceInitiatedShutdown', tags: {} };
          },
          async terminateInstance() {
            return { instanceId, region: 'us-east-2', availabilityZone: 'us-east-2a', state: 'terminated' as const, launchTime: null, stateReason: null, tags: {} };
          },
          async sweepExpiredSpotInstances() {
            return { region: 'us-east-2', checkedCount: 0, terminated: [] };
          },
        },
      }),
  });
  t.after(() => app.close());

  await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: opHeaders,
    payload: {
      id: 'smf',
      name: 'SMF',
      template: 'model-factory',
      delivery: { repositories: ['roboco-io/silicon-model-factory'] },
      compute: { allowedRegions: ['us-east-2'], s3ArtifactPrefixes: ['projects/smf/', 'models/'] },
    },
  });
  await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: opHeaders,
    payload: { id: 'other', name: 'Other', template: 'generic' },
  });

  const smfTok = (await app.inject({ method: 'POST', url: '/api/projects/smf/tokens', headers: opHeaders, payload: { label: 'smf' } })).json().token as string;
  const otherTok = (await app.inject({ method: 'POST', url: '/api/projects/other/tokens', headers: opHeaders, payload: { label: 'other' } })).json().token as string;

  const created = (
    await app.inject({
      method: 'POST',
      url: '/api/compute/jobs',
      headers: { authorization: `Bearer ${smfTok}` },
      payload: {
        projectId: 'smf',
        title: 'Failing training run',
        workloadId: 'drc-violation-tagging',
        repository: 'roboco-io/silicon-model-factory',
        baseCommit: 'b'.repeat(40),
        compute: {
          region: 'us-east-2',
          instanceType: 'g6e.xlarge',
          amiId: 'ami-0123456789abcdef0',
          maxLifetimeMs: 3_600_000,
          maxHourlyPriceUsd: 1.5,
          maxTotalCostMicros: 5_000_000,
          s3ArtifactPrefix: 'models/drc-violation-tagging/runs/r1',
        },
        releasePolicy: { mode: 's3_artifact_only', visibility: 'private', releaseCheckCommand: ['true'] },
      },
    })
  ).json();

  // Approve & launch so instanceId is recorded, then wake so it fails without receipt
  await app.inject({
    method: 'POST',
    url: `/api/compute/jobs/${created.id}/approve`,
    headers: opHeaders,
    payload: { approvalFingerprint: created.approvalFingerprint, reason: 'go' },
  });
  await app.inject({ method: 'POST', url: `/api/compute/jobs/${created.id}/wake`, headers: opHeaders, payload: {} });

  // Project token reads sanitized diagnostics from staging prefix
  const diagRes = await app.inject({
    method: 'GET',
    url: `/api/compute/jobs/${created.id}/diagnostics`,
    headers: { authorization: `Bearer ${smfTok}` },
  });
  assert.equal(diagRes.statusCode, 200);
  const diag = diagRes.json();
  assert.equal(diag.status, 'failed');
  assert.equal(diag.instanceLog.available, true);
  assert.equal(diag.instanceLog.source, 'staging');
  assert.match(diag.instanceLog.firstErrorLine, /AccessDenied/);
  assert.doesNotMatch(diag.instanceLog.content, /super_secret_token|my_secret_aws_key|hf_abcdef/);
  assert.match(diag.instanceLog.content, /\[REDACTED\]/);

  // Cross-project token gets 404
  const crossRes = await app.inject({
    method: 'GET',
    url: `/api/compute/jobs/${created.id}/diagnostics`,
    headers: { authorization: `Bearer ${otherTok}` },
  });
  assert.equal(crossRes.statusCode, 404);

  // When staging log is removed, returns available: false explicitly with checkedPaths
  s3.store.clear();
  const missingRes = await app.inject({
    method: 'GET',
    url: `/api/compute/jobs/${created.id}/diagnostics`,
    headers: { authorization: `Bearer ${smfTok}` },
  });
  assert.equal(missingRes.statusCode, 200);
  assert.equal(missingRes.json().instanceLog.available, false);
  assert.equal(missingRes.json().instanceLog.checkedPaths.length, 2);
});
