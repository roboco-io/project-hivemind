import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import Fastify from 'fastify';
import { registerComputeRoutes } from '../apps/control-plane/src/compute-api.js';
import { ComputeOrchestrator } from '../apps/control-plane/src/compute-orchestrator.js';
import { mayResend } from '../apps/mcp-server/src/control-plane-call.js';
import { createHivemindMcpServer } from '../apps/mcp-server/src/server.js';
import { AwsEc2SpotTrainer, Ec2LaunchOutcomeUnknownError, type Ec2SpotTrainerPort } from '../packages/adapters/src/aws-ec2-spot-trainer.js';
import type { S3ObjectPort } from '../packages/adapters/src/aws-s3-artifacts.js';
import type { CreateComputeJob } from '../packages/contracts/src/compute.js';
import { ComputeStore } from '../packages/core/src/compute.js';
import { ProjectStore } from '../packages/core/src/projects.js';
import { DomainError } from '../packages/core/src/store.js';

const OP = 'operator-token-approve-outcome-0001';
const SUBNETS = ['subnet-0bedc9f4179d6205f', 'subnet-067ecf91041a44411'];

function jobInput(overrides: Partial<CreateComputeJob> = {}, compute: Partial<CreateComputeJob['compute']> = {}): CreateComputeJob {
  return {
    title: 'Approve outcome',
    workloadId: 'approve-outcome',
    repository: 'roboco-io/project-hivemind',
    baseCommit: 'a'.repeat(40),
    compute: {
      region: 'us-east-2',
      candidateRegions: ['us-east-2'],
      instanceType: 'g5.xlarge',
      fallbackInstanceTypes: [],
      amiId: 'ami-0123456789abcdef0',
      maxLifetimeMs: 3_600_000,
      maxHourlyPriceUsd: 0.45,
      maxTotalCostMicros: 500_000,
      s3ArtifactPrefix: 'models/approve-outcome/run-1',
      ...compute,
    },
    releasePolicy: { mode: 's3_artifact_only', visibility: 'private', releaseCheckCommand: ['node', 'check.mjs'] },
    ...overrides,
  };
}

const emptyS3: S3ObjectPort = {
  async putObject() { throw new Error('not used'); },
  async getObject(key) { throw new Error(`NoSuchKey: ${key}`); },
};

function harness(t: TestContext, options: { launch?: (region: string) => Promise<void>; budgetMicros?: number; regionNetworks?: Record<string, { subnetIds: string[] }> } = {}) {
  const store = new ComputeStore(':memory:', { globalBudgetCapMicros: options.budgetMicros ?? 5_000_000 });
  const projects = new ProjectStore(':memory:');
  const launches: { region: string; subnetId?: string }[] = [];
  const terminated: string[] = [];
  const outcomes: string[] = [];
  const ec2: Ec2SpotTrainerPort = {
    async launchSpotInstance(input) {
      launches.push({ region: input.region, ...(input.subnetId ? { subnetId: input.subnetId } : {}) });
      const instanceId = `i-${String(launches.length).padStart(17, '0')}`;
      await options.launch?.(input.region);
      return { region: input.region, availabilityZone: null, instanceId, instanceType: input.instanceType, amiId: input.amiId, state: 'pending' };
    },
    async describeInstance() { throw new Error('not used'); },
    async terminateInstance(_region, instanceId) { terminated.push(instanceId); return { instanceId, state: 'terminated' }; },
    async sweepExpiredSpotInstances(region) { return { region, checkedCount: 0, terminated: [] }; },
  };
  const orchestrator = new ComputeOrchestrator({
    store, ec2, s3: emptyS3,
    onPlacementAttempt: (a) => { outcomes.push(a.outcome); },
    ...(options.regionNetworks ? { regionNetworks: options.regionNetworks } : {}),
  });
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) =>
    error instanceof DomainError ? reply.code(error.statusCode).send({ error: error.message }) : reply.code(500).send({ error: 'Internal server error' }));
  registerComputeRoutes(app, { auth: { operatorToken: OP, workerToken: 'worker-token-approve-outcome-0001', projects }, store, projects, orchestrator });
  t.after(async () => { await app.close(); await store.close(); await projects.close(); });
  /** Like fetch: the caller's signal ends the wait, not the work on the server. */
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => { headers[key] = value; });
    const answer = app.inject({
      method: (init?.method ?? 'GET') as 'GET' | 'POST',
      url: url.pathname + url.search,
      headers,
      ...(typeof init?.body === 'string' ? { payload: init.body } : {}),
    }).then((res) => new Response(res.body, { status: res.statusCode, headers: { 'content-type': 'application/json' } }));
    const aborted = new Promise<never>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)));
    return Promise.race([answer, aborted]);
  };
  return { store, orchestrator, app, launches, terminated, outcomes, fetchImpl };
}

async function mcp(t: TestContext, fetchImpl: typeof fetch) {
  const server = createHivemindMcpServer({ apiUrl: 'http://127.0.0.1:4310', operatorToken: OP, profile: 'compute', fetchImpl });
  const client = new Client({ name: 'approve-outcome', version: '0.1.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  t.after(async () => { await client.close(); await server.close(); });
  return async (name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: args })) as { isError?: boolean; _meta?: unknown; content: { text: string }[]; structuredContent?: any };
}

/** One "second" of every AbortSignal.timeout becomes 10 ms, so real limits are exercised in a short test. */
const SECOND = 10;
function shortenTimeouts(t: TestContext) {
  const real = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => real((ms / 1000) * SECOND));
}
const seconds = (n: number) => new Promise<void>((resolve) => { setTimeout(resolve, n * SECOND); });

test('a launch that takes longer than 15 seconds is reported as launched', async (t) => {
  shortenTimeouts(t);
  const h = harness(t, { launch: () => seconds(22) });
  const job = await h.store.create(jobInput());
  const call = await mcp(t, h.fetchImpl);
  const result = await call('hivemind_compute_approve', { jobId: job.id, approvalFingerprint: job.approvalFingerprint, reason: 'ok' });
  assert.equal(result.isError, undefined, JSON.stringify(result));
  assert.equal(result.structuredContent.status, 'running');
  assert.equal(h.launches.length, 1);
});

test('when no answer comes in time the caller gets "unknown", and approving again does not launch a second instance', async (t) => {
  shortenTimeouts(t);
  let finish!: () => void;
  const held = new Promise<void>((resolve) => { finish = resolve; });
  const h = harness(t, { launch: () => held });
  const job = await h.store.create(jobInput());
  const call = await mcp(t, h.fetchImpl);
  const args = { jobId: job.id, approvalFingerprint: job.approvalFingerprint, reason: 'ok' };
  const first = await call('hivemind_compute_approve', args);
  assert.equal(first.isError, true);
  assert.equal(first.structuredContent.outcome, 'unknown');
  assert.match(first.content[0]!.text, /결과를 알 수 없습니다.*새로 등록하지 마세요.*hivemind_compute_get/);
  assert.equal(first._meta, undefined, 'the internal marker stays inside the server');

  const again = await call('hivemind_compute_approve', args);
  assert.equal(again.isError, undefined, JSON.stringify(again));
  assert.equal(again.structuredContent.status, 'queued', 'still launching');
  finish();
  for (let i = 0; i < 50 && (await h.store.get(job.id)).status !== 'running'; i += 1) await seconds(1);
  assert.equal((await call('hivemind_compute_approve', args)).structuredContent.status, 'running');
  assert.equal((await call('hivemind_compute_request_approval', { jobId: job.id, approvalFingerprint: job.approvalFingerprint })).structuredContent.alreadyApproved, true);
  assert.equal(h.launches.length, 1);
  assert.equal((await h.store.get(job.id)).approvalDecisions?.length, 1, 'a repeated approval is not a new decision');
});

test('two approvals at the same moment launch one instance', async (t) => {
  const h = harness(t, { launch: () => seconds(1) });
  const job = await h.store.create(jobInput());
  const approve = () => h.app.inject({
    method: 'POST', url: `/api/compute/jobs/${job.id}/approve`, headers: { authorization: `Bearer ${OP}` },
    payload: { approvalFingerprint: job.approvalFingerprint, reason: 'ok' },
  });
  const answers = await Promise.all([approve(), approve()]);
  assert.deepEqual(answers.map((a) => a.statusCode), [200, 200]);
  const direct = await h.store.create(jobInput({ title: 'direct' }));
  await Promise.all([1, 2, 3].map(() => h.orchestrator.approveAndLaunch(direct.id, direct.approvalFingerprint, 'ok')));
  assert.equal(h.launches.length, 2, 'one instance per job');
});

test('a refusal is distinct from "unknown", shows its reason, and hides secrets', async (t) => {
  const h = harness(t, { budgetMicros: 100_000 });
  const job = await h.store.create(jobInput());
  const call = await mcp(t, h.fetchImpl);
  const over = await call('hivemind_compute_approve', { jobId: job.id, approvalFingerprint: job.approvalFingerprint, reason: 'ok' });
  assert.deepEqual([over.isError, over.structuredContent.outcome, over.structuredContent.httpStatus], [true, 'rejected', 409]);
  assert.match(over.content[0]!.text, /Central cost cap exceeded/);
  const wrong = await call('hivemind_compute_approve', { jobId: job.id, approvalFingerprint: 'f'.repeat(64), reason: 'ok' });
  assert.match(wrong.content[0]!.text, /거절.*approvalFingerprint does not match/);
  assert.equal(h.launches.length, 0);

  const leaking = await mcp(t, (async () => new Response(JSON.stringify({ error: `bad Bearer ${OP}` }), { status: 400 })) as typeof fetch);
  const text = JSON.stringify(await leaking('hivemind_compute_cancel', { jobId: job.id, reason: 'x' }));
  assert.equal(text.includes(OP), false);

  const invalid = await call('hivemind_compute_approve', { jobId: job.id, [`secret-${OP}`]: 1 });
  assert.equal(JSON.stringify(invalid).includes(OP), false, 'schema errors stay generic');
});

test('connection failures: refused means not sent, a dropped connection means unknown, and only safe requests are sent again', async (t) => {
  const failing = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) });
  const args = { jobId: `cmp-${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}`, approvalFingerprint: 'a'.repeat(64), reason: 'ok' };
  for (const [code, outcome] of [['ECONNREFUSED', 'not_sent'], ['UND_ERR_SOCKET', 'unknown']] as const) {
    const call = await mcp(t, (async () => { throw failing(code); }) as typeof fetch);
    assert.equal((await call('hivemind_compute_approve', args)).structuredContent.outcome, outcome);
    assert.equal((await call('hivemind_delivery_approve', { approvalFingerprint: args.approvalFingerprint, reason: 'ok', taskId: args.jobId.replace('cmp', 'dlv') })).structuredContent.outcome, outcome);
  }
  const broken = await mcp(t, (async () => new Response('{}', { status: 502 })) as typeof fetch);
  assert.equal((await broken('hivemind_compute_approve', args)).structuredContent.outcome, 'unknown');
  assert.equal(mayResend({ method: 'POST' }, failing('UND_ERR_SOCKET')), false);
  assert.equal(mayResend({ method: 'POST' }, failing('ECONNREFUSED')), true);
  assert.equal(mayResend({ method: 'GET' }, failing('UND_ERR_SOCKET')), true);
});

test('Spot quota and Spot capacity are recorded as different reasons', async (t) => {
  const networks = { 'us-east-2': { subnetIds: SUBNETS }, 'us-west-2': { subnetIds: SUBNETS } };
  const quota = 'AWS EC2 RunInstances failed (MaxSpotInstanceCountExceeded): Max spot instance count exceeded';
  const capacity = 'AWS EC2 RunInstances failed (InsufficientInstanceCapacity): none';
  const run = async (launch: (region: string) => Promise<void>) => {
    const h = harness(t, { launch, regionNetworks: networks });
    const job = await h.store.create(jobInput({}, { candidateRegions: ['us-east-2', 'us-west-2'] }));
    return { h, job: await h.orchestrator.approveAndLaunch(job.id, job.approvalFingerprint, 'ok') };
  };
  const all = await run(async () => { throw new Error(quota); });
  assert.match(all.job.failureReason!, /Spot vCPU quota exceeded for g5\.xlarge in us-east-2, us-west-2/);
  assert.doesNotMatch(all.job.failureReason!, /No Spot capacity/);
  assert.deepEqual(all.h.outcomes, ['quota_exceeded', 'quota_exceeded'], 'one attempt per region');
  const mixed = await run(async (region) => { throw new Error(region === 'us-east-2' ? quota : capacity); });
  assert.match(mixed.job.failureReason!, /No Spot capacity for g5\.xlarge \(Spot vCPU quota exceeded in us-east-2\)/);
  const none = await run(async () => { throw new Error(capacity); });
  assert.match(none.job.failureReason!, /No Spot capacity for g5\.xlarge in 4 placement/);
  assert.doesNotMatch(none.job.failureReason!, /quota/);
});

test('an instance that finishes launching after its job was cancelled is terminated', async (t) => {
  let started!: () => void;
  let finish!: () => void;
  const launching = new Promise<void>((resolve) => { started = resolve; });
  const held = new Promise<void>((resolve) => { finish = resolve; });
  const h = harness(t, { launch: () => { started(); return held; } });
  const job = await h.store.create(jobInput());
  const approval = h.orchestrator.approveAndLaunch(job.id, job.approvalFingerprint, 'ok');
  await launching;
  await h.orchestrator.cancelJob(job.id, 'stop');
  finish();
  assert.equal((await approval).status, 'cancelled');
  assert.deepEqual(h.terminated, ['i-00000000000000001']);
});

test('after the launch deadline no further launch request is sent', async (t) => {
  const deadline = new AbortController();
  const h = harness(t, {
    regionNetworks: { 'us-east-2': { subnetIds: SUBNETS } },
    launch: async () => { deadline.abort(); throw new Error('RunInstances failed (InsufficientInstanceCapacity): none'); },
  });
  const job = await h.store.create(jobInput());
  const failed = await h.orchestrator.approveAndLaunch(job.id, job.approvalFingerprint, 'ok', deadline.signal);
  assert.equal(h.launches.length, 1);
  assert.match(failed.failureReason!, /launch deadline reached after 1 placement attempt.*no instance was started/);
});

test('RunInstances ignores the caller deadline and repeats an unanswered request with the same client token', async () => {
  const ok = '<RunInstancesResponse><instancesSet><item><instanceId>i-0123456789abcdef0</instanceId><instanceState><name>pending</name></instanceState></item></instancesSet></RunInstancesResponse>';
  const error = (code: string) => new Response(`<Response><Errors><Error><Code>${code}</Code><Message>m</Message></Error></Errors></Response>`, { status: 500 });
  const run = async (answers: (() => Response)[], maxPrice = 0.45) => {
    const tokens: string[] = [];
    const ec2 = new AwsEc2SpotTrainer({
      allowedRegions: ['us-east-2'],
      credentials: () => ({ accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'example' }),
      fetchImpl: (async (_url: unknown, init: RequestInit) => {
        assert.equal(init.signal?.aborted, false);
        tokens.push(new URLSearchParams(String(init.body)).get('ClientToken') ?? '');
        return answers[tokens.length - 1]!();
      }) as typeof fetch,
    });
    const launched = await ec2.launchSpotInstance(
      { jobId: 'cmp-1', region: 'us-east-2', instanceType: 'g5.xlarge', amiId: 'ami-0123456789abcdef0', maxHourlyPriceUsd: maxPrice, expiresAtIso: '2026-12-26T00:00:00.000Z' },
      AbortSignal.abort(),
    ).then((r) => r.instanceId, (e: Error) => e.message);
    return { tokens, launched };
  };
  const drop = () => { throw new TypeError('fetch failed'); };
  const recovered = await run([drop, () => new Response(ok)]);
  assert.equal(recovered.launched, 'i-0123456789abcdef0');
  assert.match(recovered.tokens[0]!, /^[a-f0-9]{64}$/);
  assert.equal(recovered.tokens[0], recovered.tokens[1]);
  assert.notEqual((await run([() => new Response(ok)], 0.5)).tokens[0], recovered.tokens[0], 'a different request has a different token');
  assert.match((await run([drop, () => error('InternalError'), drop])).launched, /launch outcome unknown in us-east-2: an instance may be running/);
  assert.match((await run([drop, () => error('RequestLimitExceeded'), () => new Response('<r/>')])).launched, /launch outcome unknown/, 'throttling of the repeat proves nothing');
  assert.match((await run([drop, () => error('InsufficientInstanceCapacity')])).launched, /InsufficientInstanceCapacity/);
  const lookedUp = await run([drop, drop, () => new Response(`<r><reservationSet><item>${ok}</item></reservationSet></r>`)]);
  assert.equal(lookedUp.launched, 'i-0123456789abcdef0', 'the lookup by client token adopts the instance');
  const refused = await run([() => error('InsufficientInstanceCapacity')]);
  assert.equal(refused.tokens.length, 1, 'a clear refusal is not repeated');
  assert.match(refused.launched, /InsufficientInstanceCapacity/);
});

test('idempotencyKey returns the unfinished job, refuses a changed specification, and is free again afterwards', async (t) => {
  const h = harness(t);
  const call = await mcp(t, h.fetchImpl);
  const input = { ...jobInput({ idempotencyKey: 'bench-7' }) } as unknown as Record<string, unknown>;
  const [one, two] = await Promise.all([call('hivemind_compute_create', input), call('hivemind_compute_create', input)]);
  const job = one.structuredContent.job;
  assert.equal(two.structuredContent.job.id, job.id);
  assert.equal(one.structuredContent.launchApproved, false);
  await call('hivemind_compute_approve', { jobId: job.id, approvalFingerprint: job.approvalFingerprint, reason: 'ok' });
  const running = (await call('hivemind_compute_create', input)).structuredContent;
  assert.deepEqual([running.job.id, running.job.status, running.launchApproved], [job.id, 'running', true]);

  const changed = await call('hivemind_compute_create', jobInput({ idempotencyKey: 'bench-7' }, { maxTotalCostMicros: 400_000 }) as unknown as Record<string, unknown>);
  assert.match(changed.content[0]!.text, /거절.*different specification/);
  const plain = await h.store.create(jobInput());
  assert.equal(plain.approvalFingerprint, job.approvalFingerprint, 'the key is not part of the fingerprint');
  await assert.rejects(() => h.store.create(jobInput({ idempotencyKey: 'has space' })), /Invalid idempotencyKey/);

  await h.orchestrator.cancelJob(job.id, 'done');
  assert.notEqual((await call('hivemind_compute_create', input)).structuredContent.job.id, job.id);
});

test('a launch recorded by another Control Plane is kept, and only the extra instance is terminated', async (t) => {
  let jobId = '';
  const h = harness(t, {
    launch: async () => {
      await h.store.recordInstanceLaunched(jobId, {
        region: 'us-east-2', availabilityZone: null, instanceId: 'i-0aaaaaaaaaaaaaaaa', instanceType: 'g5.xlarge',
        amiId: 'ami-0123456789abcdef0', expiresAt: '2099-01-01T00:00:00.000Z', nextWakeAt: '2099-01-01T00:00:00.000Z',
      });
    },
  });
  const job = await h.store.create(jobInput());
  jobId = job.id;
  const result = await h.orchestrator.approveAndLaunch(job.id, job.approvalFingerprint, 'ok');
  assert.deepEqual([result.status, result.instance?.instanceId], ['running', 'i-0aaaaaaaaaaaaaaaa']);
  assert.deepEqual(h.terminated, ['i-00000000000000001']);
});

test('cancel terminates an instance that was recorded while the cancel was being processed', async (t) => {
  const h = harness(t);
  const job = await h.store.create(jobInput());
  const stale = await h.store.approveLaunch(job.id, job.approvalFingerprint, 'ok');
  await h.store.recordInstanceLaunched(job.id, {
    region: 'us-east-2', availabilityZone: null, instanceId: 'i-0bbbbbbbbbbbbbbbb', instanceType: 'g5.xlarge',
    amiId: 'ami-0123456789abcdef0', expiresAt: '2099-01-01T00:00:00.000Z', nextWakeAt: '2099-01-01T00:00:00.000Z',
  });
  t.mock.method(h.store, 'get', async () => stale, { times: 1 });
  const cancelled = await h.orchestrator.cancelJob(job.id, 'stop');
  assert.equal(cancelled.status, 'cancelled');
  assert.notEqual(cancelled.cost.settledMicros, null);
  assert.deepEqual(h.terminated, ['i-0bbbbbbbbbbbbbbbb']);
});

test('an unknown launch outcome keeps the idempotencyKey, and a different subnet is a different specification', async (t) => {
  const h = harness(t, { launch: async () => { throw new Ec2LaunchOutcomeUnknownError('EC2 launch outcome unknown'); } });
  const input = jobInput({ idempotencyKey: 'bench-8' }, { subnetId: SUBNETS[0] });
  const job = await h.store.create(input);
  await assert.rejects(() => h.store.create(jobInput({ idempotencyKey: 'bench-8' }, { subnetId: SUBNETS[1] })), /different specification/);
  const failed = await h.orchestrator.approveAndLaunch(job.id, job.approvalFingerprint, 'ok');
  assert.equal(failed.status, 'failed');
  assert.equal(h.launches.length, 1, 'no other placement is tried');
  assert.deepEqual(await h.store.createOrReuse(input), { job: failed, reused: true });
});
