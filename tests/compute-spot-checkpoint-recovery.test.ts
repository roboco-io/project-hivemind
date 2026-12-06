import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ComputeOrchestrator,
  composeComputeUserData,
  sanitizeDiagnosticsLog,
} from '../apps/control-plane/src/compute-orchestrator.js';
import {
  AwsEc2SpotTrainer,
  isSpotInterruptionTermination,
  type DescribedSpotInstance,
  type Ec2SpotTrainerPort,
  type LaunchSpotInstanceInput,
} from '../packages/adapters/src/aws-ec2-spot-trainer.js';
import {
  createAwsS3ArtifactsPort,
  createPresignedS3GetUrl,
  type S3ObjectPort,
} from '../packages/adapters/src/aws-s3-artifacts.js';
import type {
  ComputeArtifactFile,
  ComputeArtifactReceipt,
  ComputeCheckpointReceipt,
  ComputeCheckpointResumeDelivery,
  ComputePromotedCheckpoint,
  CreateComputeJob,
} from '../packages/contracts/src/compute.js';
import { settleGuardTermination } from '../packages/core/src/compute-guard-settlement.js';
import {
  ComputeStore,
  computeArtifactManifestDigest,
  computeCheckpointPrefix,
} from '../packages/core/src/compute.js';

const ROLE_ID = 'AROAEXAMPLEROLEID0030';
const BUCKET = 'hivemind-test-artifacts';

function sha256Bytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function jobInput(overrides: {
  workloadId?: string;
  s3ArtifactPrefix?: string;
  maxSpotRetries?: number;
  maxLifetimeMs?: number;
  maxHourlyPriceUsd?: number;
  maxTotalCostMicros?: number;
  userDataScript?: string;
} = {}): CreateComputeJob {
  const workloadId = overrides.workloadId ?? 'smf-stdcell-v1';
  return {
    title: `Spot checkpoint test (${workloadId})`,
    workloadId,
    workloadKind: 'training',
    repository: 'roboco-io/silicon-model-factory',
    baseCommit: 'a'.repeat(40),
    compute: {
      region: 'us-east-2',
      instanceType: 'g5.xlarge',
      amiId: 'ami-0123456789abcdef0',
      maxLifetimeMs: overrides.maxLifetimeMs ?? 3_600_000,
      maxHourlyPriceUsd: overrides.maxHourlyPriceUsd ?? 0.36, // 100 micros/sec
      maxTotalCostMicros: overrides.maxTotalCostMicros ?? 500_000,
      ...(overrides.maxSpotRetries !== undefined ? { maxSpotRetries: overrides.maxSpotRetries } : {}),
      s3ArtifactPrefix: overrides.s3ArtifactPrefix ?? `models/${workloadId}/runs/run-01`,
      userDataScript: overrides.userDataScript ?? '#!/bin/bash\nset -euo pipefail\necho train\n',
    },
    releasePolicy: {
      mode: 's3_artifact_only',
      visibility: 'private',
      releaseCheckCommand: ['node', 'tools/release-check.mjs'],
    },
  };
}

function makeMemoryS3(now: () => number) {
  const objects = new Map<string, Uint8Array>();
  const copies: [string, string][] = [];
  const presignedKeys: string[] = [];

  const port: S3ObjectPort = {
    async putObject(key, body) {
      const copy = new Uint8Array(body);
      objects.set(key, copy);
      return { sha256: sha256Bytes(copy) };
    },
    async getObject(key, expectedSha256) {
      const value = objects.get(key);
      if (!value) throw new Error(`S3 GET ${key} failed with HTTP 404`);
      if (expectedSha256 && sha256Bytes(value) !== expectedSha256.toLowerCase()) {
        throw new Error(`S3 GET ${key} SHA-256 verification failed`);
      }
      return value;
    },
    async headObject(key) {
      const value = objects.get(key);
      if (!value) throw new Error(`S3 HEAD ${key} failed with HTTP 404`);
      return { contentLength: value.byteLength };
    },
    async copyObject(source, destination) {
      const value = objects.get(source);
      if (!value) throw new Error(`S3 copy ${source} -> ${destination} failed`);
      copies.push([source, destination]);
      objects.set(destination, new Uint8Array(value));
    },
    async presignGetObject(key, expiresInSeconds = 900) {
      presignedKeys.push(key);
      return createPresignedS3GetUrl({
        region: 'ap-northeast-2',
        bucket: BUCKET,
        key,
        credentials: {
          accessKeyId: 'ASIAEXAMPLEKEYID1234',
          secretAccessKey: 's'.repeat(40),
          sessionToken: 'FwoGZXIvYXdzEBYaDTestSessionToken+Slash/Eq==',
        },
        nowMs: now(),
        expiresInSeconds,
      });
    },
  };

  return { port, objects, copies, presignedKeys };
}

function makeEc2Harness() {
  let seq = 1;
  const launches: Array<LaunchSpotInstanceInput & { instanceId: string }> = [];
  const instances = new Map<string, DescribedSpotInstance>();
  let failNextLaunchMessage: string | null = null;

  const port: Ec2SpotTrainerPort = {
    async launchSpotInstance(input) {
      if (failNextLaunchMessage) {
        const msg = failNextLaunchMessage;
        failNextLaunchMessage = null;
        throw new Error(msg);
      }
      const instanceId = `i-${String(seq++).padStart(17, '0')}`;
      launches.push({ ...input, instanceId });
      instances.set(instanceId, {
        region: input.region,
        instanceId,
        state: 'running',
        availabilityZone: `${input.region}a`,
        launchTime: new Date().toISOString(),
        stateReason: null,
        stateReasonCode: null,
        tags: {
          'hivemind:managed-by': 'hivemind-model-factory',
          'hivemind:job-id': input.jobId,
          'hivemind:expires-at': input.expiresAtIso,
          ...(input.extraTags ?? {}),
        },
      });
      return {
        region: input.region,
        availabilityZone: `${input.region}a`,
        instanceId,
        instanceType: input.instanceType,
        amiId: input.amiId,
        state: 'pending',
      };
    },
    async describeInstance(_region, instanceId) {
      const found = instances.get(instanceId);
      if (!found) throw new Error(`InvalidInstanceID.NotFound: ${instanceId}`);
      return { ...found, tags: { ...found.tags } };
    },
    async terminateInstance(_region, instanceId) {
      const found = instances.get(instanceId);
      if (!found) throw new Error(`InvalidInstanceID.NotFound: ${instanceId}`);
      found.state = 'terminated';
      return { instanceId, state: 'terminated' };
    },
    async sweepExpiredSpotInstances(region) {
      return { region, checkedCount: 0, terminated: [] };
    },
  };

  return {
    port,
    launches,
    instances,
    failNextLaunch(msg: string) {
      failNextLaunchMessage = msg;
    },
  };
}

function stageCheckpoint(
  objects: Map<string, Uint8Array>,
  input: {
    jobId: string;
    prefix: string;
    sequence: number;
    files: Record<string, string | Uint8Array>;
    recordedAt: string;
    metadata?: Record<string, number | string | boolean>;
  },
): ComputeCheckpointReceipt {
  const fileEntries: ComputeArtifactFile[] = [];
  for (const [relPath, content] of Object.entries(input.files)) {
    const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
    objects.set(`${input.prefix}/${relPath}`, bytes);
    fileEntries.push({ path: relPath, sha256: sha256Bytes(bytes), sizeBytes: bytes.byteLength });
  }
  const receipt: ComputeCheckpointReceipt = {
    version: 1,
    jobId: input.jobId,
    sequence: input.sequence,
    s3Bucket: BUCKET,
    s3Prefix: input.prefix,
    manifestDigest: computeArtifactManifestDigest(fileEntries),
    files: fileEntries,
    ...(input.metadata ? { metadata: input.metadata } : {}),
    recordedAt: input.recordedAt,
  };
  objects.set(`${input.prefix}/checkpoint-receipt.json`, new TextEncoder().encode(JSON.stringify(receipt)));
  return receipt;
}

function stageFinalReceipt(
  objects: Map<string, Uint8Array>,
  input: { jobId: string; prefix: string; recordedAt: string },
): ComputeArtifactReceipt {
  const weights = new Uint8Array([10, 20, 30, 40]);
  objects.set(`${input.prefix}/model/weights.bin`, weights);
  const files: ComputeArtifactFile[] = [
    { path: 'model/weights.bin', sha256: sha256Bytes(weights), sizeBytes: weights.byteLength },
  ];
  const receipt: ComputeArtifactReceipt = {
    version: 1,
    jobId: input.jobId,
    s3Bucket: BUCKET,
    s3Prefix: input.prefix,
    manifestDigest: computeArtifactManifestDigest(files),
    files,
    recordedAt: input.recordedAt,
  };
  objects.set(`${input.prefix}/receipt.json`, new TextEncoder().encode(JSON.stringify(receipt)));
  return receipt;
}

test('#30 E2E: Spot interruption promotes verified checkpoint, relaunches with presigned resume manifest and remaining lifetime/budget, and settles cumulative cost on completion', async () => {
  let clock = Date.parse('2026-12-05T00:00:00.000Z');
  const now = () => clock;
  const store = new ComputeStore(':memory:', { now, globalBudgetCapMicros: 1_000_000 });
  const s3 = makeMemoryS3(now);
  const ec2 = makeEc2Harness();
  const orchestrator = new ComputeOrchestrator({
    store,
    ec2: ec2.port,
    s3: s3.port,
    trainingRoleId: ROLE_ID,
    artifactsBucket: BUCKET,
    artifactsRegion: 'ap-northeast-2',
    now,
  });

  try {
    const created = await store.create(jobInput({ maxSpotRetries: 2, maxLifetimeMs: 3_600_000, maxHourlyPriceUsd: 0.36, maxTotalCostMicros: 500_000 }));
    const attempt1 = await orchestrator.approveAndLaunch(created.id, created.approvalFingerprint, 'Approve with Spot retries');
    assert.equal(attempt1.status, 'running');
    assert.equal(attempt1.instance?.attempt, 1);
    const inst1 = attempt1.instance!.instanceId;
    assert.match(ec2.launches[0]!.userDataScript ?? '', /export HIVEMIND_SPOT_ATTEMPT='1'/);
    assert.match(ec2.launches[0]!.userDataScript ?? '', /export HIVEMIND_CHECKPOINT_UPLOAD_PREFIX="\$\{HIVEMIND_ARTIFACT_PREFIX\}\/checkpoints"/);
    assert.doesNotMatch(ec2.launches[0]!.userDataScript ?? '', /HIVEMIND_CHECKPOINT_RESUME/);

    // Attempt 1 runs for 15 minutes (900s => 90,000 micros at $0.36/hr), flushes checkpoint, and is Spot-interrupted.
    clock += 900_000;
    const stagingCpPrefix = `staging/${ROLE_ID}:${inst1}/checkpoints`;
    const cpReceipt = stageCheckpoint(s3.objects, {
      jobId: created.id,
      prefix: stagingCpPrefix,
      sequence: 1,
      files: {
        'epoch-01/model.pt': 'checkpoint-weights-v1',
        'epoch-01/optimizer.pt': 'checkpoint-opt-v1',
      },
      metadata: { epoch: 1, valLoss: 0.42 },
      recordedAt: new Date(clock).toISOString(),
    });
    const ec2Inst1 = ec2.instances.get(inst1)!;
    ec2Inst1.state = 'terminated';
    ec2Inst1.stateReasonCode = 'Server.SpotInstanceTermination';
    ec2Inst1.stateReason = 'Server.SpotInstanceTermination: Spot instance termination';

    const relaunched = await orchestrator.wakeJob(created.id);
    assert.equal(relaunched.status, 'running');
    assert.equal(relaunched.spotRetryCount, 1);
    assert.equal(relaunched.instance?.attempt, 2);
    const inst2 = relaunched.instance!.instanceId;
    assert.notEqual(inst2, inst1);

    // Budget reservation stays active across retries while prior attempt cost is accumulated.
    assert.equal(relaunched.cost.settledMicros, null);
    assert.equal(relaunched.cost.reservedMicros, 500_000);
    assert.equal(relaunched.cost.priorAttemptsCostMicros, 90_000);
    assert.equal(relaunched.cost.priorAttemptsSeconds, 900);
    assert.equal((await store.ledger()).totalReservedMicros, 500_000);

    // Remaining lifetime (45m = 2,700,000ms) is bound into replacement instance expiry!
    assert.equal(Date.parse(relaunched.instance!.expiresAt), clock + 2_700_000);

    // Attempt history & promoted checkpoint metadata recorded; NO presigned URLs stored in DB or events!
    assert.equal(relaunched.instanceHistory?.length, 1);
    assert.equal(relaunched.instanceHistory![0]!.instanceId, inst1);
    assert.equal(relaunched.instanceHistory![0]!.outcome, 'spot_interrupted');
    assert.equal(relaunched.instanceHistory![0]!.costMicros, 90_000);
    assert.equal(relaunched.instanceHistory![0]!.checkpointDigest, cpReceipt.manifestDigest);
    assert.equal(relaunched.latestCheckpoint?.s3Prefix, `checkpoints/${created.id}/attempt-1`);
    assert.equal(relaunched.latestCheckpoint?.manifestDigest, cpReceipt.manifestDigest);
    const serializedJob = JSON.stringify(relaunched);
    const serializedEvents = JSON.stringify(await store.events(created.id));
    assert.doesNotMatch(serializedJob, /X-Amz-Signature|X-Amz-Security-Token/);
    assert.doesNotMatch(serializedEvents, /X-Amz-Signature|X-Amz-Security-Token/);

    // Promoted checkpoint files copied to Control-Plane-owned checkpoints/<jobId>/attempt-1/
    const promotedPrefix = computeCheckpointPrefix(created.id, 1);
    assert.ok(s3.objects.has(`${promotedPrefix}/epoch-01/model.pt`));
    assert.ok(s3.objects.has(`${promotedPrefix}/epoch-01/optimizer.pt`));
    assert.ok(s3.objects.has(`${promotedPrefix}/checkpoint-receipt.json`));

    // Replacement userData delivers resume env vars + presigned manifest URL + SHA-256 digest!
    const launch2 = ec2.launches[1]!;
    const ud2 = launch2.userDataScript ?? '';
    assert.equal(launch2.extraTags?.['hivemind:spot-attempt'], '2');
    assert.equal(launch2.extraTags?.['hivemind:checkpoint-digest'], cpReceipt.manifestDigest);
    assert.match(ud2, /export HIVEMIND_SPOT_ATTEMPT='2'/);
    assert.match(ud2, /export HIVEMIND_CHECKPOINT_RESUME='1'/);
    assert.match(ud2, /export HIVEMIND_CHECKPOINT_ATTEMPT='1'/);
    assert.match(ud2, /export HIVEMIND_CHECKPOINT_SEQUENCE='1'/);
    assert.match(ud2, new RegExp(`export HIVEMIND_CHECKPOINT_PREFIX='${promotedPrefix}'`));
    assert.match(ud2, new RegExp(`export HIVEMIND_CHECKPOINT_DIGEST='${cpReceipt.manifestDigest}'`));
    assert.match(ud2, /export HIVEMIND_CHECKPOINT_MANIFEST_URL='https:\/\/hivemind-test-artifacts\.s3\.ap-northeast-2\.amazonaws\.com\/checkpoints\//);
    assert.match(ud2, /export HIVEMIND_CHECKPOINT_MANIFEST_B64='/);

    const resumeManifestKey = `checkpoints/${created.id}/resume-attempt-2.json`;
    const resumeManifestBytes = s3.objects.get(resumeManifestKey)!;
    assert.ok(resumeManifestBytes, 'resume-attempt-2.json written to S3');
    const expectedManifestSha = sha256Bytes(resumeManifestBytes);
    assert.match(ud2, new RegExp(`export HIVEMIND_CHECKPOINT_MANIFEST_SHA256='${expectedManifestSha}'`));
    const delivery = JSON.parse(Buffer.from(resumeManifestBytes).toString('utf8')) as ComputeCheckpointResumeDelivery;
    assert.equal(delivery.jobId, created.id);
    assert.equal(delivery.manifestDigest, cpReceipt.manifestDigest);
    assert.equal(delivery.files.length, 2);
    for (const file of delivery.files) {
      assert.ok(file.downloadUrl?.includes(`checkpoints/${created.id}/attempt-1/${file.path}`));
      assert.ok(file.downloadUrl?.includes('X-Amz-Signature='));
    }

    // Attempt 2 runs 10 minutes (600s => 60,000 micros), uploads final receipt, terminates cleanly.
    clock += 600_000;
    const finalStaging = `staging/${ROLE_ID}:${inst2}`;
    stageFinalReceipt(s3.objects, { jobId: created.id, prefix: finalStaging, recordedAt: new Date(clock).toISOString() });
    const ec2Inst2 = ec2.instances.get(inst2)!;
    ec2Inst2.state = 'terminated';
    ec2Inst2.stateReasonCode = 'Client.InstanceInitiatedShutdown';
    ec2Inst2.stateReason = 'Client.InstanceInitiatedShutdown: Instance initiated shutdown';

    const done = await orchestrator.wakeJob(created.id);
    assert.equal(done.status, 'evaluating');
    assert.equal(done.receipt?.s3Prefix, created.compute.s3ArtifactPrefix);
    // Cumulative cost across both instances: 90,000 + 60,000 = 150,000 micros; 900 + 600 = 1500 seconds.
    assert.equal(done.cost.settledMicros, 150_000);
    assert.equal(done.cost.instanceSeconds, 1500);
    assert.equal((await store.ledger()).totalSettledMicros, 150_000);
    assert.equal((await store.ledger()).remainingBudgetMicros, 850_000);
  } finally {
    await store.close();
  }
});

test('#30 cross-job isolation: forged jobId/prefix/digest checkpoints are ignored and Job B can never receive Job A checkpoints', async () => {
  let clock = Date.parse('2026-12-05T01:00:00.000Z');
  const now = () => clock;
  const store = new ComputeStore(':memory:', { now, globalBudgetCapMicros: 2_000_000 });
  const s3 = makeMemoryS3(now);
  const ec2 = makeEc2Harness();
  const orchestrator = new ComputeOrchestrator({
    store,
    ec2: ec2.port,
    s3: s3.port,
    trainingRoleId: ROLE_ID,
    artifactsBucket: BUCKET,
    now,
  });

  try {
    const jobA = await store.create(jobInput({ workloadId: 'job-a', s3ArtifactPrefix: 'models/job-a/runs/r1', maxSpotRetries: 2 }));
    const jobB = await store.create(jobInput({ workloadId: 'job-b', s3ArtifactPrefix: 'models/job-b/runs/r1', maxSpotRetries: 2 }));
    const runA = await orchestrator.approveAndLaunch(jobA.id, jobA.approvalFingerprint, 'A');
    const runB = await orchestrator.approveAndLaunch(jobB.id, jobB.approvalFingerprint, 'B');
    const instA = runA.instance!.instanceId;
    const instB = runB.instance!.instanceId;

    // Job A legitimately saves & promotes a checkpoint on Spot interruption.
    clock += 120_000;
    stageCheckpoint(s3.objects, {
      jobId: jobA.id,
      prefix: `staging/${ROLE_ID}:${instA}/checkpoints`,
      sequence: 1,
      files: { 'secret-a.bin': 'job-a-private-weights' },
      recordedAt: new Date(clock).toISOString(),
    });
    ec2.instances.get(instA)!.state = 'terminated';
    ec2.instances.get(instA)!.stateReasonCode = 'Server.SpotInstanceTermination';
    const resumedA = await orchestrator.wakeJob(jobA.id);
    assert.ok(resumedA.latestCheckpoint);

    // Job B attempts to spoof a checkpoint receipt naming Job A's jobId or Job A's promoted prefix.
    const stagingB = `staging/${ROLE_ID}:${instB}/checkpoints`;
    const forgedBody = new TextEncoder().encode('forged');
    s3.objects.set(`${stagingB}/x.bin`, forgedBody);
    const forgedFiles = [{ path: 'x.bin', sha256: sha256Bytes(forgedBody), sizeBytes: forgedBody.byteLength }];
    const forgedReceipt: ComputeCheckpointReceipt = {
      version: 1,
      jobId: jobA.id, // Wrong jobId!
      sequence: 1,
      s3Bucket: BUCKET,
      s3Prefix: stagingB,
      manifestDigest: computeArtifactManifestDigest(forgedFiles),
      files: forgedFiles,
      recordedAt: new Date(clock).toISOString(),
    };
    s3.objects.set(`${stagingB}/checkpoint-receipt.json`, new TextEncoder().encode(JSON.stringify(forgedReceipt)));
    ec2.instances.get(instB)!.state = 'terminated';
    ec2.instances.get(instB)!.stateReasonCode = 'Server.SpotInstanceTermination';

    const resumedB = await orchestrator.wakeJob(jobB.id);
    assert.equal(resumedB.status, 'running');
    assert.equal(resumedB.latestCheckpoint, null, 'forged checkpoint must NOT be promoted');
    const launchB2 = ec2.launches.find((l) => l.jobId === jobB.id && l.extraTags?.['hivemind:spot-attempt'] === '2')!;
    assert.doesNotMatch(launchB2.userDataScript ?? '', /HIVEMIND_CHECKPOINT_RESUME/);
    assert.ok(!s3.presignedKeys.some((k) => k.includes(jobB.id)), 'no checkpoint URLs presigned for Job B');

    // Direct cross-job delivery to composeComputeUserData or ComputeStore is blocked by assertions.
    assert.throws(
      () => composeComputeUserData(resumedB, { checkpoint: { promoted: resumedA.latestCheckpoint! } }),
      /Checkpoint prefix does not belong to job/,
    );
    await assert.rejects(
      () =>
        store.recordSpotInterruptionForRetry(resumedB.id, {
          instanceId: resumedB.instance!.instanceId,
          finalState: 'terminated',
          endedAt: new Date(clock + 60_000).toISOString(),
          stateReason: 'Server.SpotInstanceTermination',
          stateReasonCode: 'Server.SpotInstanceTermination',
          attemptSeconds: 60,
          attemptCostMicros: 6_000,
          promotedCheckpoint: resumedA.latestCheckpoint!,
        }),
      /Promoted checkpoint prefix must match/,
    );
  } finally {
    await store.close();
  }
});

test('#30 trigger discrimination: script crash, unknown reason, TTL expiry, and maxSpotRetries=0 never trigger replacement', async () => {
  let clock = Date.parse('2026-12-05T02:00:00.000Z');
  const now = () => clock;

  for (const scenario of ['script-crash', 'unknown-reason', 'ttl-expired', 'retries-disabled'] as const) {
    const store = new ComputeStore(':memory:', { now, globalBudgetCapMicros: 1_000_000 });
    const s3 = makeMemoryS3(now);
    const ec2 = makeEc2Harness();
    const orchestrator = new ComputeOrchestrator({
      store,
      ec2: ec2.port,
      s3: s3.port,
      trainingRoleId: ROLE_ID,
      artifactsBucket: BUCKET,
      now,
    });
    try {
      const created = await store.create(
        jobInput({
          maxSpotRetries: scenario === 'retries-disabled' ? 0 : 2,
          maxLifetimeMs: 600_000,
        }),
      );
      const running = await orchestrator.approveAndLaunch(created.id, created.approvalFingerprint, scenario);
      const inst = ec2.instances.get(running.instance!.instanceId)!;
      stageCheckpoint(s3.objects, {
        jobId: created.id,
        prefix: `staging/${ROLE_ID}:${inst.instanceId}/checkpoints`,
        sequence: 1,
        files: { 'ckpt.bin': 'data' },
        recordedAt: new Date(clock).toISOString(),
      });

      if (scenario === 'ttl-expired') {
        clock += 700_000;
      } else {
        clock += 120_000;
        inst.state = 'terminated';
        if (scenario === 'script-crash') {
          inst.stateReasonCode = 'Client.InstanceInitiatedShutdown';
          inst.stateReason = 'Client.InstanceInitiatedShutdown: Instance initiated shutdown';
        } else if (scenario === 'unknown-reason') {
          inst.stateReasonCode = null;
          inst.stateReason = null;
        } else {
          inst.stateReasonCode = 'Server.SpotInstanceTermination';
          inst.stateReason = 'Server.SpotInstanceTermination: Spot instance termination';
        }
      }

      const woken = await orchestrator.wakeJob(created.id);
      assert.equal(woken.status, 'failed', scenario);
      assert.equal(ec2.launches.length, 1, `${scenario} must NOT launch replacement`);
      assert.ok(woken.cost.settledMicros !== null, `${scenario} settles cost`);
    } finally {
      await store.close();
    }
  }
});

test('#30 retry, remaining lifetime, and remaining budget ceilings are strictly enforced and prior checkpoint is preserved when a retry is interrupted before new checkpoint', async () => {
  let clock = Date.parse('2026-12-05T03:00:00.000Z');
  const now = () => clock;

  // 1) maxSpotRetries=2: attempt 1 saves seq=1 -> attempt 2 interrupted before writing new checkpoint -> attempt 3 reuses seq=1 -> attempt 3 interrupted -> exhausts maxSpotRetries and settles cumulative cost.
  {
    const store = new ComputeStore(':memory:', { now, globalBudgetCapMicros: 2_000_000 });
    const s3 = makeMemoryS3(now);
    const ec2 = makeEc2Harness();
    const orchestrator = new ComputeOrchestrator({ store, ec2: ec2.port, s3: s3.port, trainingRoleId: ROLE_ID, artifactsBucket: BUCKET, now });
    try {
      const created = await store.create(jobInput({ maxSpotRetries: 2, maxLifetimeMs: 3_600_000, maxHourlyPriceUsd: 0.36, maxTotalCostMicros: 500_000 }));
      const a1 = await orchestrator.approveAndLaunch(created.id, created.approvalFingerprint, 'ok');
      clock += 120_000; // 120s => 12,000 micros
      const cp1 = stageCheckpoint(s3.objects, {
        jobId: created.id,
        prefix: `staging/${ROLE_ID}:${a1.instance!.instanceId}/checkpoints`,
        sequence: 1,
        files: { 'ckpt.bin': 'ep1' },
        recordedAt: new Date(clock).toISOString(),
      });
      ec2.instances.get(a1.instance!.instanceId)!.state = 'terminated';
      ec2.instances.get(a1.instance!.instanceId)!.stateReasonCode = 'Server.SpotInstanceTermination';

      const a2 = await orchestrator.wakeJob(created.id);
      assert.equal(a2.status, 'running');
      assert.equal(a2.instance?.attempt, 2);

      // Attempt 2 writes NO new checkpoint (interrupted during warmup after 60s => 6,000 micros).
      clock += 60_000;
      ec2.instances.get(a2.instance!.instanceId)!.state = 'terminated';
      ec2.instances.get(a2.instance!.instanceId)!.stateReasonCode = 'Server.SpotInstanceTermination';

      const a3 = await orchestrator.wakeJob(created.id);
      assert.equal(a3.status, 'running');
      assert.equal(a3.instance?.attempt, 3);
      assert.equal(a3.latestCheckpoint?.manifestDigest, cp1.manifestDigest, 'reuses attempt 1 checkpoint');
      assert.match(ec2.launches[2]!.userDataScript ?? '', new RegExp(`HIVEMIND_CHECKPOINT_DIGEST='${cp1.manifestDigest}'`));

      // Attempt 3 interrupted after 180s => 18,000 micros -> maxSpotRetries(2) exhausted!
      clock += 180_000;
      ec2.instances.get(a3.instance!.instanceId)!.state = 'terminated';
      ec2.instances.get(a3.instance!.instanceId)!.stateReasonCode = 'Server.SpotInstanceTermination';

      const failed = await orchestrator.wakeJob(created.id);
      assert.equal(failed.status, 'failed');
      assert.match(failed.failureReason ?? '', /exhausting maxSpotRetries \(2\/2\)/);
      assert.equal(failed.instanceHistory?.length, 3);
      assert.equal(failed.cost.settledMicros, 36_000);
      assert.equal(failed.cost.instanceSeconds, 360);
    } finally {
      await store.close();
    }
  }

  // 2) Remaining maxLifetimeMs < 60,000ms stops retry.
  {
    const store = new ComputeStore(':memory:', { now, globalBudgetCapMicros: 2_000_000 });
    const s3 = makeMemoryS3(now);
    const ec2 = makeEc2Harness();
    const orchestrator = new ComputeOrchestrator({ store, ec2: ec2.port, s3: s3.port, trainingRoleId: ROLE_ID, artifactsBucket: BUCKET, now });
    try {
      const created = await store.create(jobInput({ maxSpotRetries: 3, maxLifetimeMs: 300_000, maxHourlyPriceUsd: 0.36, maxTotalCostMicros: 500_000 }));
      const a1 = await orchestrator.approveAndLaunch(created.id, created.approvalFingerprint, 'ok');
      clock += 260_000; // Only 40,000ms remaining (< 60,000ms min)
      ec2.instances.get(a1.instance!.instanceId)!.state = 'terminated';
      ec2.instances.get(a1.instance!.instanceId)!.stateReasonCode = 'Server.SpotInstanceTermination';

      const res = await orchestrator.wakeJob(created.id);
      assert.equal(res.status, 'failed');
      assert.match(res.failureReason ?? '', /remaining maxLifetimeMs \(40000ms\) is below minimum/);
      assert.equal(res.cost.settledMicros, 26_000);
      assert.equal(ec2.launches.length, 1);
    } finally {
      await store.close();
    }
  }

  // 3) Remaining maxTotalCostMicros < minimum 60s replacement cost stops retry.
  {
    const store = new ComputeStore(':memory:', { now, globalBudgetCapMicros: 2_000_000 });
    const s3 = makeMemoryS3(now);
    const ec2 = makeEc2Harness();
    const orchestrator = new ComputeOrchestrator({ store, ec2: ec2.port, s3: s3.port, trainingRoleId: ROLE_ID, artifactsBucket: BUCKET, now });
    try {
      // $3.60/hr => 1,000 micros/sec => 60s min = 60,000 micros. Total cap = 100,000 micros.
      const created = await store.create(jobInput({ maxSpotRetries: 3, maxLifetimeMs: 3_600_000, maxHourlyPriceUsd: 3.6, maxTotalCostMicros: 100_000 }));
      const a1 = await orchestrator.approveAndLaunch(created.id, created.approvalFingerprint, 'ok');
      clock += 60_000; // 60,000 micros spent -> only 40,000 micros left (< 60,000 min)
      ec2.instances.get(a1.instance!.instanceId)!.state = 'terminated';
      ec2.instances.get(a1.instance!.instanceId)!.stateReasonCode = 'Server.SpotInstanceTermination';

      const res = await orchestrator.wakeJob(created.id);
      assert.equal(res.status, 'failed');
      assert.match(res.failureReason ?? '', /remaining budget \(40000 micros\) is below minimum replacement cost \(60000 micros\)/);
      assert.equal(res.cost.settledMicros, 60_000);
      assert.equal(ec2.launches.length, 1);
    } finally {
      await store.close();
    }
  }

  // 4) Replacement launch failure still settles prior attempt's cost (never resets to 0).
  {
    const store = new ComputeStore(':memory:', { now, globalBudgetCapMicros: 2_000_000 });
    const s3 = makeMemoryS3(now);
    const ec2 = makeEc2Harness();
    const orchestrator = new ComputeOrchestrator({ store, ec2: ec2.port, s3: s3.port, trainingRoleId: ROLE_ID, artifactsBucket: BUCKET, now });
    try {
      const created = await store.create(jobInput({ maxSpotRetries: 2, maxLifetimeMs: 3_600_000, maxHourlyPriceUsd: 0.36, maxTotalCostMicros: 500_000 }));
      const a1 = await orchestrator.approveAndLaunch(created.id, created.approvalFingerprint, 'ok');
      clock += 120_000; // 12,000 micros
      ec2.instances.get(a1.instance!.instanceId)!.state = 'terminated';
      ec2.instances.get(a1.instance!.instanceId)!.stateReasonCode = 'Server.SpotInstanceTermination';
      ec2.failNextLaunch('AWS EC2 RunInstances failed (InsufficientInstanceCapacity): none');

      const failed = await orchestrator.wakeJob(created.id);
      assert.equal(failed.status, 'failed');
      assert.match(failed.failureReason ?? '', /EC2 Spot launch failed/);
      assert.equal(failed.cost.settledMicros, 12_000, 'prior attempt cost must be preserved on launch failure');
      assert.equal(failed.cost.instanceSeconds, 120);
    } finally {
      await store.close();
    }
  }

  // 5) TTL Guard Lambda terminating attempt 2 settles cumulative cost across attempt 1 + attempt 2.
  {
    const store = new ComputeStore(':memory:', { now, globalBudgetCapMicros: 2_000_000 });
    const s3 = makeMemoryS3(now);
    const ec2 = makeEc2Harness();
    const orchestrator = new ComputeOrchestrator({ store, ec2: ec2.port, s3: s3.port, trainingRoleId: ROLE_ID, artifactsBucket: BUCKET, now });
    try {
      const created = await store.create(jobInput({ maxSpotRetries: 2, maxLifetimeMs: 600_000, maxHourlyPriceUsd: 0.36, maxTotalCostMicros: 500_000 }));
      const a1 = await orchestrator.approveAndLaunch(created.id, created.approvalFingerprint, 'ok');
      clock += 200_000; // 200s => 20,000 micros
      ec2.instances.get(a1.instance!.instanceId)!.state = 'terminated';
      ec2.instances.get(a1.instance!.instanceId)!.stateReasonCode = 'Server.SpotInstanceTermination';

      const a2 = await orchestrator.wakeJob(created.id);
      assert.equal(a2.instance?.attempt, 2);
      clock += 450_000; // 450s => 45,000 micros (past remaining 400s TTL)
      const guard = await settleGuardTermination(store, {
        jobId: created.id,
        instanceId: a2.instance!.instanceId,
        endedMs: clock,
        reason: 'TTL Guard expired',
      });
      assert.equal(guard.outcome, 'settled');
      assert.equal(guard.settledMicros, 65_000);
      assert.equal((await store.get(created.id)).cost.instanceSeconds, 650);
    } finally {
      await store.close();
    }
  }
});

test('#30 User-Data 16,384-byte guarantee: large checkpoint manifests omit inline B64 and stay within EC2 limit via S3 pointer', async () => {
  const store = new ComputeStore(':memory:', { globalBudgetCapMicros: 1_000_000 });
  try {
    const job = await store.create(jobInput({ maxSpotRetries: 2, userDataScript: '#!/bin/bash\n' + 'x'.repeat(8_000) + '\n' }));
    const manyFiles: ComputeArtifactFile[] = Array.from({ length: 120 }, (_, i) => ({
      path: `shards/layer-${String(i).padStart(3, '0')}/weights.safetensors`,
      sha256: sha256Text(`shard-${i}`),
      sizeBytes: 1_024_000,
    }));
    const promoted: ComputePromotedCheckpoint = {
      attempt: 1,
      sourceInstanceId: 'i-00000000000000001',
      sequence: 5,
      s3Bucket: BUCKET,
      s3Prefix: computeCheckpointPrefix(job.id, 1),
      manifestDigest: computeArtifactManifestDigest(manyFiles),
      files: manyFiles,
      recordedAt: '2026-12-05T00:00:00.000Z',
      promotedAt: '2026-12-05T00:01:00.000Z',
    };

    const userData = composeComputeUserData(job, {
      artifactsBucket: BUCKET,
      artifactsRegion: 'ap-northeast-2',
      stagingRoleId: ROLE_ID,
      attempt: 2,
      checkpoint: {
        promoted,
        manifestS3Key: `checkpoints/${job.id}/resume-attempt-2.json`,
        manifestSha256: 'f'.repeat(64),
        manifestUrl: `https://${BUCKET}.s3.ap-northeast-2.amazonaws.com/checkpoints/${job.id}/resume-attempt-2.json?X-Amz-Signature=${'a'.repeat(64)}`,
      },
    })!;

    assert.ok(Buffer.byteLength(userData, 'utf8') <= 16_384, 'composed User-Data must fit within EC2 16,384-byte limit');
    assert.doesNotMatch(userData, /HIVEMIND_CHECKPOINT_MANIFEST_B64/, 'oversized inline manifest must be omitted');
    assert.match(userData, /HIVEMIND_CHECKPOINT_MANIFEST_URL=/);
    assert.match(userData, /HIVEMIND_CHECKPOINT_MANIFEST_SHA256=/);
    assert.match(userData, /HIVEMIND_CHECKPOINT_DIGEST=/);

    // Without an offload pointer, an oversized inline manifest fails explicitly.
    assert.throws(
      () => composeComputeUserData(job, { attempt: 2, checkpoint: { promoted } }),
      /exceeds EC2 16384-byte limit/,
    );

    // An oversized base script that cannot even fit the O(1) pointer fails explicitly.
    const hugeScriptJob = await store.create(jobInput({ userDataScript: '#!/bin/bash\n' + 'y'.repeat(16_100) + '\n' }));
    assert.throws(
      () =>
        composeComputeUserData(hugeScriptJob, {
          stagingRoleId: ROLE_ID,
          attempt: 2,
          checkpoint: {
            promoted: { ...promoted, s3Prefix: computeCheckpointPrefix(hugeScriptJob.id, 1) },
            manifestS3Key: `checkpoints/${hugeScriptJob.id}/resume-attempt-2.json`,
            manifestSha256: 'f'.repeat(64),
          },
        }),
      /exceeds EC2 16384-byte limit/,
    );
  } finally {
    await store.close();
  }
});

test('#30 SigV4 presigned GET URLs, EC2 stateReasonCode XML parsing, diagnostics redaction, and SQLite persistence/recovery', async (t) => {
  // 1) SigV4 presigned S3 GET URL contract & TTL bounds
  const presigned = createPresignedS3GetUrl({
    region: 'ap-northeast-2',
    bucket: BUCKET,
    key: 'checkpoints/cmp-1/attempt-1/model weights+1.bin',
    credentials: {
      accessKeyId: 'ASIAEXAMPLEKEYID1234',
      secretAccessKey: 's'.repeat(40),
      sessionToken: 'tok+en/1=2',
    },
    nowMs: Date.parse('2026-12-05T12:00:00.000Z'),
    expiresInSeconds: 600,
  });
  const parsedUrl = new URL(presigned.url);
  assert.equal(parsedUrl.hostname, `${BUCKET}.s3.ap-northeast-2.amazonaws.com`);
  assert.equal(parsedUrl.pathname, '/checkpoints/cmp-1/attempt-1/model%20weights%2B1.bin');
  assert.equal(parsedUrl.searchParams.get('X-Amz-Algorithm'), 'AWS4-HMAC-SHA256');
  assert.equal(parsedUrl.searchParams.get('X-Amz-Credential'), 'ASIAEXAMPLEKEYID1234/20261205/ap-northeast-2/s3/aws4_request');
  assert.equal(parsedUrl.searchParams.get('X-Amz-Date'), '20261205T120000Z');
  assert.equal(parsedUrl.searchParams.get('X-Amz-Expires'), '600');
  assert.equal(parsedUrl.searchParams.get('X-Amz-SignedHeaders'), 'host');
  assert.equal(parsedUrl.searchParams.get('X-Amz-Security-Token'), 'tok+en/1=2');
  assert.match(parsedUrl.searchParams.get('X-Amz-Signature') ?? '', /^[a-f0-9]{64}$/);
  assert.equal(presigned.expiresAt, '2026-12-05T12:10:00.000Z');
  assert.throws(
    () =>
      createPresignedS3GetUrl({
        region: 'ap-northeast-2',
        bucket: BUCKET,
        key: 'checkpoints/a',
        credentials: { accessKeyId: 'AKID', secretAccessKey: 's'.repeat(40) },
        nowMs: Date.now(),
        expiresInSeconds: 7200,
      }),
    /between 60 and 3600/,
  );

  const awsS3Port = createAwsS3ArtifactsPort({
    region: 'ap-northeast-2',
    bucket: BUCKET,
    credentials: () => ({ accessKeyId: 'AKIAEXAMPLE123456789', secretAccessKey: 's'.repeat(40) }),
    now: () => Date.parse('2026-12-05T12:00:00.000Z'),
  });
  const viaPort = await awsS3Port.presignGetObject!('checkpoints/cmp-1/attempt-1/ckpt.pt', 300);
  assert.match(viaPort.url, /X-Amz-Expires=300/);

  // 2) sanitizeDiagnosticsLog redacts presigned URL credentials & signature
  const redacted = sanitizeDiagnosticsLog(`Downloading ${presigned.url} failed`);
  assert.doesNotMatch(redacted, /tok%2Ben/);
  assert.doesNotMatch(redacted, new RegExp(parsedUrl.searchParams.get('X-Amz-Signature')!));
  assert.match(redacted, /X-Amz-Security-Token=\[REDACTED\]/);
  assert.match(redacted, /X-Amz-Signature=\[REDACTED\]/);

  // 3) EC2 XML DescribeInstances parses stateReason.code and classifies Spot interruption accurately
  const trainer = new AwsEc2SpotTrainer({
    allowedRegions: ['us-east-2'],
    credentials: () => ({ accessKeyId: 'AKIAEXAMPLE123456789', secretAccessKey: 's'.repeat(40) }),
    fetchImpl: async () =>
      new Response(
        `<DescribeInstancesResponse><reservationSet><item><instancesSet><item>
          <instanceId>i-0123456789abcdef9</instanceId>
          <instanceState><name>terminated</name></instanceState>
          <placement><availabilityZone>us-east-2a</availabilityZone></placement>
          <stateReason><code>Server.SpotInstanceTermination</code><message>Server.SpotInstanceTermination: Spot instance termination</message></stateReason>
          <reason>Server.SpotInstanceTermination (2026-12-05 12:05:00 GMT)</reason>
        </item></instancesSet></item></reservationSet></DescribeInstancesResponse>`,
        { status: 200 },
      ),
  });
  const described = await trainer.describeInstance('us-east-2', 'i-0123456789abcdef9');
  assert.equal(described.stateReasonCode, 'Server.SpotInstanceTermination');
  assert.equal(isSpotInterruptionTermination(described), true);
  assert.equal(
    isSpotInterruptionTermination({ stateReasonCode: 'Client.InstanceInitiatedShutdown', stateReason: 'Client.InstanceInitiatedShutdown' }),
    false,
  );
  assert.equal(isSpotInterruptionTermination({ stateReasonCode: null, stateReason: null }), false);

  // 4) SQLite persistence + crash recovery from queued Spot replacement state
  const dir = await mkdtemp(join(tmpdir(), 'hivemind-issue30-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'compute.sqlite');
  let clock = Date.parse('2026-12-05T04:00:00.000Z');
  const now = () => clock;
  const s3 = makeMemoryS3(now);
  const ec2 = makeEc2Harness();

  const store1 = new ComputeStore(dbPath, { now, globalBudgetCapMicros: 1_000_000 });
  const created = await store1.create(jobInput({ maxSpotRetries: 2 }));
  await store1.approveLaunch(created.id, created.approvalFingerprint, 'ok');
  const launched = await store1.recordInstanceLaunched(created.id, {
    attempt: 1,
    region: 'us-east-2',
    availabilityZone: 'us-east-2a',
    instanceId: 'i-00000000000000099',
    instanceType: 'g5.xlarge',
    amiId: 'ami-0123456789abcdef0',
    expiresAt: new Date(clock + 3_600_000).toISOString(),
    nextWakeAt: new Date(clock + 300_000).toISOString(),
  });
  clock += 300_000;
  const promotedPrefix = computeCheckpointPrefix(created.id, 1);
  const ckptBytes = new TextEncoder().encode('persisted-ckpt');
  s3.objects.set(`${promotedPrefix}/model.pt`, ckptBytes);
  const files = [{ path: 'model.pt', sha256: sha256Bytes(ckptBytes), sizeBytes: ckptBytes.byteLength }];
  const queued = await store1.recordSpotInterruptionForRetry(created.id, {
    instanceId: launched.instance!.instanceId,
    finalState: 'terminated',
    endedAt: new Date(clock).toISOString(),
    stateReason: 'Server.SpotInstanceTermination',
    stateReasonCode: 'Server.SpotInstanceTermination',
    attemptSeconds: 300,
    attemptCostMicros: 30_000,
    promotedCheckpoint: {
      attempt: 1,
      sourceInstanceId: launched.instance!.instanceId,
      sequence: 1,
      s3Bucket: BUCKET,
      s3Prefix: promotedPrefix,
      manifestDigest: computeArtifactManifestDigest(files),
      files,
      recordedAt: new Date(clock).toISOString(),
      promotedAt: new Date(clock).toISOString(),
    },
  });
  assert.equal(queued.shouldRelaunch, true);
  assert.equal(queued.job.status, 'queued');
  await store1.close();

  // Simulate Control Plane restart: reopened SQLite store resumes queued Spot replacement via wakeDueJobs()!
  const store2 = new ComputeStore(dbPath, { now, globalBudgetCapMicros: 1_000_000 });
  try {
    const restored = await store2.get(created.id);
    assert.equal(restored.status, 'queued');
    assert.equal(restored.spotRetryCount, 1);
    assert.equal(restored.latestCheckpoint?.s3Prefix, promotedPrefix);
    assert.equal(restored.instanceHistory?.length, 1);
    assert.equal(restored.cost.priorAttemptsCostMicros, 30_000);

    const orchestrator = new ComputeOrchestrator({
      store: store2,
      ec2: ec2.port,
      s3: s3.port,
      trainingRoleId: ROLE_ID,
      artifactsBucket: BUCKET,
      now,
    });
    const due = await orchestrator.wakeDueJobs();
    assert.equal(due.woken.length, 1);
    assert.equal(due.woken[0]!.status, 'running');
    assert.equal(due.woken[0]!.instance?.attempt, 2);
    assert.match(ec2.launches[0]!.userDataScript ?? '', /HIVEMIND_CHECKPOINT_RESUME='1'/);
  } finally {
    await store2.close();
  }
});

test('#30 transient S3 timeout during checkpoint promotion defers cleanly without losing checkpoint and resumes on next wake', async () => {
  let clock = Date.parse('2026-12-05T05:00:00.000Z');
  const now = () => clock;
  const store = new ComputeStore(':memory:', { now, globalBudgetCapMicros: 1_000_000 });
  const baseS3 = makeMemoryS3(now);
  let failCopyOnce = true;
  const flakyS3: S3ObjectPort = {
    ...baseS3.port,
    async copyObject(src, dst, signal) {
      if (failCopyOnce) {
        failCopyOnce = false;
        const err = new Error('The operation was aborted due to timeout');
        err.name = 'TimeoutError';
        throw err;
      }
      await baseS3.port.copyObject!(src, dst, signal);
    },
  };
  const ec2 = makeEc2Harness();
  const orchestrator = new ComputeOrchestrator({
    store,
    ec2: ec2.port,
    s3: flakyS3,
    trainingRoleId: ROLE_ID,
    artifactsBucket: BUCKET,
    now,
  });

  try {
    const created = await store.create(jobInput({ maxSpotRetries: 2 }));
    const a1 = await orchestrator.approveAndLaunch(created.id, created.approvalFingerprint, 'ok');
    clock += 120_000;
    const cp = stageCheckpoint(baseS3.objects, {
      jobId: created.id,
      prefix: `staging/${ROLE_ID}:${a1.instance!.instanceId}/checkpoints`,
      sequence: 1,
      files: { 'ckpt.bin': 'weights' },
      recordedAt: new Date(clock).toISOString(),
    });
    ec2.instances.get(a1.instance!.instanceId)!.state = 'terminated';
    ec2.instances.get(a1.instance!.instanceId)!.stateReasonCode = 'Server.SpotInstanceTermination';

    // First wake hits transient TimeoutError during copyObject -> defers without settling or failing.
    const deferred = await orchestrator.wakeJob(created.id);
    assert.equal(deferred.status, 'running');
    assert.equal(deferred.cost.settledMicros, null);
    assert.ok(deferred.nextWakeAt !== null);
    assert.ok(deferred.diagnostics.some((d) => d.startsWith('Spot checkpoint promotion deferred (attempt 1/5')));

    // Next wake succeeds, promotes checkpoint, and launches replacement attempt 2.
    clock += 20_000;
    const resumed = await orchestrator.wakeJob(created.id);
    assert.equal(resumed.status, 'running');
    assert.equal(resumed.instance?.attempt, 2);
    assert.equal(resumed.latestCheckpoint?.manifestDigest, cp.manifestDigest);
  } finally {
    await store.close();
  }
});
