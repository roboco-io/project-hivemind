import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { buildApp } from '../apps/control-plane/src/app.js';
import { computeInputsDigest } from '../packages/core/src/compute.js';
import { computeAcceptanceTestDigest } from '../packages/core/src/delivery.js';

const OP = 'operator-monitor-perf-token-999999';
const WK = 'worker-monitor-perf-token-11111111';

test('GET /api/monitor/snapshot slims bulky file manifests and supports gzip compression', async (t) => {
  const app = buildApp({
    operatorToken: OP,
    workerToken: WK,
    deliveryAutoMergeRepositories: ['roboco-io/silicon-model-factory'],
  });
  t.after(() => app.close());

  // Seed a delivery task with 30 pinned acceptance files and a compute job with 40 pinned input files.
  const acceptanceFiles = Array.from({ length: 30 }, (_, i) => ({
    path: `ops/autonomy/protected_file_${String(i).padStart(2, '0')}.json`,
    sha256: createHash('sha256').update(`acc-${i}`).digest('hex'),
  }));
  const baseCommit = 'a'.repeat(40);
  const dlvRes = await app.inject({
    method: 'POST',
    url: '/api/delivery/tasks',
    headers: { authorization: `Bearer ${OP}` },
    payload: {
      title: 'Heavy manifest delivery task',
      instructions: 'X'.repeat(2000),
      provider: 'codex',
      maxIterations: 2,
      budgetMicros: 0,
      acceptance: {
        baseCommit,
        files: acceptanceFiles,
        testCommand: ['npm', 'test'],
        digest: computeAcceptanceTestDigest({ baseCommit, files: acceptanceFiles, testCommand: ['npm', 'test'] }),
      },
      delivery: {
        mode: 'draft_pr',
        repository: 'roboco-io/silicon-model-factory',
        baseBranch: 'main',
        branchPrefix: 'agent/lane/perf/',
        autoMerge: true,
        protectedPaths: acceptanceFiles.map((f) => f.path),
      },
      spot: { maxSpotRetries: 1, checkpointFlushTimeoutMs: 30_000 },
    },
  });
  assert.equal(dlvRes.statusCode, 201, dlvRes.body);

  const inputFiles = Array.from({ length: 40 }, (_, i) => ({
    path: `tasks/chiplet/shard_${String(i).padStart(3, '0')}.parquet`,
    sha256: createHash('sha256').update(`inp-${i}`).digest('hex'),
    sizeBytes: 2048,
  }));
  const s3Prefix = 'models/chiplet-thermal-field-prediction/inputs/v1';
  const cmpRes = await app.inject({
    method: 'POST',
    url: '/api/compute/jobs',
    headers: { authorization: `Bearer ${OP}` },
    payload: {
      title: 'Heavy manifest compute job',
      workloadId: 'chiplet-thermal-field-prediction',
      repository: 'roboco-io/silicon-model-factory',
      baseCommit,
      compute: {
        region: 'us-east-2',
        instanceType: 'g5.xlarge',
        amiId: 'ami-0123456789abcdef0',
        maxLifetimeMs: 3_600_000,
        maxHourlyPriceUsd: 0.5,
        maxTotalCostMicros: 500_000,
        s3ArtifactPrefix: 'models/chiplet-thermal-field-prediction/runs/r1',
        inputs: { s3Prefix, files: inputFiles, digest: computeInputsDigest(s3Prefix, inputFiles) },
      },
      releasePolicy: { mode: 's3_artifact_only', visibility: 'private', releaseCheckCommand: ['python3', 'verify.py'] },
    },
  });
  assert.equal(cmpRes.statusCode, 201, cmpRes.body);

  // Plain JSON snapshot: slimmed manifests, exact counts and digests preserved.
  const plain = await app.inject({
    method: 'GET',
    url: '/api/monitor/snapshot',
    headers: { authorization: `Bearer ${OP}` },
  });
  assert.equal(plain.statusCode, 200);
  assert.equal(plain.headers['content-encoding'], undefined);
  const snap = plain.json() as {
    delivery: { storageBackend: string; tasks: Array<{ acceptance: { files: unknown[]; digest: string }; delivery: { protectedPaths?: unknown }; instructions: string }> };
    compute: { storageBackend: string; jobs: Array<{ compute: { inputs?: { files: unknown[]; digest: string } } }> };
  };
  assert.equal(snap.delivery.storageBackend, 'sqlite');
  assert.equal(snap.delivery.tasks.length, 1);
  assert.deepEqual(snap.delivery.tasks[0]!.acceptance.files, []);
  assert.match(snap.delivery.tasks[0]!.acceptance.digest, /^[a-f0-9]{64}$/);
  assert.equal(snap.delivery.tasks[0]!.delivery.protectedPaths, undefined);
  assert.ok(snap.delivery.tasks[0]!.instructions.length <= 601);

  assert.equal(snap.compute.storageBackend, 'sqlite');
  assert.equal(snap.compute.jobs.length, 1);
  assert.deepEqual(snap.compute.jobs[0]!.compute.inputs?.files, []);
  assert.match(snap.compute.jobs[0]!.compute.inputs?.digest ?? '', /^[a-f0-9]{64}$/);

  // Gzip snapshot: compressed and decodes to identical JSON.
  const gz = await app.inject({
    method: 'GET',
    url: '/api/monitor/snapshot',
    headers: { authorization: `Bearer ${OP}`, 'accept-encoding': 'gzip, deflate' },
  });
  assert.equal(gz.statusCode, 200);
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.equal(gz.headers.vary, 'Accept-Encoding');
  assert.ok(gz.rawPayload.byteLength < plain.rawPayload.byteLength);
  const decoded = JSON.parse(gunzipSync(gz.rawPayload).toString('utf8'));
  assert.deepEqual(decoded, snap);
});
