import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildApp } from '../apps/control-plane/src/app.js';
import { createHivemindMcpServer, loadMcpSettings } from '../apps/mcp-server/src/server.js';
import type { CreateComputeJob } from '../packages/contracts/src/compute.js';

const OP = 'operator-token-0000000000000000000001';
const WK = 'worker-token-00000000000000000000002';
const AG = 'agent-token-000000000000000000000003';

function draft(): CreateComputeJob {
  return {
    title: 'Agent token draft',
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
      s3ArtifactPrefix: 'models/smf-tiny-v1/runs/agent-token',
    },
    releasePolicy: { mode: 's3_artifact_only', visibility: 'private', releaseCheckCommand: ['node', 'check.mjs'] },
  };
}

test('the agent token reaches only the Model Factory agent routes', async (t) => {
  const app = buildApp({ operatorToken: OP, workerToken: WK, agentToken: AG, computeBudgetCapMicros: 1_000_000 });
  t.after(() => app.close());
  const call = (method: 'GET' | 'POST', url: string, token: string, payload?: unknown) =>
    app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });

  // Allowed for the agent.
  assert.equal((await call('GET', '/api/compute/jobs', AG)).statusCode, 200);
  assert.equal((await call('GET', '/api/compute/ledger', AG)).statusCode, 200);
  const created = await call('POST', '/api/compute/jobs', AG, draft());
  assert.equal(created.statusCode, 201);
  const job = created.json() as { id: string; approvalFingerprint: string };
  assert.equal((await call('GET', `/api/compute/jobs/${job.id}`, AG)).statusCode, 200);
  const approved = await call('POST', `/api/compute/jobs/${job.id}/approve`, AG, { approvalFingerprint: job.approvalFingerprint, reason: 'agent approves within budget' });
  assert.equal(approved.statusCode, 200);
  assert.equal(approved.json().status, 'queued');
  // Local mode has no EC2 orchestrator; the agent passes authentication and gets 503, not 401.
  assert.equal((await call('POST', `/api/compute/jobs/${job.id}/wake`, AG, {})).statusCode, 503);
  assert.equal((await call('POST', `/api/compute/jobs/${job.id}/dispatch-verifier`, AG, {})).statusCode, 503);

  // Operator-only routes refuse the agent token before doing anything.
  const operatorOnly: [method: 'GET' | 'POST', url: string, body?: unknown][] = [
    ['POST', `/api/compute/jobs/${job.id}/approve-release`, { decision: 'approve', openedRawArtifacts: false, durationMinutes: 1, reason: 'x' }],
    ['POST', `/api/compute/jobs/${job.id}/publish-release`, {}],
    ['POST', `/api/compute/jobs/${job.id}/verify-release`, {}],
    ['POST', `/api/compute/jobs/${job.id}/receipt`, {}],
    ['POST', '/api/compute/sweep-expired', {}],
    ['POST', '/api/delivery/tasks', {}],
    ['POST', '/api/delivery/tasks/dlv-x/publish', {}],
    ['POST', '/api/delivery/tasks/dlv-x/merge', {}],
    ['GET', '/api/collab/sessions'],
    ['GET', '/api/capabilities'],
  ];
  for (const [method, url, body] of operatorOnly) {
    assert.equal((await call(method, url, AG, body)).statusCode, 401, `${method} ${url}`);
  }
  // The worker-only attestation route refuses it too.
  assert.equal((await call('POST', `/api/compute/jobs/${job.id}/verifier-attestation`, AG, {})).statusCode, 401);

  // Cancel is allowed, and the job record shows nothing of the token.
  const cancelled = await call('POST', `/api/compute/jobs/${job.id}/cancel`, AG, { reason: 'agent stops its own draft' });
  assert.equal(cancelled.statusCode, 200);
  assert.doesNotMatch(cancelled.body, new RegExp(AG));
  // The operator token still works everywhere it did.
  assert.equal((await call('GET', '/api/delivery/tasks', OP)).statusCode, 200);
});

test('without an agent token configured, an arbitrary bearer is refused and the operator flow is unchanged', async (t) => {
  const app = buildApp({ operatorToken: OP, workerToken: WK });
  t.after(() => app.close());
  const res = await app.inject({ method: 'GET', url: '/api/compute/jobs', headers: { authorization: `Bearer ${AG}` } });
  assert.equal(res.statusCode, 401);
  const bare = await app.inject({ method: 'GET', url: '/api/compute/jobs', headers: { authorization: 'Bearer ' } });
  assert.equal(bare.statusCode, 401);
});

test('the agent token must be long and distinct from the operator and worker tokens', () => {
  assert.throws(() => buildApp({ operatorToken: OP, workerToken: WK, agentToken: OP }), /Agent token/);
  assert.throws(() => buildApp({ operatorToken: OP, workerToken: WK, agentToken: WK }), /Agent token/);
  assert.throws(() => buildApp({ operatorToken: OP, workerToken: WK, agentToken: 'short' }), /Agent token/);
});

function tokenFile(key: string, value: string, mode = 0o600): string {
  const file = join(mkdtempSync(join(tmpdir(), 'hm-agent-token-')), 'token.json');
  writeFileSync(file, JSON.stringify({ [key]: value }));
  chmodSync(file, mode);
  return file;
}

test('the MCP agent profile reads only the agent token file and refuses mixing it with an operator token', () => {
  const agentFile = tokenFile('AGENT_TOKEN', AG);
  const settings = loadMcpSettings({ HIVEMIND_MCP_PROFILE: 'agent', HIVEMIND_AGENT_TOKEN_FILE: agentFile });
  assert.equal(settings.profile, 'agent');
  assert.equal(settings.operatorToken, AG);
  assert.throws(() => loadMcpSettings({ HIVEMIND_AGENT_TOKEN_FILE: agentFile }));
  assert.throws(() => loadMcpSettings({ HIVEMIND_MCP_PROFILE: 'agent', HIVEMIND_AGENT_TOKEN_FILE: agentFile, HIVEMIND_OPERATOR_TOKEN: OP }));
  assert.throws(() => loadMcpSettings({ HIVEMIND_MCP_PROFILE: 'agent', HIVEMIND_OPERATOR_TOKEN: OP }));
  assert.throws(() => loadMcpSettings({ HIVEMIND_MCP_PROFILE: 'agent', HIVEMIND_AGENT_TOKEN_FILE: tokenFile('AGENT_TOKEN', AG, 0o644) }));
  assert.throws(() => loadMcpSettings({ HIVEMIND_MCP_PROFILE: 'agent', HIVEMIND_AGENT_TOKEN_FILE: tokenFile('OPERATOR_TOKEN', AG) }));
});

test('the MCP agent profile exposes no release, delivery write, collaboration or Control Plane power tool', async (t) => {
  const app = buildApp({ operatorToken: OP, workerToken: WK, agentToken: AG, computeBudgetCapMicros: 1_000_000 });
  t.after(() => app.close());
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    const res = await app.inject({ method: (init?.method ?? 'GET') as 'GET', url: url.pathname, headers, ...(typeof init?.body === 'string' ? { payload: init.body } : {}) });
    return new Response(res.body, { status: res.statusCode, headers: { 'content-type': 'application/json' } });
  };
  const server = createHivemindMcpServer({ apiUrl: 'http://127.0.0.1:4310', operatorToken: AG, profile: 'agent', fetchImpl });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  const client = new Client({ name: 'agent', version: '0' });
  await client.connect(a);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  const names = (await client.listTools()).tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    'hivemind_agent_credentials',
    'hivemind_autonomy_recover_trigger',
    'hivemind_autonomy_triggers',
    'hivemind_compute_approve',
    'hivemind_compute_cancel',
    'hivemind_compute_create',
    'hivemind_compute_diagnostics',
    'hivemind_compute_dispatch_verifier',
    'hivemind_compute_get',
    'hivemind_compute_ledger',
    'hivemind_compute_list',
    'hivemind_compute_request_approval',
    'hivemind_compute_wake',
    'hivemind_delivery_get',
    'hivemind_delivery_list',
    'hivemind_project_get_dashboard',
    'hivemind_project_me',
    'hivemind_project_report_dashboard',
    'hivemind_status',
  ]);
  const status = (await client.callTool({ name: 'hivemind_status', arguments: {} })) as { structuredContent: Record<string, unknown> };
  assert.equal(status.structuredContent.connected, true);
  assert.equal(status.structuredContent.principal, 'agent');
  assert.equal(status.structuredContent.delivery, undefined);
  assert.equal((status.structuredContent.compute as { storageBackend: string }).storageBackend, 'sqlite');
});

test('an agent token bound to a project registers every job under that project and its limits apply', async (t) => {
  const app = buildApp({ operatorToken: OP, workerToken: WK, agentToken: AG, legacyAgentProjectId: 'smf-bound', computeBudgetCapMicros: 100_000_000 });
  t.after(() => app.close());
  const call = (token: string, payload: unknown, url = '/api/compute/jobs') =>
    app.inject({ method: 'POST', url, headers: { authorization: `Bearer ${token}` }, payload: payload as Record<string, unknown> });
  const project = await call(OP, {
    id: 'smf-bound',
    name: 'Bound project',
    template: 'model-factory',
    delivery: { repositories: ['roboco-io/silicon-model-factory'] },
    budget: { computeBudgetCapMicros: 100_000_000, maxSingleJobCostMicros: 50_000_000 },
    compute: { allowedRegions: ['us-east-2'] },
  }, '/api/projects');
  assert.equal(project.statusCode, 201, project.body);

  // The request names no project: the job still belongs to the bound project.
  const created = await call(AG, draft());
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(created.json().projectId, 'smf-bound');

  // Approval goes through the project's policy, not an unconditional operator-style approval.
  const job = created.json() as { id: string; approvalFingerprint: string };
  const approved = await call(AG, { approvalFingerprint: job.approvalFingerprint, reason: 'within policy' }, `/api/compute/jobs/${job.id}/approve`);
  assert.equal(approved.statusCode, 200, approved.body);
  const decisions = (approved.json() as { approvalDecisions: { outcome: string; actorKind: string }[] }).approvalDecisions;
  assert.deepEqual(decisions.map((d) => `${d.outcome}/${d.actorKind}`), ['auto_approved/agent']);

  // Naming another project is refused, and so is a request outside the project's limits.
  const other = await call(AG, { ...draft(), projectId: 'default' });
  assert.equal(other.statusCode, 403, other.body);
  const base = draft();
  const outside = await call(AG, { ...base, compute: { ...base.compute, region: 'us-west-2', s3ArtifactPrefix: 'models/smf-tiny-v1/runs/agent-token-2' } });
  assert.ok([400, 403].includes(outside.statusCode), outside.body);

  // The operator token is not bound.
  const byOperator = await call(OP, { ...base, compute: { ...base.compute, s3ArtifactPrefix: 'models/smf-tiny-v1/runs/agent-token-3' } });
  assert.equal(byOperator.statusCode, 201, byOperator.body);
  assert.equal(byOperator.json().projectId, 'default');
});
