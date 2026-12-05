import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ComputeOrchestrator,
  composeComputeUserData,
  stagingPrefixBase,
} from '../apps/control-plane/src/compute-orchestrator.js';
import { createAwsS3ArtifactsPort, type S3ObjectPort } from '../packages/adapters/src/aws-s3-artifacts.js';
import type { Ec2SpotTrainerPort } from '../packages/adapters/src/aws-ec2-spot-trainer.js';
import type { CreateComputeJob, ComputeArtifactReceipt } from '../packages/contracts/src/compute.js';
import { ComputeStore, computeArtifactManifestDigest } from '../packages/core/src/compute.js';

const ROLE_ID = 'AROAEXAMPLEROLEID0001';
const PREFIX = 'models/smf-tiny-v1/runs/run-staging';
const INSTANCE = 'i-0123456789abcdef0';
const STAGING = `staging/${ROLE_ID}:${INSTANCE}`;

function jobInput(): CreateComputeJob {
  return {
    title: 'Staging',
    workloadId: 'smf-tiny-v1',
    repository: 'roboco-io/silicon-model-factory',
    baseCommit: 'a'.repeat(40),
    compute: {
      region: 'us-east-2',
      instanceType: 'g4dn.xlarge',
      amiId: 'ami-0123456789abcdef0',
      maxLifetimeMs: 3_600_000,
      maxHourlyPriceUsd: 0.4,
      maxTotalCostMicros: 400_000,
      s3ArtifactPrefix: PREFIX,
      userDataScript: '#!/bin/bash\necho train\n',
    },
    releasePolicy: { mode: 's3_artifact_only', visibility: 'private', releaseCheckCommand: ['node', 'tools/release-check.mjs'] },
  };
}

test('with a staging role the bootstrap writes to staging/<role id>:<instance id> and keeps the job prefix aside', async () => {
  const store = new ComputeStore(':memory:', { globalBudgetCapMicros: 1_000_000 });
  const job = await store.create(jobInput());
  const script = composeComputeUserData(job, { artifactsBucket: 'b-bucket', stagingRoleId: ROLE_ID })!;
  assert.match(script, /^#!\/bin\/bash\n# --- HIVEMIND pinned job metadata/);
  assert.match(script, new RegExp(`export HIVEMIND_JOB_ARTIFACT_PREFIX='${PREFIX}'`));
  assert.match(script, /X-aws-ec2-metadata-token-ttl-seconds: 60/);
  assert.match(script, /export HIVEMIND_ARTIFACT_PREFIX="staging\/AROAEXAMPLEROLEID0001:\$HIVEMIND_INSTANCE_ID"/);
  assert.doesNotMatch(script, new RegExp(`export HIVEMIND_ARTIFACT_PREFIX='${PREFIX}'`));
  assert.ok(script.indexOf('unset HIVEMIND_IMDS_TOKEN') < script.indexOf('echo train'));
  assert.throws(() => composeComputeUserData(job, { stagingRoleId: "AROA'; rm -rf /" }), /Invalid compute instance role ID/);
  // Without a staging role the old behaviour stays.
  assert.match(composeComputeUserData(job, {})!, new RegExp(`export HIVEMIND_ARTIFACT_PREFIX='${PREFIX}'`));
  assert.equal(stagingPrefixBase(ROLE_ID), `staging/${ROLE_ID}:`);
});

function memoryS3(objects: Map<string, Uint8Array>) {
  const copies: [string, string][] = [];
  const port: S3ObjectPort = {
    async putObject(key, body) {
      objects.set(key, body);
      return { sha256: '' };
    },
    async getObject(key) {
      const value = objects.get(key);
      if (!value) throw new Error(`NoSuchKey: ${key}`);
      return value;
    },
    async headObject(key) {
      const value = objects.get(key);
      if (!value) throw new Error(`S3 HEAD ${key} failed with HTTP 404`);
      return { contentLength: value.byteLength };
    },
    async copyObject(source, destination) {
      const value = objects.get(source);
      if (!value) throw new Error(`S3 copy ${source} failed`);
      copies.push([source, destination]);
      objects.set(destination, value);
    },
  };
  return { port, copies };
}

function ec2(state: { value: 'running' | 'stopped' }): Ec2SpotTrainerPort {
  return {
    async launchSpotInstance(input) {
      return { region: input.region, availabilityZone: 'us-east-2a', instanceId: INSTANCE, instanceType: input.instanceType, amiId: input.amiId, state: 'pending' };
    },
    async describeInstance(region, instanceId) {
      return { region, instanceId, state: state.value, availabilityZone: 'us-east-2a', launchTime: null, stateReason: null, tags: {} };
    },
    async terminateInstance(_r, instanceId) {
      return { instanceId, state: 'terminated' };
    },
    async sweepExpiredSpotInstances(region) {
      return { region, checkedCount: 0, terminated: [] };
    },
  };
}

function receiptFor(jobId: string, prefix: string, body: Uint8Array): ComputeArtifactReceipt {
  const files = [{ path: 'model/weights.bin', sha256: 'e'.repeat(64), sizeBytes: body.byteLength }];
  return { version: 1, jobId, s3Bucket: 'b-bucket', s3Prefix: prefix, manifestDigest: computeArtifactManifestDigest(files), files, recordedAt: '2026-11-27T10:00:00Z' };
}

async function launched(objects: Map<string, Uint8Array>) {
  const store = new ComputeStore(':memory:', { globalBudgetCapMicros: 1_000_000 });
  const s3 = memoryS3(objects);
  const state = { value: 'running' as 'running' | 'stopped' };
  const orchestrator = new ComputeOrchestrator({ store, ec2: ec2(state), s3: s3.port, trainingRoleId: ROLE_ID, artifactsBucket: 'b-bucket' });
  const job = await store.create(jobInput());
  const running = await orchestrator.approveAndLaunch(job.id, job.approvalFingerprint, 'ok');
  assert.equal(running.status, 'running');
  return { store, orchestrator, job: running, copies: s3.copies, state };
}

test('the Control Plane copies a staged receipt from the instance folder to the job prefix and records it', async () => {
  const objects = new Map<string, Uint8Array>();
  const { orchestrator, job, copies } = await launched(objects);
  const weights = new Uint8Array([1, 2, 3, 4]);
  objects.set(`${STAGING}/model/weights.bin`, weights);
  objects.set(`${STAGING}/receipt.json`, new TextEncoder().encode(JSON.stringify(receiptFor(job.id, STAGING, weights))));

  const woken = await orchestrator.wakeJob(job.id);
  assert.equal(woken.status, 'evaluating');
  assert.equal(woken.receipt?.s3Prefix, PREFIX);
  assert.deepEqual(copies, [[`${STAGING}/model/weights.bin`, `${PREFIX}/model/weights.bin`]]);
  const promoted = JSON.parse(new TextDecoder().decode(objects.get(`${PREFIX}/receipt.json`)!)) as ComputeArtifactReceipt;
  assert.equal(promoted.s3Prefix, PREFIX);
});

test('a receipt in another instance folder, for another job, or naming another prefix is ignored', async () => {
  for (const variant of ['other-instance', 'other-job', 'other-prefix'] as const) {
    const objects = new Map<string, Uint8Array>();
    const { orchestrator, job, copies } = await launched(objects);
    const weights = new Uint8Array([9]);
    const folder = variant === 'other-instance' ? `staging/${ROLE_ID}:i-0fffffffffffffff0` : STAGING;
    const receipt = receiptFor(variant === 'other-job' ? 'mf-00000000-0000-0000-0000-000000000000' : job.id, variant === 'other-prefix' ? 'models/x/runs/y' : folder, weights);
    objects.set(`${folder}/model/weights.bin`, weights);
    objects.set(`${folder}/receipt.json`, new TextEncoder().encode(JSON.stringify(receipt)));
    const woken = await orchestrator.wakeJob(job.id);
    assert.equal(woken.status, 'running', variant);
    assert.equal(woken.receipt, null, variant);
    assert.equal(copies.length, 0, variant);
  }
});

test('a job launched before staging still finds its receipt at the job prefix', async () => {
  const objects = new Map<string, Uint8Array>();
  const { orchestrator, job, copies } = await launched(objects);
  const weights = new Uint8Array([7, 7]);
  objects.set(`${PREFIX}/model/weights.bin`, weights);
  objects.set(`${PREFIX}/receipt.json`, new TextEncoder().encode(JSON.stringify(receiptFor(job.id, PREFIX, weights))));
  const woken = await orchestrator.wakeJob(job.id);
  assert.equal(woken.status, 'evaluating');
  assert.equal(copies.length, 0);
});

test('S3 CopyObject is signed with x-amz-copy-source and fails on an error body even with HTTP 200', async () => {
  const seen: Record<string, string>[] = [];
  let body = '<CopyObjectResult><ETag>"x"</ETag></CopyObjectResult>';
  const port = createAwsS3ArtifactsPort({
    region: 'ap-northeast-2',
    bucket: 'b-bucket',
    credentials: () => ({ accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 's'.repeat(40) }),
    fetchImpl: async (_url, init) => {
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
      seen.push(headers);
      return new Response(body, { status: 200 });
    },
  });
  await port.copyObject!(`${STAGING}/model/weights.bin`, `${PREFIX}/model/weights.bin`);
  assert.equal(seen[0]!['x-amz-copy-source'], `/b-bucket/staging/${ROLE_ID}%3A${INSTANCE}/model/weights.bin`);
  assert.equal(seen[0]!['x-amz-checksum-sha256'], undefined);
  assert.match(seen[0]!.authorization!, /SignedHeaders=[^,]*x-amz-copy-source/);
  body = '<Error><Code>InternalError</Code></Error>';
  await assert.rejects(port.copyObject!('a/b', 'c/d'), /S3 copy a\/b -> c\/d failed/);
});

test('#26: AbortError/timeout during staging copy defers without permanent failure and resumes skipping already-copied files', async () => {
  let nowMs = Date.parse('2026-12-04T00:00:00Z');
  const objects = new Map<string, Uint8Array>();
  const copyCalls: string[] = [];
  let failOnModel = true;

  const port: S3ObjectPort = {
    async putObject(key, body) {
      objects.set(key, body);
      return { sha256: '' };
    },
    async getObject(key) {
      const value = objects.get(key);
      if (!value) throw new Error(`S3 GET ${key} failed with HTTP 404`);
      return value;
    },
    async headObject(key) {
      const value = objects.get(key);
      if (!value) throw new Error(`S3 HEAD ${key} failed with HTTP 404`);
      return { contentLength: value.byteLength };
    },
    async copyObject(source, destination) {
      copyCalls.push(destination);
      if (failOnModel && destination.endsWith('/model.safetensors')) {
        const err = new Error('The operation was aborted due to timeout');
        err.name = 'TimeoutError';
        throw err;
      }
      const value = objects.get(source);
      if (!value) throw new Error(`S3 copy ${source} failed`);
      objects.set(destination, value);
    },
  };

  const state = { value: 'running' as 'running' | 'stopped' };
  const store = new ComputeStore(':memory:', { globalBudgetCapMicros: 1_000_000, now: () => nowMs });
  const orchestrator = new ComputeOrchestrator({
    store,
    ec2: ec2(state),
    s3: port,
    trainingRoleId: ROLE_ID,
    artifactsBucket: 'b-bucket',
    stagingCopyConcurrency: 1,
    now: () => nowMs,
  });

  const created = await store.create(jobInput());
  const running = await orchestrator.approveAndLaunch(created.id, created.approvalFingerprint, 'ok');
  const f1 = new Uint8Array([1, 2, 3]);
  const f2 = new Uint8Array([4, 5, 6, 7, 8]);
  const f3 = new Uint8Array([9, 10]);
  objects.set(`${STAGING}/README.md`, f1);
  objects.set(`${STAGING}/model.safetensors`, f2);
  objects.set(`${STAGING}/eval.json`, f3);
  const files = [
    { path: 'README.md', sha256: 'a'.repeat(64), sizeBytes: f1.byteLength },
    { path: 'model.safetensors', sha256: 'b'.repeat(64), sizeBytes: f2.byteLength },
    { path: 'eval.json', sha256: 'c'.repeat(64), sizeBytes: f3.byteLength },
  ];
  const stagedReceipt: ComputeArtifactReceipt = {
    version: 1,
    jobId: running.id,
    s3Bucket: 'b-bucket',
    s3Prefix: STAGING,
    manifestDigest: computeArtifactManifestDigest(files),
    files,
    recordedAt: '2026-12-04T00:05:00Z',
  };
  objects.set(`${STAGING}/receipt.json`, new TextEncoder().encode(JSON.stringify(stagedReceipt)));

  // Instance finishes and shuts down, then first wake times out mid-copy on model.safetensors.
  nowMs += 60_000;
  state.value = 'stopped';
  const firstWake = await orchestrator.wakeJob(running.id);
  assert.equal(firstWake.status, 'running', 'must NOT falsely mark job as permanently failed on copy timeout');
  assert.equal(firstWake.failureReason, null);
  assert.ok(firstWake.cost.settledMicros !== null, 'ended instance cost is still settled');
  assert.ok(firstWake.nextWakeAt !== null, 'retry wake must be scheduled');
  assert.ok(firstWake.diagnostics.some((d) => /Staging artifact promotion deferred \(attempt 1\/5/.test(d)));
  assert.deepEqual(copyCalls, [`${PREFIX}/README.md`, `${PREFIX}/model.safetensors`]);

  // 15 seconds later, wakeDueJobs picks it up, skips already-copied README.md, copies remaining files, and promotes receipt!
  failOnModel = false;
  nowMs += 20_000;
  const due = await orchestrator.wakeDueJobs();
  assert.equal(due.woken.length, 1);
  assert.equal(due.woken[0]!.status, 'evaluating');
  assert.equal(due.woken[0]!.receipt?.s3Prefix, PREFIX);
  // README.md was already copied with matching sizeBytes, so only model.safetensors and eval.json were copied on retry.
  assert.deepEqual(copyCalls, [
    `${PREFIX}/README.md`,
    `${PREFIX}/model.safetensors`,
    `${PREFIX}/model.safetensors`,
    `${PREFIX}/eval.json`,
  ]);
  await store.close();
});

test('#26: staging promotion runs CopyObject with bounded concurrency (4) and fails honestly after 5 consecutive defers', async () => {
  let nowMs = Date.parse('2026-12-04T01:00:00Z');
  const objects = new Map<string, Uint8Array>();
  let inFlight = 0;
  let maxInFlight = 0;

  const port: S3ObjectPort = {
    async putObject(key, body) {
      objects.set(key, body);
      return { sha256: '' };
    },
    async getObject(key) {
      const value = objects.get(key);
      if (!value) throw new Error(`S3 GET ${key} failed with HTTP 404`);
      return value;
    },
    async headObject(key) {
      const value = objects.get(key);
      if (!value) throw new Error(`S3 HEAD ${key} failed with HTTP 404`);
      return { contentLength: value.byteLength };
    },
    async copyObject(source, destination) {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight -= 1;
      const value = objects.get(source);
      if (!value) throw new Error(`S3 copy ${source} failed`);
      objects.set(destination, value);
    },
  };

  const state = { value: 'stopped' as 'running' | 'stopped' };
  const store = new ComputeStore(':memory:', { globalBudgetCapMicros: 1_000_000, now: () => nowMs });
  const orchestrator = new ComputeOrchestrator({
    store,
    ec2: ec2(state),
    s3: port,
    trainingRoleId: ROLE_ID,
    artifactsBucket: 'b-bucket',
    stagingCopyConcurrency: 4,
    now: () => nowMs,
  });

  const created = await store.create(jobInput());
  const running = await orchestrator.approveAndLaunch(created.id, created.approvalFingerprint, 'ok');
  const files = Array.from({ length: 8 }, (_, i) => {
    const bytes = new Uint8Array([i + 1, i + 2]);
    const path = `shard-${i}.bin`;
    objects.set(`${STAGING}/${path}`, bytes);
    return { path, sha256: String(i).repeat(64), sizeBytes: bytes.byteLength };
  });
  objects.set(
    `${STAGING}/receipt.json`,
    new TextEncoder().encode(
      JSON.stringify({
        version: 1,
        jobId: running.id,
        s3Bucket: 'b-bucket',
        s3Prefix: STAGING,
        manifestDigest: computeArtifactManifestDigest(files),
        files,
        recordedAt: '2026-12-04T01:02:00Z',
      }),
    ),
  );

  const promoted = await orchestrator.wakeJob(running.id);
  assert.equal(promoted.status, 'evaluating');
  assert.equal(maxInFlight, 4, 'copyObject should run at bounded concurrency 4');
  await store.close();

  // Persistent copy errors eventually fail after 5 deferred attempts with an honest promotion failure reason.
  const objects2 = new Map<string, Uint8Array>();
  const store2 = new ComputeStore(':memory:', { globalBudgetCapMicros: 1_000_000, now: () => nowMs });
  const failingPort: S3ObjectPort = {
    ...port,
    async getObject(key) {
      const value = objects2.get(key);
      if (!value) throw new Error(`S3 GET ${key} failed with HTTP 404`);
      return value;
    },
    async headObject(key) {
      const value = objects2.get(key);
      if (!value) throw new Error(`S3 HEAD ${key} failed with HTTP 404`);
      return { contentLength: value.byteLength };
    },
    async copyObject() {
      throw new Error('S3 copy failed with HTTP 503');
    },
  };
  const orch2 = new ComputeOrchestrator({
    store: store2,
    ec2: ec2(state),
    s3: failingPort,
    trainingRoleId: ROLE_ID,
    artifactsBucket: 'b-bucket',
    now: () => nowMs,
  });
  const created2 = await store2.create(jobInput());
  const running2 = await orch2.approveAndLaunch(created2.id, created2.approvalFingerprint, 'ok');
  const w = new Uint8Array([1, 2]);
  objects2.set(`${STAGING}/model/weights.bin`, w);
  objects2.set(`${STAGING}/receipt.json`, new TextEncoder().encode(JSON.stringify(receiptFor(running2.id, STAGING, w))));

  for (let attempt = 1; attempt <= 5; attempt++) {
    nowMs += 20_000;
    const res = await orch2.wakeJob(running2.id);
    assert.equal(res.status, 'running', `attempt ${attempt} should defer`);
  }
  nowMs += 20_000;
  const finalRes = await orch2.wakeJob(running2.id);
  assert.equal(finalRes.status, 'failed');
  assert.match(finalRes.failureReason ?? '', /Staging artifact promotion failed after 5 attempts/);
  assert.doesNotMatch(finalRes.failureReason ?? '', /without S3 artifact receipt/);
  await store2.close();

  // AbortError during S3 receipt lookup defers; genuine 404 on ended instance still fails as without receipt.
  const store3 = new ComputeStore(':memory:', { globalBudgetCapMicros: 1_000_000, now: () => nowMs });
  let throwAbort = true;
  const abortPort: S3ObjectPort = {
    async putObject() { return { sha256: '' }; },
    async getObject(key) {
      if (throwAbort) {
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        throw err;
      }
      throw new Error(`S3 GET ${key} failed with HTTP 404`);
    },
  };
  const orch3 = new ComputeOrchestrator({ store: store3, ec2: ec2(state), s3: abortPort, trainingRoleId: ROLE_ID, artifactsBucket: 'b-bucket', now: () => nowMs });
  const created3 = await store3.create(jobInput());
  const running3 = await orch3.approveAndLaunch(created3.id, created3.approvalFingerprint, 'ok');
  const deferred = await orch3.wakeJob(running3.id);
  assert.equal(deferred.status, 'running', 'AbortError during receipt read must defer rather than fail');
  throwAbort = false;
  nowMs += 20_000;
  const absent = await orch3.wakeJob(running3.id);
  assert.equal(absent.status, 'failed');
  assert.match(absent.failureReason ?? '', /without S3 artifact receipt/);
  await store3.close();
});
