import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildApp } from '../apps/control-plane/src/app.js';
import { createHivemindMcpServer, loadMcpSettings, type McpProfile } from '../apps/mcp-server/src/server.js';
import type { CreateComputeJob } from '../packages/contracts/src/compute.js';

const OP_TOKEN = 'operator-mcp-default-token-999999';
const WK_TOKEN = 'worker-mcp-default-token-111111';

type ToolResult = { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, any> };

async function connect(t: test.TestContext, profile?: McpProfile, operatorToken = OP_TOKEN) {
  const app = buildApp({ operatorToken: OP_TOKEN, workerToken: WK_TOKEN, computeBudgetCapMicros: 2_000_000 });
  t.after(async () => app.close());
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const headers: Record<string, string> = {};
    if (init?.headers) new Headers(init.headers).forEach((v, k) => (headers[k] = v));
    const res = await app.inject({
      method: (init?.method ?? 'GET') as 'GET' | 'POST',
      url: url.pathname + url.search,
      headers,
      payload: typeof init?.body === 'string' ? init.body : undefined,
    });
    return new Response(res.body, { status: res.statusCode, headers: { 'content-type': 'application/json' } });
  };
  const server = createHivemindMcpServer({ apiUrl: 'http://127.0.0.1:4310', operatorToken, ...(profile ? { profile } : {}), fetchImpl });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test-default-mcp', version: '0.1.0' });
  await client.connect(clientTransport);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  const call = async (name: string, args: Record<string, unknown> = {}) => (await client.callTool({ name, arguments: args })) as ToolResult;
  return { client, call, app };
}

test('default MCP profile exposes the AWS single path in one server and no retired Cloudflare tool', async (t) => {
  assert.equal(loadMcpSettings({ HIVEMIND_OPERATOR_TOKEN: OP_TOKEN }).profile, undefined);
  for (const name of ['default', 'aws', 'legacy', 'delivery', 'compute', 'collab']) {
    assert.equal(loadMcpSettings({ HIVEMIND_OPERATOR_TOKEN: OP_TOKEN, HIVEMIND_MCP_PROFILE: name }).profile, name);
  }
  assert.throws(() => loadMcpSettings({ HIVEMIND_OPERATOR_TOKEN: OP_TOKEN, HIVEMIND_MCP_PROFILE: 'cloudflare' }));

  const unset = await connect(t);
  const names = (await unset.client.listTools()).tools.map((tool) => tool.name).sort();
  assert.equal(names.length, 45, 'status 1 + control plane start/stop 2 + projects/approvals 7 + delivery 7 + compute 12 + collab 10 + agent credentials 1 + autonomy triggers 5');
  assert.ok(names.includes('hivemind_agent_credentials'));
  assert.ok(names.includes('hivemind_autonomy_recover_trigger'));
  assert.ok(names.includes('hivemind_status'));
  assert.ok(names.includes('hivemind_approval_list'));
  assert.equal(names.filter((n) => n.startsWith('hivemind_project_')).length, 6);
  assert.equal(names.filter((n) => n.startsWith('hivemind_delivery_')).length, 7);
  assert.equal(names.filter((n) => n.startsWith('hivemind_compute_')).length, 12);
  assert.ok(names.includes('hivemind_compute_diagnostics'));
  assert.ok(names.includes('hivemind_compute_wake'));
  assert.equal(names.filter((n) => n.startsWith('hivemind_collab_')).length, 10);
  // Retired Cloudflare-path tools are gone from the default profile.
  for (const retired of ['hivemind_create_task', 'hivemind_decide_task', 'hivemind_create_workflow', 'hivemind_autonomous_create', 'hivemind_workflow_team_get']) {
    assert.ok(!names.includes(retired), retired);
  }

  // `aws` and `default` are the same tool set; `legacy` still holds the retired one until the archive is removed.
  for (const alias of ['aws', 'default'] as const) {
    assert.deepEqual((await (await connect(t, alias)).client.listTools()).tools.map((tool) => tool.name).sort(), names);
  }
  const legacyNames = (await (await connect(t, 'legacy')).client.listTools()).tools.map((tool) => tool.name);
  assert.ok(legacyNames.includes('hivemind_create_task'));
  assert.ok(!legacyNames.includes('hivemind_delivery_create'));
});

test('hivemind_status on the default profile reports AWS-path counts and budget, and fails closed on a wrong token', async (t) => {
  const { call } = await connect(t);
  const empty = await call('hivemind_status');
  assert.equal(empty.isError, undefined, JSON.stringify(empty));
  assert.deepEqual(empty.structuredContent, {
    runtime: 'aws',
    connected: true,
    projects: { storageBackend: 'sqlite', total: 0, byStatus: {} },
    delivery: { storageBackend: 'sqlite', total: 0, byStatus: {} },
    compute: {
      storageBackend: 'sqlite',
      total: 0,
      byStatus: {},
      globalBudgetCapMicros: 2_000_000,
      reservedMicros: 0,
      settledMicros: 0,
      remainingBudgetMicros: 2_000_000,
    },
    collab: { storageBackend: 'sqlite', total: 0, byStatus: {} },
  });

  // Tools of all three areas work through the same server.
  const job: CreateComputeJob = {
    title: 'Default profile job',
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
      s3ArtifactPrefix: 'models/smf-tiny-v1/run-default-profile',
    },
    releasePolicy: { mode: 's3_artifact_only', visibility: 'private', releaseCheckCommand: ['node', 'tools/release-check.mjs'] },
  };
  const created = await call('hivemind_compute_create', job as unknown as Record<string, unknown>);
  assert.equal(created.isError, undefined, JSON.stringify(created));
  const session = await call('hivemind_collab_create', { title: 'Default profile session', goal: 'Check the unified profile', provider: 'codex' });
  assert.equal(session.isError, undefined, JSON.stringify(session));
  assert.equal((await call('hivemind_delivery_list')).isError, undefined);

  const after = (await call('hivemind_status')).structuredContent!;
  assert.deepEqual(after.compute.byStatus, { awaiting_launch_approval: 1 });
  assert.deepEqual(after.collab.byStatus, { active: 1 });
  assert.equal(after.compute.remainingBudgetMicros, 2_000_000, 'a draft reserves nothing');
  assert.equal(JSON.stringify(after).includes(OP_TOKEN), false);
  assert.equal(JSON.stringify(after).includes('Check the unified profile'), false, 'status returns counts, not task text');

  const wrong = await connect(t, undefined, 'wrong-operator-token-000000000');
  const refused = await wrong.call('hivemind_status');
  assert.equal(refused.isError, true);
  assert.equal(refused.structuredContent, undefined);
});

test('hivemind_compute_create accepts candidate regions with a per-region AMI, so a job can leave a region without Spot capacity', async (t) => {
  const { call } = await connect(t);
  const compute = {
    region: 'us-east-2', candidateRegions: ['us-east-2', 'us-east-1'], regionOverrides: { 'us-east-1': { amiId: 'ami-0bbbbbbbbbbbbbbb2' } },
    instanceType: 'g6.xlarge', amiId: 'ami-0aaaaaaaaaaaaaaa1', maxLifetimeMs: 600_000, maxHourlyPriceUsd: 0.6, maxTotalCostMicros: 100_000,
    s3ArtifactPrefix: 'models/smf-mcp-regions/runs/r1',
  };
  const created = await call('hivemind_compute_create', {
    title: 'Candidate regions through MCP', workloadId: 'smf-mcp-regions', repository: 'roboco-io/silicon-model-factory', baseCommit: 'a'.repeat(40),
    compute, releasePolicy: { mode: 's3_artifact_only', visibility: 'private', releaseCheckCommand: ['node', 'check.mjs'] },
  });
  assert.ok(!created.isError, created.content[0]?.text);
  assert.deepEqual(created.structuredContent!.job.compute.candidateRegions, ['us-east-2', 'us-east-1']);
  assert.equal(created.structuredContent!.job.compute.regionOverrides['us-east-1'].amiId, 'ami-0bbbbbbbbbbbbbbb2');
  const bad = await call('hivemind_compute_create', {
    title: 'Bad override', workloadId: 'smf-mcp-regions', repository: 'roboco-io/silicon-model-factory', baseCommit: 'a'.repeat(40),
    compute: { ...compute, regionOverrides: { 'us-east-1': { amiId: 'not-an-ami' } } }, releasePolicy: { mode: 's3_artifact_only', visibility: 'private', releaseCheckCommand: ['node', 'check.mjs'] },
  });
  assert.equal(bad.isError, true);
});
