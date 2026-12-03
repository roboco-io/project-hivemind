import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ComputeOrchestrator,
  parseRegionNetworkRegistry,
} from '../apps/control-plane/src/compute-orchestrator.js';
import type { Ec2SpotTrainerPort } from '../packages/adapters/src/aws-ec2-spot-trainer.js';
import type { S3ObjectPort } from '../packages/adapters/src/aws-s3-artifacts.js';
import { createAwsPublicAmiResolver } from '../packages/adapters/src/aws-ssm-public-ami.js';
import type { CreateComputeJob } from '../packages/contracts/src/compute.js';
import Fastify from 'fastify';
import { registerComputeRoutes } from '../apps/control-plane/src/compute-api.js';
import { ComputeStore } from '../packages/core/src/compute.js';
import { ProjectStore } from '../packages/core/src/projects.js';

const FIVE_REGIONS = ['ap-northeast-2', 'us-east-2', 'us-east-1', 'us-west-2', 'ap-northeast-1'];
const DLAMI_PARAM = '/aws/service/deeplearning/ami/x86_64/base-oss-nvidia-driver-gpu-amazon-linux-2023/latest/ami-id';

type Launch = Parameters<Ec2SpotTrainerPort['launchSpotInstance']>[0];

function jobInput(compute: Partial<CreateComputeJob['compute']>): CreateComputeJob {
  return {
    title: 'Region registry routing',
    workloadId: 'smf-tiny-v1',
    repository: 'roboco-io/silicon-model-factory',
    baseCommit: 'a'.repeat(40),
    compute: {
      region: 'us-east-2',
      instanceType: 'g5.xlarge',
      amiId: 'ami-0123456789abcdef0',
      maxLifetimeMs: 3_600_000,
      maxHourlyPriceUsd: 0.45,
      maxTotalCostMicros: 500_000,
      s3ArtifactPrefix: 'models/smf-tiny-v1/run-registry',
      ...compute,
    },
    releasePolicy: { mode: 's3_artifact_only', visibility: 'private', releaseCheckCommand: ['node', 'tools/release-check.mjs'] },
  };
}

function fakeEc2(failRegions: Record<string, string> = {}) {
  const launches: Launch[] = [];
  const port: Ec2SpotTrainerPort = {
    async launchSpotInstance(input) {
      launches.push(input);
      const failure = failRegions[input.region];
      if (failure) throw new Error(failure);
      return {
        region: input.region,
        availabilityZone: `${input.region}a`,
        instanceId: `i-${String(launches.length).padStart(17, '0')}`,
        instanceType: input.instanceType,
        amiId: input.amiId,
        state: 'pending',
      };
    },
    async describeInstance() {
      throw new Error('not used');
    },
    async terminateInstance(_region, instanceId) {
      return { instanceId, state: 'terminated' };
    },
    async sweepExpiredSpotInstances(region) {
      return { region, checkedCount: 0, terminated: [] };
    },
  };
  return { port, launches };
}

const emptyS3: S3ObjectPort = {
  async putObject() {
    throw new Error('not used');
  },
  async getObject(key) {
    throw new Error(`NoSuchKey: ${key}`);
  },
};

test('parseRegionNetworkRegistry accepts valid entries and fails closed on bad regions, fields and IDs', () => {
  assert.equal(parseRegionNetworkRegistry(undefined, FIVE_REGIONS), undefined);
  assert.equal(parseRegionNetworkRegistry('  ', FIVE_REGIONS), undefined);
  const parsed = parseRegionNetworkRegistry(
    JSON.stringify({
      'us-east-1': {
        subnetIds: ['subnet-067ecf91041a44411'],
        securityGroupIds: ['sg-02c88111a9073a681'],
        amiSsmParameter: DLAMI_PARAM,
      },
      'us-west-2': { amiId: 'ami-0aaaaaaaaaaaaaaa1' },
    }),
    FIVE_REGIONS,
  );
  assert.deepEqual(parsed?.['us-east-1'], {
    subnetIds: ['subnet-067ecf91041a44411'],
    securityGroupIds: ['sg-02c88111a9073a681'],
    amiSsmParameter: DLAMI_PARAM,
  });
  assert.deepEqual(parsed?.['us-west-2'], { amiId: 'ami-0aaaaaaaaaaaaaaa1' });

  const bad: [string, RegExp][] = [
    ['not json', /not valid JSON/],
    ['[]', /object keyed by region/],
    [JSON.stringify({ 'eu-west-1': {} }), /outside the allowlist/],
    [JSON.stringify({ 'us-east-1': { subnetIds: ['subnet-XYZ'] } }), /Invalid us-east-1\.subnetIds/],
    [JSON.stringify({ 'us-east-1': { subnetIds: [] } }), /1\.\.8/],
    [JSON.stringify({ 'us-east-1': { securityGroupIds: ['subnet-067ecf91041a44411'] } }), /securityGroupIds/],
    [JSON.stringify({ 'us-east-1': { amiId: 'ami-nope' } }), /amiId/],
    [JSON.stringify({ 'us-east-1': { amiSsmParameter: '/hivemind/private/ami' } }), /amiSsmParameter/],
    [JSON.stringify({ 'us-east-1': { amiSsmParameter: '/aws/service/../x' } }), /amiSsmParameter/],
    [JSON.stringify({ 'us-east-1': { instanceProfileArn: 'x' } }), /unknown field/],
  ];
  for (const [raw, pattern] of bad) {
    assert.throws(() => parseRegionNetworkRegistry(raw, FIVE_REGIONS), pattern, raw);
  }
});

test('registry supplies subnet, SG and SSM-resolved AMI for a non-primary region; capacity failover walks registry subnets', async () => {
  const store = new ComputeStore(':memory:', { globalBudgetCapMicros: 1_000_000 });
  const ec2 = fakeEc2({ 'us-east-2': 'InsufficientInstanceCapacity: no g5 capacity' });
  const resolved: [string, string][] = [];
  const attempts: { region: string; outcome: string; subnetId?: string }[] = [];
  const orchestrator = new ComputeOrchestrator({
    store,
    ec2: ec2.port,
    s3: emptyS3,
    onPlacementAttempt: (a) => {
      attempts.push({ region: a.region, outcome: a.outcome, ...(a.subnetId ? { subnetId: a.subnetId } : {}) });
      if (a.outcome === 'launched') throw new Error('audit sink failure must be ignored');
    },
    regionNetworks: {
      'us-east-2': { subnetIds: ['subnet-0bedc9f4179d6205f'], securityGroupIds: ['sg-0e3ac45935e27429c'] },
      'us-east-1': {
        subnetIds: ['subnet-067ecf91041a44411', 'subnet-0062d4a4b2c083c5f'],
        securityGroupIds: ['sg-02c88111a9073a681'],
        amiSsmParameter: DLAMI_PARAM,
      },
    },
    amiResolver: {
      async resolveAmiId(region, parameterName) {
        resolved.push([region, parameterName]);
        return 'ami-0bbbbbbbbbbbbbbb2';
      },
    },
  });
  try {
    const job = await store.create(jobInput({ candidateRegions: ['us-east-2', 'us-east-1'] }));
    const launched = await orchestrator.approveAndLaunch(job.id, job.approvalFingerprint, 'ok');

    assert.equal(launched.status, 'running', launched.failureReason ?? '');
    assert.equal(launched.instance?.region, 'us-east-1');
    assert.equal(launched.instance?.amiId, 'ami-0bbbbbbbbbbbbbbb2');
    // Primary region keeps the job's own AMI and takes only network defaults from the registry.
    assert.equal(ec2.launches[0]!.region, 'us-east-2');
    assert.equal(ec2.launches[0]!.amiId, 'ami-0123456789abcdef0');
    assert.equal(ec2.launches[0]!.subnetId, 'subnet-0bedc9f4179d6205f');
    assert.deepEqual(ec2.launches[0]!.securityGroupIds, ['sg-0e3ac45935e27429c']);
    const last = ec2.launches.at(-1)!;
    assert.equal(last.subnetId, 'subnet-067ecf91041a44411');
    assert.deepEqual(last.securityGroupIds, ['sg-02c88111a9073a681']);
    assert.deepEqual(resolved, [['us-east-1', DLAMI_PARAM]]);
    assert.deepEqual(attempts, [
      { region: 'us-east-2', outcome: 'capacity_failover', subnetId: 'subnet-0bedc9f4179d6205f' },
      { region: 'us-east-1', outcome: 'launched', subnetId: 'subnet-067ecf91041a44411' },
    ]);
  } finally {
    await store.close();
  }
});

test('job regionOverrides win over the registry, and a failed AMI lookup skips that region without launching', async () => {
  const store = new ComputeStore(':memory:', { globalBudgetCapMicros: 2_000_000 });
  const ec2 = fakeEc2({ 'us-east-2': 'InsufficientInstanceCapacity' });
  const orchestrator = new ComputeOrchestrator({
    store,
    ec2: ec2.port,
    s3: emptyS3,
    regionNetworks: {
      'us-east-1': { subnetIds: ['subnet-067ecf91041a44411'], amiSsmParameter: DLAMI_PARAM },
      'us-west-2': { subnetIds: ['subnet-0270e259a3b61b6e3'], securityGroupIds: ['sg-03219f5a356b9f260'], amiId: 'ami-0ccccccccccccccc3' },
    },
    amiResolver: {
      async resolveAmiId() {
        throw new Error('AWS SSM GetParameter failed with HTTP 400');
      },
    },
  });
  try {
    const job = await store.create(
      jobInput({
        candidateRegions: ['us-east-2', 'us-east-1', 'us-west-2'],
        regionOverrides: { 'us-west-2': { amiId: 'ami-0ddddddddddddddd4', subnetIds: ['subnet-0db24b6d58afff2b9'] } },
      }),
    );
    const launched = await orchestrator.approveAndLaunch(job.id, job.approvalFingerprint, 'ok');
    assert.equal(launched.status, 'running', launched.failureReason ?? '');
    assert.equal(launched.instance?.region, 'us-west-2');
    assert.deepEqual(ec2.launches.map((l) => l.region), ['us-east-2', 'us-west-2']);
    const last = ec2.launches.at(-1)!;
    assert.equal(last.amiId, 'ami-0ddddddddddddddd4');
    assert.equal(last.subnetId, 'subnet-0db24b6d58afff2b9');
    assert.deepEqual(last.securityGroupIds, ['sg-03219f5a356b9f260']);

    // When every region fails, the AMI lookup failure is reported in the job error.
    const job2 = await store.create(jobInput({ candidateRegions: ['us-east-2', 'us-east-1'], s3ArtifactPrefix: 'models/smf-tiny-v1/run-registry-2' }));
    const failed = await orchestrator.approveAndLaunch(job2.id, job2.approvalFingerprint, 'ok');
    assert.equal(failed.status, 'failed');
    assert.match(failed.failureReason ?? '', /us-east-1: AMI lookup failed/);
  } finally {
    await store.close();
  }
});

test('createAwsPublicAmiResolver signs AmazonSSM.GetParameter per region and rejects non-public names and bad values', async () => {
  const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
  let value: unknown = 'ami-0eeeeeeeeeeeeeee5';
  const resolver = createAwsPublicAmiResolver({
    allowedRegions: FIVE_REGIONS,
    credentials: () => ({ accessKeyId: 'AKIAEXAMPLE123456', secretAccessKey: 'never-leak', sessionToken: 'st' }),
    now: () => Date.parse('2026-11-26T03:00:00.000Z'),
    fetchImpl: async (input, init) => {
      calls.push({ url: String(input), headers: init?.headers as Record<string, string>, body: String(init?.body ?? '') });
      return new Response(JSON.stringify({ Parameter: { Value: value } }), { status: 200 });
    },
  });

  assert.equal(await resolver.resolveAmiId('us-west-2', DLAMI_PARAM), 'ami-0eeeeeeeeeeeeeee5');
  assert.equal(new URL(calls[0]!.url).hostname, 'ssm.us-west-2.amazonaws.com');
  assert.equal(calls[0]!.headers['x-amz-target'], 'AmazonSSM.GetParameter');
  assert.deepEqual(JSON.parse(calls[0]!.body), { Name: DLAMI_PARAM });
  assert.match(calls[0]!.headers.authorization!, /Credential=AKIAEXAMPLE123456\/20261126\/us-west-2\/ssm\/aws4_request/);

  await assert.rejects(() => resolver.resolveAmiId('eu-west-1', DLAMI_PARAM), /region/i);
  await assert.rejects(() => resolver.resolveAmiId('us-west-2', '/hivemind/private/ami'), /public parameter/);
  value = 'not-an-ami';
  await assert.rejects(() => resolver.resolveAmiId('us-west-2', DLAMI_PARAM), /valid AMI ID/);
  assert.equal(calls.length, 2);
});

test('when every subnet has no Spot capacity the job is recorded as failed and its budget is released, however long the AWS messages are', async () => {
  const store = new ComputeStore(':memory:', { globalBudgetCapMicros: 2_000_000 });
  // The real message of 2026-11-27 (g6.xlarge, us-east-2). Three of them joined were longer than the
  // 1000-character limit of the failure reason; recording the failure then threw, and the job stayed
  // `queued` with its budget reserved.
  const awsMessage =
    'AWS EC2 RunInstances failed (InsufficientInstanceCapacity): We currently do not have sufficient g6.xlarge capacity in the Availability Zone you requested (us-east-2a). ' +
    'Our system will be working on provisioning additional capacity. You can currently get g6.xlarge capacity by not specifying an Availability Zone in your request or choosing us-east-2b, us-east-2c.';
  const ec2 = fakeEc2({ 'us-east-2': awsMessage });
  const details: string[] = [];
  const orchestrator = new ComputeOrchestrator({
    store,
    ec2: ec2.port,
    s3: emptyS3,
    onPlacementAttempt: (a) => void details.push(a.detail ?? ''),
    regionNetworks: {
      'us-east-2': { subnetIds: ['subnet-0bedc9f4179d6205f', 'subnet-0c829ce6bf93df89f', 'subnet-051b400e25bc0b9f0', 'subnet-0aaaaaaaaaaaaaaa1'], securityGroupIds: ['sg-0e3ac45935e27429c'] },
    },
  });
  try {
    const job = await store.create(jobInput({}));
    assert.ok(awsMessage.length * 4 > 1000);
    const result = await orchestrator.approveAndLaunch(job.id, job.approvalFingerprint, 'ok');
    assert.equal(ec2.launches.length, 4, 'every subnet was tried');
    assert.equal(result.status, 'failed');
    assert.equal(result.waitReason, null);
    assert.equal(result.cost.settledMicros, 0, 'nothing ran, so nothing is charged');
    assert.equal((await store.ledger()).totalReservedMicros, 0, 'the reservation is released');
    // The stored reason names every attempt by place and AWS error code and fits the field.
    assert.ok(result.failureReason!.length <= 1000);
    assert.match(result.failureReason!, /No Spot capacity for .* in 4 placement attempt\(s\)/);
    assert.equal(result.failureReason!.match(/InsufficientInstanceCapacity/g)!.length, 4);
    assert.match(result.failureReason!, /us-east-2\/subnet-051b400e25bc0b9f0: InsufficientInstanceCapacity/);
    // The full AWS text is still available in the placement log events.
    assert.ok(details.every((d) => d.includes('provisioning additional capacity')));
  } finally {
    await store.close();
  }
});

test('recording a failure never fails on its own length', async () => {
  const store = new ComputeStore(':memory:', { globalBudgetCapMicros: 2_000_000 });
  try {
    const job = await store.create(jobInput({}));
    const failed = await store.fail(job.id, 'x'.repeat(5000), 'd'.repeat(5000));
    assert.equal(failed.status, 'failed');
    assert.equal(failed.failureReason!.length, 1000);
    assert.ok(failed.failureReason!.endsWith('…'));
    assert.equal(failed.diagnostics.at(-1)!.length, 1000);
  } finally {
    await store.close();
  }
});

test('a fallback instance type is tried in every region after the first type found no capacity anywhere', async () => {
  const store = new ComputeStore(':memory:');
  const ec2 = fakeEc2();
  const launch = ec2.port.launchSpotInstance.bind(ec2.port);
  ec2.port.launchSpotInstance = async (input, signal) => {
    if (input.instanceType === 'g4dn.xlarge') {
      ec2.launches.push(input);
      throw new Error('AWS EC2 RunInstances failed (InsufficientInstanceCapacity): no capacity');
    }
    return launch(input, signal);
  };
  const regionNetworks = {
    'us-east-2': { subnetIds: ['subnet-0bedc9f4179d6205f'], securityGroupIds: ['sg-0e3ac45935e27429c'] },
    'us-east-1': { subnetIds: ['subnet-067ecf91041a44411'], securityGroupIds: ['sg-02c88111a9073a681'], amiId: 'ami-0bbbbbbbbbbbbbbb2' },
  };
  const orchestrator = new ComputeOrchestrator({ store, ec2: ec2.port, s3: emptyS3, regionNetworks });
  try {
    const job = await store.create(jobInput({ instanceType: 'g4dn.xlarge', fallbackInstanceTypes: ['G6.xlarge', 'g4dn.xlarge'], candidateRegions: ['us-east-2', 'us-east-1'] }));
    assert.deepEqual(job.compute.fallbackInstanceTypes, ['g6.xlarge'], 'normalized; the first type is not repeated');
    const plain = await store.create(jobInput({ instanceType: 'g4dn.xlarge', candidateRegions: ['us-east-2', 'us-east-1'], s3ArtifactPrefix: 'models/smf-tiny-v1/run-plain' }));
    assert.notEqual(job.approvalFingerprint, plain.approvalFingerprint, 'fallback types are part of what is approved');

    const launched = await orchestrator.approveAndLaunch(job.id, job.approvalFingerprint, 'ok');
    assert.equal(launched.status, 'running', launched.failureReason ?? '');
    assert.equal(launched.instance?.instanceType, 'g6.xlarge');
    assert.deepEqual(ec2.launches.map((l) => `${l.instanceType}@${l.region}`), ['g4dn.xlarge@us-east-2', 'g4dn.xlarge@us-east-1', 'g6.xlarge@us-east-2']);

    // When no type has capacity, the reason names every type.
    ec2.port.launchSpotInstance = async () => { throw new Error('AWS EC2 RunInstances failed (InsufficientInstanceCapacity): no capacity'); };
    const none = await store.create(jobInput({ instanceType: 'g4dn.xlarge', fallbackInstanceTypes: ['g6.xlarge'], candidateRegions: ['us-east-2', 'us-east-1'], s3ArtifactPrefix: 'models/smf-tiny-v1/run-none' }));
    const failed = await orchestrator.approveAndLaunch(none.id, none.approvalFingerprint, 'ok');
    assert.equal(failed.status, 'failed');
    assert.match(failed.failureReason!, /No Spot capacity for g4dn\.xlarge, g6\.xlarge in 4 placement attempt\(s\)/);
    assert.match(failed.failureReason!, /g6\.xlarge us-east-1\/subnet-067ecf91041a44411: InsufficientInstanceCapacity/);

    await assert.rejects(store.create(jobInput({ fallbackInstanceTypes: ['a.b', 'c.d', 'e.f', 'g.h', 'i.j'] })), /at most 4/);
    await assert.rejects(store.create(jobInput({ fallbackInstanceTypes: ['not a type'] })), /Invalid fallback/);
  } finally {
    await store.close();
  }
});

test('a job that names no candidate regions gets every region the registry can launch in; a listed set is kept', async () => {
  const store = new ComputeStore(':memory:');
  const orchestrator = new ComputeOrchestrator({
    store,
    ec2: fakeEc2().port,
    s3: emptyS3,
    regionNetworks: {
      'ap-northeast-2': { amiSsmParameter: DLAMI_PARAM },
      'us-east-2': { subnetIds: ['subnet-0bedc9f4179d6205f'] },
      'us-east-1': { subnetIds: ['subnet-067ecf91041a44411'] },
      'us-west-2': { subnetIds: ['subnet-006db27c1474a743f'] },
    },
  });
  assert.deepEqual(orchestrator.defaultCandidateRegions(), ['us-east-2', 'us-east-1', 'us-west-2'], 'a region without subnets is left out');
  const app = Fastify();
  const projects = new ProjectStore(':memory:');
  const token = 't'.repeat(32);
  registerComputeRoutes(app, { auth: { operatorToken: token, workerToken: 'w'.repeat(32), projects }, store, projects, orchestrator });
  const post = async (compute: Partial<CreateComputeJob['compute']>) =>
    (await app.inject({ method: 'POST', url: '/api/compute/jobs', headers: { authorization: `Bearer ${token}` }, payload: jobInput(compute) })).json() as { compute: CreateComputeJob['compute'] };
  try {
    assert.deepEqual((await post({ region: 'us-east-1' })).compute.candidateRegions, ['us-east-1', 'us-east-2', 'us-west-2'], 'the named region stays first');
    assert.deepEqual((await post({ candidateRegions: ['us-east-2'], s3ArtifactPrefix: 'models/smf-tiny-v1/run-pinned' })).compute.candidateRegions, ['us-east-2'], 'a listed set pins the job');
    // Fallback types: filled when the request names none, kept when it names some, absent when it sends [].
    assert.deepEqual((await post({ s3ArtifactPrefix: 'models/smf-tiny-v1/run-f1' })).compute.fallbackInstanceTypes, ['g6.xlarge'], 'g5 falls back to g6');
    assert.deepEqual((await post({ instanceType: 'g4dn.2xlarge', s3ArtifactPrefix: 'models/smf-tiny-v1/run-f2' })).compute.fallbackInstanceTypes, ['g6.2xlarge', 'g5.2xlarge']);
    assert.deepEqual((await post({ instanceType: 'g6.xlarge', s3ArtifactPrefix: 'models/smf-tiny-v1/run-f3' })).compute.fallbackInstanceTypes, ['g5.xlarge'], 'never a type with less GPU memory');
    assert.equal((await post({ instanceType: 'c7i.4xlarge', s3ArtifactPrefix: 'models/smf-tiny-v1/run-f4' })).compute.fallbackInstanceTypes, undefined, 'no default for CPU types');
    assert.equal((await post({ fallbackInstanceTypes: [], s3ArtifactPrefix: 'models/smf-tiny-v1/run-f5' })).compute.fallbackInstanceTypes, undefined, 'an empty list opts out');
    assert.deepEqual((await post({ fallbackInstanceTypes: ['g4dn.xlarge'], s3ArtifactPrefix: 'models/smf-tiny-v1/run-f6' })).compute.fallbackInstanceTypes, ['g4dn.xlarge']);
  } finally {
    await app.close();
    await store.close();
    await projects.close();
  }
});

test("a job that names another region's AMI in its primary region launches there with the registry's AMI", async () => {
  // 2026-12-03: SMF named ap-northeast-2 as the region and kept the us-east-2 AMI ID; the launch ended
  // with InvalidAMIID.NotFound and no other region was tried.
  const store = new ComputeStore(':memory:');
  const ec2 = fakeEc2();
  const launch = ec2.port.launchSpotInstance.bind(ec2.port);
  ec2.port.launchSpotInstance = async (input, signal) => {
    if (input.amiId === 'ami-0123456789abcdef0' && input.region !== 'us-east-2') {
      ec2.launches.push(input);
      throw new Error("AWS EC2 RunInstances failed (InvalidAMIID.NotFound): The image id '[ami-0123456789abcdef0]' does not exist");
    }
    return launch(input, signal);
  };
  const attempts: string[] = [];
  const networks = (seoul: object) => ({
    'ap-northeast-2': { subnetIds: ['subnet-0aaaaaaaaaaaaaaa1', 'subnet-0aaaaaaaaaaaaaaa2'], ...seoul },
    'us-east-2': { subnetIds: ['subnet-0bedc9f4179d6205f'] },
  });
  try {
    const orchestrator = new ComputeOrchestrator({
      store, ec2: ec2.port, s3: emptyS3,
      onPlacementAttempt: (a) => void attempts.push(`${a.region}:${a.outcome}`),
      regionNetworks: networks({ amiSsmParameter: DLAMI_PARAM }),
      amiResolver: { async resolveAmiId() { return 'ami-0bbbbbbbbbbbbbbb2'; } },
    });
    const job = await store.create(jobInput({ region: 'ap-northeast-2', candidateRegions: ['ap-northeast-2', 'us-east-2'] }));
    const launched = await orchestrator.approveAndLaunch(job.id, job.approvalFingerprint, 'ok');
    assert.equal(launched.status, 'running', launched.failureReason ?? '');
    assert.equal(launched.instance?.region, 'ap-northeast-2');
    assert.equal(launched.instance?.amiId, 'ami-0bbbbbbbbbbbbbbb2');
    assert.deepEqual(attempts, ['ap-northeast-2:ami_not_in_region', 'ap-northeast-2:launched']);
    assert.equal(ec2.launches.at(-1)!.subnetId, ec2.launches[0]!.subnetId, 'the same subnet is tried again with the registry AMI');

    // Without a registry AMI the region is skipped once and the next region is tried.
    ec2.launches.length = 0;
    const bare = new ComputeOrchestrator({ store, ec2: ec2.port, s3: emptyS3, regionNetworks: networks({}) });
    const job2 = await store.create(jobInput({ region: 'ap-northeast-2', candidateRegions: ['ap-northeast-2', 'us-east-2'], s3ArtifactPrefix: 'models/smf-tiny-v1/run-ami2' }));
    const second = await bare.approveAndLaunch(job2.id, job2.approvalFingerprint, 'ok');
    assert.equal(second.status, 'running', second.failureReason ?? '');
    assert.deepEqual(ec2.launches.map((l) => l.region), ['ap-northeast-2', 'us-east-2']);
  } finally {
    await store.close();
  }
});

test("a job's own SSM parameter names its image in other regions and wins over the registry default", async () => {
  const store = new ComputeStore(':memory:', { globalBudgetCapMicros: 2_000_000 });
  const JOB_PARAM = '/aws/service/deeplearning/ami/x86_64/oss-nvidia-driver-gpu-pytorch-2.6-amazon-linux-2023/latest/ami-id';
  const ec2 = fakeEc2({ 'us-east-2': 'InsufficientInstanceCapacity' });
  const lookups: string[] = [];
  const orchestrator = new ComputeOrchestrator({
    store,
    ec2: ec2.port,
    s3: emptyS3,
    regionNetworks: {
      'us-east-1': { subnetIds: ['subnet-067ecf91041a44411'], amiId: 'ami-0ccccccccccccccc3' },
    },
    amiResolver: {
      async resolveAmiId(region, name) {
        lookups.push(`${region} ${name}`);
        return 'ami-0fffffffffffffff6';
      },
    },
  });
  try {
    const job = await store.create(jobInput({ candidateRegions: ['us-east-2', 'us-east-1'], amiSsmParameter: JOB_PARAM }));
    assert.equal(job.compute.amiSsmParameter, JOB_PARAM);
    const launched = await orchestrator.approveAndLaunch(job.id, job.approvalFingerprint, 'ok');
    assert.equal(launched.status, 'running', launched.failureReason ?? '');
    // The primary region keeps the job's amiId; the other region uses the job's parameter, not the registry AMI.
    assert.equal(ec2.launches[0]!.amiId, job.compute.amiId);
    assert.equal(ec2.launches.at(-1)!.region, 'us-east-1');
    assert.equal(ec2.launches.at(-1)!.amiId, 'ami-0fffffffffffffff6');
    assert.deepEqual(lookups, [`us-east-1 ${JOB_PARAM}`]);

    // The parameter is part of what the operator approves.
    const otherStore = new ComputeStore(':memory:', { globalBudgetCapMicros: 2_000_000 });
    try {
      const same = await otherStore.create(jobInput({ candidateRegions: ['us-east-2', 'us-east-1'], amiSsmParameter: JOB_PARAM }));
      assert.equal(same.approvalFingerprint, job.approvalFingerprint);
    } finally {
      await otherStore.close();
    }
    const otherStore2 = new ComputeStore(':memory:', { globalBudgetCapMicros: 2_000_000 });
    try {
      const without = await otherStore2.create(jobInput({ candidateRegions: ['us-east-2', 'us-east-1'] }));
      assert.notEqual(without.approvalFingerprint, job.approvalFingerprint);
    } finally {
      await otherStore2.close();
    }

    await assert.rejects(
      store.create(jobInput({ amiSsmParameter: '/my/private/parameter', s3ArtifactPrefix: 'models/smf-tiny-v1/run-job-param-3' })),
      /public SSM parameter under \/aws\/service\//,
    );
  } finally {
    await store.close();
  }
});

test("a job's own image is not replaced by the registry image when it does not exist in the region", async () => {
  const store = new ComputeStore(':memory:', { globalBudgetCapMicros: 2_000_000 });
  const launches: Launch[] = [];
  const ec2 = fakeEc2();
  ec2.port.launchSpotInstance = async (input) => {
    launches.push(input);
    if (input.region === 'us-east-2') throw new Error('InsufficientInstanceCapacity');
    throw new Error(`AWS EC2 RunInstances failed (InvalidAMIID.NotFound): The image id '[${input.amiId}]' does not exist`);
  };
  const orchestrator = new ComputeOrchestrator({
    store,
    ec2: ec2.port,
    s3: emptyS3,
    regionNetworks: { 'us-east-1': { subnetIds: ['subnet-067ecf91041a44411'], amiId: 'ami-0ccccccccccccccc3' } },
  });
  try {
    const job = await store.create(
      jobInput({ candidateRegions: ['us-east-2', 'us-east-1'], regionOverrides: { 'us-east-1': { amiId: 'ami-0ddddddddddddddd4' } } }),
    );
    const failed = await orchestrator.approveAndLaunch(job.id, job.approvalFingerprint, 'ok');
    assert.equal(failed.status, 'failed');
    assert.deepEqual(launches.filter((l) => l.region === 'us-east-1').map((l) => l.amiId), ['ami-0ddddddddddddddd4']);
  } finally {
    await store.close();
  }
});
