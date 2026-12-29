import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ControlPlanePower, loadControlPlanePowerConfig, tunnelProcess, type ControlPlanePowerConfig, type PowerSystem } from '../apps/mcp-server/src/control-plane-power.js';
import { requestWasNotSent } from '../apps/mcp-server/src/control-plane-call.js';
import { createHivemindMcpServer, loadMcpSettings } from '../apps/mcp-server/src/server.js';

const TOKEN = 'operator-power-token-0123456789';
const CONFIG: ControlPlanePowerConfig = { profile: 'ops', region: 'ap-northeast-2', cluster: 'hm-cluster', service: 'hm-cp', mode: 'on-demand' };

/** A fake AWS account and Control Plane. The API answers only while a task runs AND a tunnel is open. */
function world(initial: { desired?: number; tasksReadyAfterPolls?: number; realSleepMs?: number } = {}) {
  const w = {
    desired: initial.desired ?? 0,
    taskReadyIn: initial.tasksReadyAfterPolls ?? 1,
    tunnelOpen: false,
    tunnelPort: 0,
    /** What another process holds on the configured port 4311. `hung` accepts connections and never answers. */
    shared: 'closed' as 'closed' | 'open' | 'hung',
    /** The tunnel of this server accepts connections and never answers. */
    tunnelHung: false,
    freePorts: 0,
    resets: [] as string[],
    endTunnel: () => {},
    ports: [] as string[],
    onAws: null as null | ((command: string) => void | Promise<void>),
    posts: 0,
    tunnelsOpened: 0,
    tunnelsClosed: 0,
    apiAnswers: true,
    now: 1_000_000,
    awsCalls: [] as string[],
    awsFails: false,
    delivery: [] as { id?: string; status: string }[],
    untouched: [] as { taskId: string; reason: string }[],
    jobs: [] as { status: string }[],
    sessions: [] as { id: string; status: string; subtasks: { status: string }[] }[],
    reconciles: [] as string[],
    apiCalls: 0,
  };
  const taskRunning = () => w.desired === 1 && w.taskReadyIn <= 0;
  const system: PowerSystem = {
    async aws(args) {
      w.awsCalls.push(args.slice(0, 2).join(' ') + (args.includes('--desired-count') ? ` ${args[args.indexOf('--desired-count') + 1]}` : ''));
      await w.onAws?.(args[1]!);
      if (w.awsFails) throw new Error('aws_cli_failed');
      if (args[1] === 'describe-services') return JSON.stringify({ services: [{ desiredCount: w.desired }] });
      if (args[1] === 'update-service') {
        w.desired = Number(args[args.indexOf('--desired-count') + 1]);
        if (w.desired === 0) w.taskReadyIn = initial.tasksReadyAfterPolls ?? 1;
        return '{}';
      }
      if (args[1] === 'list-tasks') {
        if (w.desired === 1) w.taskReadyIn -= 1;
        return JSON.stringify({ taskArns: taskRunning() ? ['arn:aws:ecs:ap-northeast-2:1:task/hm-cluster/abc123'] : [] });
      }
      if (args[1] === 'describe-tasks') return JSON.stringify({ tasks: [{ lastStatus: 'RUNNING', containers: [{ name: 'control-plane', lastStatus: 'RUNNING', runtimeId: 'abc123-999' }] }] });
      throw new Error(`unexpected aws ${args.join(' ')}`);
    },
    openTunnel(target, localPort, onExit) {
      w.endTunnel = () => { w.tunnelOpen = false; onExit(); };
      assert.equal(target, 'ecs:hm-cluster_abc123_abc123-999');
      w.tunnelPort = localPort;
      w.tunnelHung = false;
      w.tunnelOpen = true;
      w.tunnelsOpened += 1;
      return { close: () => { if (w.tunnelOpen) w.tunnelsClosed += 1; w.tunnelOpen = false; } };
    },
    async freePort() { w.freePorts += 1; return 50_000 + w.freePorts; },
    async sleep(ms) { w.now += ms; if (initial.realSleepMs) await new Promise((r) => setTimeout(r, initial.realSleepMs)); },
    now: () => w.now,
  };
  const fetchImpl: typeof fetch = async (input, init) => {
    w.apiCalls += 1;
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    w.ports.push(url.port);
    const own = w.tunnelOpen && Number(url.port) === w.tunnelPort;
    const shared = url.port === '4311' ? w.shared : 'closed';
    if ((own && w.tunnelHung) || (!own && shared === 'hung')) {
      await new Promise((_, reject) => { init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true }); });
    }
    if (!(taskRunning() && (own || shared === 'open') && w.apiAnswers)) throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
    if (init?.method === 'POST') w.posts += 1;
    if (w.resets.includes(url.pathname)) {
      // The process that owned the shared tunnel exits while this request is under way.
      w.resets = [];
      w.shared = 'closed';
      throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    }
    if (url.pathname === '/health') return new Response('{"status":"ok"}', { status: 200 });
    assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${TOKEN}`);
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    const path = url.pathname;
    if (init?.method === 'POST' && path.endsWith('/reconcile')) { w.reconciles.push(path); return json(path === '/api/delivery/reconcile' ? { checked: w.untouched.length, failed: [], untouched: w.untouched } : {}); }
    if (path === '/api/delivery/tasks') return json({ storageBackend: 'aurora-dsql', tasks: w.delivery });
    if (path === '/api/compute/jobs') return json({ storageBackend: 'aurora-dsql', jobs: w.jobs });
    if (path === '/api/compute/ledger') return json({ globalBudgetCapMicros: 1, totalReservedMicros: 0, totalSettledMicros: 0, remainingBudgetMicros: 1 });
    if (path === '/api/collab/sessions') return json({ storageBackend: 'aurora-dsql', sessions: w.sessions.map(({ id, status }) => ({ id, status })) });
    const session = w.sessions.find((s) => path === `/api/collab/sessions/${s.id}`);
    if (session) return json({ subtasks: session.subtasks });
    return new Response('{}', { status: 404 });
  };
  const power = (config: ControlPlanePowerConfig | null = CONFIG) =>
    new ControlPlanePower({ apiUrl: 'http://127.0.0.1:4311/', operatorToken: TOKEN, ...(config ? { config, system } : {}), fetchImpl, pollMs: 1_000 });
  return { w, system, fetchImpl, power };
}
const SESSION = 'ses-00000000-0000-4000-8000-000000000001';
const LEGACY = 'dlv-00000000-0000-4000-8000-0000000000aa';

test('start raises the dormant service, waits for the task, opens the tunnel, and a second start changes nothing', async () => {
  const { w, power } = world({ tasksReadyAfterPolls: 3 });
  const p = power();
  assert.equal(await p.state(), 'stopped');
  const started = await p.start();
  assert.deepEqual({ state: started.state, started: started.started, idle: started.idleStopAfterMinutes }, { state: 'running', started: true, idle: 15 });
  assert.equal(w.desired, 1);
  assert.equal(w.tunnelsOpened, 1);
  assert.ok(p.ownsControlPlane);
  assert.equal(await p.state(), 'running');

  const again = await p.start();
  assert.deepEqual({ started: again.started, already: again.alreadyRunning }, { started: false, already: true });
  assert.equal(w.tunnelsOpened, 1, 'no second tunnel');
  assert.equal(w.awsCalls.filter((c) => c.startsWith('ecs update-service')).length, 1);
});

test('a start that outlasts the call returns "starting", and the next call returns the result of the same start', async () => {
  const { w, power } = world({ tasksReadyAfterPolls: 40, realSleepMs: 5 });
  const p = power();
  const first = await p.start(20);
  assert.equal(first.state, 'starting');
  assert.equal(first.started, false);
  const second = await p.start(600_000);
  assert.equal(second.state, 'running');
  assert.equal(second.started, true);
  assert.equal(w.awsCalls.filter((c) => c === 'ecs update-service 1').length, 1, 'the second call joined the first start');
});

test('a start that finishes after its caller stopped waiting is reported once to the next call as "started"', async () => {
  const { w, power } = world({ tasksReadyAfterPolls: 10, realSleepMs: 5 });
  const p = power();
  assert.equal((await p.start(10)).state, 'starting');
  for (let i = 0; i < 200 && (await p.state()) !== 'running'; i += 1) await new Promise((r) => setTimeout(r, 10));
  const next = await p.start();
  assert.deepEqual({ state: next.state, started: next.started }, { state: 'running', started: true }, 'not "already running": this server started it');
  const later = await p.start();
  assert.deepEqual({ started: later.started, already: later.alreadyRunning }, { started: false, already: true });
  assert.equal(w.awsCalls.filter((c) => c === 'ecs update-service 1').length, 1);
});

test('a start that cannot finish lowers the service it raised, and leaves a service it did not raise alone', async () => {
  const stuck = world({ tasksReadyAfterPolls: 100_000 });
  const failed = await stuck.power().start(10_000_000);
  assert.equal(failed.started, false);
  assert.equal(failed.state, 'stopped');
  assert.equal(stuck.w.desired, 0, 'no billed task is left behind');
  assert.match(failed.reason!, /다시 0으로 내렸습니다/);

  // API never answers through the tunnel: the tunnel is closed and the raised service is lowered.
  const mute = world();
  mute.w.apiAnswers = false;
  const noApi = await mute.power().start(10_000_000);
  assert.equal(noApi.started, false);
  assert.equal(mute.w.desired, 0);
  assert.equal(mute.w.tunnelOpen, false);
  assert.equal(mute.w.tunnelsClosed, 1);

  // Someone else already raised the service; a failed start must not lower it.
  const other = world({ desired: 1 });
  other.w.apiAnswers = false;
  const p = other.power();
  const result = await p.start(10_000_000);
  assert.equal(result.started, false);
  assert.equal(other.w.desired, 1);
  assert.equal(other.w.tunnelOpen, false);
  assert.ok(!other.w.awsCalls.includes('ecs update-service 0'));
});

test('stop refuses while work is in progress, settles lost workers first, and force overrides', async () => {
  const { w, power } = world();
  const p = power();
  await p.start();
  // A record with no recorded worker cannot be settled automatically; the refusal names it.
  w.delivery = [{ id: LEGACY, status: 'running' }, { status: 'cancelled' }];
  w.untouched = [{ taskId: LEGACY, reason: 'no ECS task recorded; cancel the task if its worker is gone' }];
  w.jobs = [{ status: 'running' }, { status: 'evaluating' }];
  w.sessions = [{ id: SESSION, status: 'active', subtasks: [{ status: 'running' }, { status: 'running' }, { status: 'completed' }] }];

  const refused = await p.stop();
  assert.equal(refused.stopped, false);
  assert.deepEqual(refused.inProgress, { deliveryTasks: 1, computeJobs: 1, collabSubtasks: 2, blockingIds: [LEGACY], unverifiable: [{ id: LEGACY, reason: 'no ECS task recorded; cancel the task if its worker is gone' }] });
  assert.equal(w.desired, 1);
  assert.ok(w.tunnelOpen, 'the tunnel stays open when the stop is refused');
  // Lost workers are settled by the Control Plane before the count.
  assert.deepEqual(w.reconciles, ['/api/delivery/reconcile', `/api/collab/sessions/${SESSION}/reconcile`]);

  // An "active" session with no running subtask, and non-running records, do not block.
  w.delivery = [{ status: 'approved' }];
  w.untouched = [];
  w.jobs = [{ status: 'awaiting_release_approval' }];
  w.sessions[0]!.subtasks = [{ status: 'pending' }];
  const stopped = await p.stop();
  assert.deepEqual(stopped, { stopped: true });
  assert.equal(w.desired, 0);
  assert.equal(w.tunnelOpen, false);
  assert.ok(!p.ownsControlPlane);
  assert.deepEqual(await p.stop(), { stopped: true, alreadyStopped: true });

  await p.start();
  w.delivery = [{ status: 'running' }];
  assert.deepEqual(await p.stop(true), { stopped: true });
  assert.equal(w.desired, 0);
});

test('stop without a reachable API does not guess: it needs force while the service is up', async () => {
  const { w, power } = world({ desired: 1 });
  const p = power(); // no tunnel from this server
  const refused = await p.stop();
  assert.equal(refused.stopped, false);
  assert.match(refused.reason!, /확인하지 못했습니다/);
  assert.equal(w.desired, 1);
  assert.deepEqual(await p.stop(true), { stopped: true });
  assert.equal(w.desired, 0);
});

test('idle stop: only after the idle period, only when this server started it, and never while work is in progress', async () => {
  const { w, power } = world();
  const p = power({ ...CONFIG, idleMinutes: 10 });
  assert.equal(await p.checkIdle(), 'not_owned');
  await p.start();
  assert.equal(await p.checkIdle(), 'active');
  w.now += 9 * 60_000;
  p.markActivity(); // an operator tool call
  w.now += 9 * 60_000;
  assert.equal(await p.checkIdle(), 'active', 'the tool call restarted the idle period');
  w.now += 2 * 60_000;
  w.delivery = [{ status: 'running' }];
  assert.equal(await p.checkIdle(), 'busy');
  assert.equal(w.desired, 1);
  w.delivery = [];
  assert.equal(await p.checkIdle(), 'active', 'after a busy result the next look is 5 minutes later');
  w.now += 5 * 60_000 + 1;
  assert.equal(await p.checkIdle(), 'stopped');
  assert.equal(w.desired, 0);
  assert.equal(w.tunnelOpen, false);

  // A Control Plane this server did not start is never stopped on idle.
  const other = world({ desired: 1 });
  other.w.taskReadyIn = 0;
  other.w.shared = 'open'; // someone else's tunnel on the same port
  const q = other.power();
  const joined = await q.start();
  assert.equal(joined.alreadyRunning, true);
  assert.ok(!q.ownsControlPlane);
  other.w.now += 24 * 3_600_000;
  assert.equal(await q.checkIdle(), 'not_owned');
  assert.equal(other.w.desired, 1);
});

test('shutdown lowers a Control Plane this server started, but not while work is in progress; the tunnel always closes', async () => {
  const idle = world();
  const p = idle.power();
  await p.start();
  assert.equal(await p.shutdown(), 'stopped');
  assert.equal(idle.w.desired, 0);
  assert.equal(idle.w.tunnelOpen, false);

  const busy = world();
  const q = busy.power();
  await q.start();
  busy.w.jobs = [{ status: 'running' }];
  assert.equal(await q.shutdown(), 'left_running');
  assert.equal(busy.w.desired, 1, 'a running training job keeps its Control Plane');
  assert.equal(busy.w.tunnelOpen, false);
});

test('without settings, or when the AWS CLI fails, the tools explain instead of acting', async () => {
  const none = world();
  const p = none.power(null);
  assert.equal(await p.state(), 'not_configured');
  const start = await p.start();
  assert.equal(start.started, false);
  assert.match(start.reason!, /npm run bootstrap/);
  assert.equal((await p.stop()).stopped, false);
  assert.deepEqual(none.w.awsCalls, []);

  const broken = world();
  broken.w.awsFails = true;
  const q = broken.power();
  assert.equal(await q.state(), 'unknown');
  const failed = await q.start();
  assert.equal(failed.started, false);
  assert.match(failed.reason!, /AWS CLI|로그인/);
});

test('the settings file is read strictly, and a broken one disables the tools without breaking the server', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hm-power-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name: string, value: unknown) => { const file = join(dir, name); writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value)); return file; };
  assert.deepEqual(loadControlPlanePowerConfig(write('ok.json', { ...CONFIG, idleMinutes: 30 })), { ...CONFIG, idleMinutes: 30 });
  assert.deepEqual(loadControlPlanePowerConfig(write('min.json', { region: 'us-east-1', cluster: 'c', service: 's' })), { region: 'us-east-1', cluster: 'c', service: 's' });
  for (const bad of [{ ...CONFIG, cluster: 'a b; rm -rf' }, { ...CONFIG, profile: '--endpoint-url=http://x' }, { ...CONFIG, idleMinutes: 0 }, { region: 'r' }, [], 'not json']) {
    assert.equal(loadControlPlanePowerConfig(write('bad.json', bad)), undefined, JSON.stringify(bad));
  }
  assert.equal(loadControlPlanePowerConfig(join(dir, 'missing.json')), undefined);
  symlinkSync(join(dir, 'ok.json'), join(dir, 'link.json'));
  assert.equal(loadControlPlanePowerConfig(join(dir, 'link.json')), undefined, 'a symbolic link is not followed');

  const base = { HIVEMIND_OPERATOR_TOKEN: TOKEN, HIVEMIND_API_URL: 'http://127.0.0.1:4311' };
  assert.deepEqual(loadMcpSettings({ ...base, HIVEMIND_CONTROL_PLANE_CONFIG_FILE: join(dir, 'ok.json') }).controlPlanePower, { ...CONFIG, idleMinutes: 30 });
  assert.equal(loadMcpSettings({ ...base, HIVEMIND_CONTROL_PLANE_CONFIG_FILE: join(dir, 'bad.json') }).controlPlanePower, undefined);
  assert.equal(loadMcpSettings(base).controlPlanePower, undefined, 'no HOME and no file: nothing is looked up');
  // Default location under HOME.
  const home = mkdtempSync(join(tmpdir(), 'hm-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  assert.equal(loadMcpSettings({ ...base, HOME: home }).controlPlanePower, undefined);
});

test('MCP tools: status explains the dormant state, start and stop work end to end, and operator calls count as activity', async (t) => {
  const { w, system, fetchImpl } = world();
  const server = createHivemindMcpServer({ apiUrl: 'http://127.0.0.1:4311', operatorToken: TOKEN, controlPlanePower: CONFIG, powerSystem: system, fetchImpl });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'power-test', version: '0.1.0' });
  await client.connect(clientTransport);
  let closed = false;
  t.after(async () => { if (!closed) { await client.close(); await server.close(); } });
  type Result = { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, any> };
  const call = async (name: string, args: Record<string, unknown> = {}) => (await client.callTool({ name, arguments: args })) as Result;

  const tools = (await client.listTools()).tools;
  const start = tools.find((tool) => tool.name === 'hivemind_control_plane_start')!;
  const stop = tools.find((tool) => tool.name === 'hivemind_control_plane_stop')!;
  assert.match(start.description!, /과금/);
  assert.equal(start.annotations?.readOnlyHint, false);
  assert.equal(stop.annotations?.destructiveHint, true);

  const dormant = await call('hivemind_status');
  assert.ok(!dormant.isError, 'a dormant Control Plane is not an error');
  assert.equal(dormant.structuredContent!.connected, false);
  assert.equal(dormant.structuredContent!.controlPlane.state, 'stopped');
  assert.match(dormant.structuredContent!.controlPlane.hint, /hivemind_control_plane_start/);
  assert.equal(w.desired, 0, 'asking for status never starts anything');
  // No other tool starts it either.
  await call('hivemind_delivery_list');
  assert.equal(w.desired, 0);

  const started = (await call('hivemind_control_plane_start')).structuredContent!;
  assert.equal(started.started, true);
  assert.equal(w.desired, 1);
  const status = (await call('hivemind_status')).structuredContent!;
  assert.equal(status.connected, true);

  w.delivery = [{ status: 'running' }];
  const refused = (await call('hivemind_control_plane_stop')).structuredContent!;
  assert.equal(refused.stopped, false);
  assert.equal(refused.inProgress.deliveryTasks, 1);
  assert.equal((await call('hivemind_control_plane_stop', { force: 'yes' })).isError, true, 'force must be a boolean');
  w.delivery = [];
  assert.equal((await call('hivemind_control_plane_stop')).structuredContent!.stopped, true);
  assert.equal(w.desired, 0);

  // Closing the server lowers a Control Plane it started.
  await call('hivemind_control_plane_start');
  assert.equal(w.desired, 1);
  await client.close();
  await server.close();
  closed = true;
  assert.equal(w.desired, 0);
  assert.equal(w.tunnelOpen, false);
  for (const text of [JSON.stringify(dormant), JSON.stringify(started), JSON.stringify(refused)]) assert.ok(!text.includes(TOKEN));
});

test('always-on mode: start only opens the tunnel, nothing is lowered on idle or exit, and stop needs force', async () => {
  const { w, power } = world({ desired: 1, tasksReadyAfterPolls: 0 });
  const p = power({ ...CONFIG, mode: 'always-on' });
  assert.ok(p.alwaysOn);
  const started = await p.start();
  assert.deepEqual({ state: started.state, idle: started.idleStopAfterMinutes }, { state: 'running', idle: undefined });
  assert.equal(w.tunnelsOpened, 1);
  assert.ok(!p.ownsControlPlane);
  w.now += 3 * 60 * 60_000;
  assert.equal(await p.checkIdle(), 'not_owned');
  const refused = await p.stop();
  assert.equal(refused.stopped, false);
  assert.match(String(refused.reason), /상시 운영/);
  assert.equal(await p.shutdown(), 'not_owned');
  assert.equal(w.desired, 1, 'an always-on service is never lowered by the MCP server');
  assert.equal(w.awsCalls.filter((c) => c.startsWith('ecs update-service')).length, 0);
});

test('always-on mode: a missing mode means always-on, and a replaced task gets a new tunnel on the next start', async () => {
  const { w, power } = world({ desired: 1, tasksReadyAfterPolls: 0 });
  const p = power({ profile: 'ops', region: 'ap-northeast-2', cluster: 'hm-cluster', service: 'hm-cp' });
  assert.ok(p.alwaysOn);
  await p.start();
  // A Spot interruption ends the task; its tunnel closes with it.
  w.tunnelOpen = false;
  const again = await p.start();
  assert.equal(again.state, 'running');
  assert.equal(w.tunnelsOpened, 2);
  // Even when the always-on service was found at 0 (for example lowered with force), start raises it and still does not own it.
  w.desired = 0;
  w.tunnelOpen = false;
  w.taskReadyIn = 0;
  const raised = await p.start();
  assert.equal(raised.state, 'running');
  assert.equal(w.desired, 1);
  assert.ok(!p.ownsControlPlane);
});

test('always-on mode: stop with force lowers the service', async () => {
  const { w, power } = world({ desired: 1, tasksReadyAfterPolls: 0 });
  const p = power({ ...CONFIG, mode: 'always-on' });
  await p.start();
  assert.equal((await p.stop(true)).stopped, true);
  assert.equal(w.desired, 0);
});

test('always-on MCP server: a call after a Spot replacement reopens the tunnel and succeeds, but never raises a service at 0', async (t) => {
  const { w, system, fetchImpl } = world({ desired: 1, tasksReadyAfterPolls: 0 });
  const server = createHivemindMcpServer({ apiUrl: 'http://127.0.0.1:4311', operatorToken: TOKEN, controlPlanePower: { ...CONFIG, mode: 'always-on' }, powerSystem: system, fetchImpl });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'always-on', version: '0.1.0' });
  await client.connect(clientTransport);
  t.after(async () => { await client.close(); await server.close(); });
  type Result = { isError?: boolean; structuredContent?: Record<string, any> };
  const call = async (name: string) => (await client.callTool({ name, arguments: {} })) as Result;

  // No tunnel yet: the first call opens it and returns live data.
  const first = await call('hivemind_compute_list');
  assert.ok(!first.isError);
  assert.equal(w.tunnelsOpened, 1);
  // A Spot interruption replaces the task; the next call reconnects by itself.
  w.tunnelOpen = false;
  const second = await call('hivemind_compute_list');
  assert.ok(!second.isError);
  assert.equal(w.tunnelsOpened, 2);
  // A service someone lowered with force stays down: calls fail, nothing is raised.
  w.desired = 0;
  w.tunnelOpen = false;
  const down = await call('hivemind_compute_list');
  assert.ok(down.isError);
  assert.equal(w.desired, 0);
  assert.equal(w.awsCalls.filter((c) => c.startsWith('ecs update-service')).length, 0);
});

test('agent profile: the server keeps the tunnel to the running task but never changes the desired count', async (t) => {
  const { w, system, fetchImpl } = world({ desired: 1, tasksReadyAfterPolls: 0 });
  // Even an on-demand settings file cannot make the agent profile raise or lower the service.
  const server = createHivemindMcpServer({ apiUrl: 'http://127.0.0.1:4311', operatorToken: TOKEN, profile: 'agent', controlPlanePower: { ...CONFIG, mode: 'on-demand' }, powerSystem: system, fetchImpl });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'agent-tunnel', version: '0.1.0' });
  await client.connect(clientTransport);
  let closed = false;
  t.after(async () => { if (!closed) { await client.close(); await server.close(); } });
  type Result = { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, any> };
  const call = async (name: string) => (await client.callTool({ name, arguments: {} })) as Result;

  const names = (await client.listTools()).tools.map((tool) => tool.name);
  assert.ok(!names.includes('hivemind_control_plane_start') && !names.includes('hivemind_control_plane_stop'));
  // First call: no tunnel yet, so it opens one to the running task and succeeds.
  const first = await call('hivemind_status');
  assert.ok(!first.isError);
  assert.equal(first.structuredContent!.principal, 'agent');
  assert.equal(w.tunnelsOpened, 1);
  // A Spot replacement drops the tunnel; the next call reopens it.
  w.tunnelOpen = false;
  assert.ok(!(await call('hivemind_compute_list')).isError);
  assert.equal(w.tunnelsOpened, 2);
  // A service at 0 stays at 0: the call fails and nothing is raised.
  w.desired = 0;
  w.tunnelOpen = false;
  assert.ok((await call('hivemind_compute_list')).isError);
  assert.equal(w.desired, 0);
  assert.equal(w.awsCalls.filter((c) => c.startsWith('ecs update-service')).length, 0, 'the agent profile never changes the desired count');
  // No result carries an AWS credential or the token.
  assert.doesNotMatch(JSON.stringify(first), new RegExp(TOKEN));
  // Closing the server closes the tunnel and leaves the service alone.
  w.desired = 1;
  await client.close();
  await server.close();
  closed = true;
  assert.equal(w.desired, 1);
});

test('agent profile: tunnel-only power refuses to start a stopped service or to stop one', async () => {
  const { w, system, fetchImpl } = world({ desired: 0 });
  const p = new ControlPlanePower({ apiUrl: 'http://127.0.0.1:4311/', operatorToken: TOKEN, config: { ...CONFIG, mode: 'on-demand' }, system, fetchImpl, tunnelOnly: true, pollMs: 1_000 });
  const started = await p.start();
  assert.equal(started.state, 'stopped');
  assert.match(String(started.reason), /에이전트 프로필은 서비스를 올리지 않습니다/);
  w.desired = 1;
  assert.equal((await p.stop(true)).stopped, false);
  assert.equal(w.desired, 1);
  assert.equal(w.awsCalls.filter((c) => c.startsWith('ecs update-service')).length, 0);
});

test('agent profile settings pick up the Control Plane settings file', () => {
  const home = mkdtempSync(join(tmpdir(), 'hm-agent-home-'));
  try {
    mkdirSync(join(home, '.hivemind'), { recursive: true });
    writeFileSync(join(home, '.hivemind', 'aws-control-plane.json'), JSON.stringify({ region: 'ap-northeast-2', cluster: 'hm-cluster', service: 'hm-cp', profile: 'ops' }));
    const tokenFile = join(home, '.hivemind', 'aws-agent-token.json');
    writeFileSync(tokenFile, JSON.stringify({ AGENT_TOKEN: TOKEN }), { mode: 0o600 });
    const settings = loadMcpSettings({ HOME: home, HIVEMIND_MCP_PROFILE: 'agent', HIVEMIND_AGENT_TOKEN_FILE: tokenFile });
    assert.equal(settings.profile, 'agent');
    assert.deepEqual(settings.controlPlanePower, { region: 'ap-northeast-2', cluster: 'hm-cluster', service: 'hm-cp', profile: 'ops' });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

async function alwaysOnClient(t: { after(fn: () => Promise<void>): void }, env: ReturnType<typeof world>) {
  const server = createHivemindMcpServer({ apiUrl: 'http://127.0.0.1:4311', operatorToken: TOKEN, controlPlanePower: { ...CONFIG, mode: 'always-on' }, powerSystem: env.system, fetchImpl: env.fetchImpl });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'own-tunnel', version: '0.1.0' });
  await client.connect(clientTransport);
  t.after(async () => { await client.close(); await server.close(); });
  return async (name: string, args: Record<string, unknown> = {}) => (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
}

test('always-on mode: each server opens its tunnel on its own port; on-demand keeps the configured port', async () => {
  const env = world({ desired: 1, tasksReadyAfterPolls: 0 });
  await env.power({ ...CONFIG, mode: 'always-on' }).start();
  assert.equal(env.w.tunnelPort, 50_001);

  const onDemand = world({ desired: 1, tasksReadyAfterPolls: 0 });
  await onDemand.power().start();
  assert.equal(onDemand.w.tunnelPort, 4311);
});

test('always-on mode: a read survives the exit of the process whose shared tunnel it used', async (t) => {
  const env = world({ desired: 1, tasksReadyAfterPolls: 0 });
  env.w.shared = 'open';
  const call = await alwaysOnClient(t, env);
  assert.ok(!(await call('hivemind_compute_list')).isError);
  assert.equal(env.w.tunnelsOpened, 0, 'an answering port is used as it is');

  env.w.resets = ['/api/compute/jobs'];
  assert.ok(!(await call('hivemind_compute_list')).isError);
  assert.equal(env.w.tunnelsOpened, 1);
  // Another process opens and closes the shared port again: this server no longer depends on it.
  env.w.shared = 'open';
  env.w.shared = 'closed';
  assert.ok(!(await call('hivemind_compute_list')).isError);
  assert.equal(env.w.tunnelsOpened, 1);
});

test('always-on mode: a change cut off by a closing shared tunnel is not sent again', async (t) => {
  const env = world({ desired: 1, tasksReadyAfterPolls: 0 });
  env.w.shared = 'open';
  const call = await alwaysOnClient(t, env);
  const path = '/api/compute/jobs/cmp-00000000-0000-4000-8000-000000000001/cancel';
  env.w.resets = [path];
  const result = await call('hivemind_compute_cancel', { jobId: 'cmp-00000000-0000-4000-8000-000000000001', reason: 'test' });
  assert.ok(result.isError);
  assert.match(result.content[0]!.text, /결과를 알 수 없습니다/);
  assert.equal(env.w.posts, 1);
});

for (const hung of ['own', 'shared'] as const) {
  test(`always-on mode: after a timeout on the ${hung} tunnel that no longer answers, a new tunnel is opened`, async () => {
    const env = world({ desired: 1, tasksReadyAfterPolls: 0 });
    const p = new ControlPlanePower({ apiUrl: 'http://127.0.0.1:4311/', operatorToken: TOKEN, config: { ...CONFIG, mode: 'always-on' }, system: env.system, fetchImpl: env.fetchImpl, pollMs: 1_000, probeTimeoutMs: 20 });
    if (hung === 'own') { await p.start(); env.w.tunnelHung = true; } else env.w.shared = 'hung';
    const before = env.w.tunnelsOpened;
    const get = (ms: number) => p.callFetch('http://127.0.0.1:4311/api/compute/jobs', { headers: { authorization: `Bearer ${TOKEN}` }, signal: AbortSignal.timeout(ms) });
    await assert.rejects(get(20), { name: 'TimeoutError' });
    assert.ok((await get(2_000)).ok);
    assert.equal(env.w.tunnelsOpened, before + 1);
    assert.equal(env.w.tunnelsClosed, hung === 'own' ? 1 : 0);
  });
}

test('always-on mode: a slow request does not close a tunnel that still answers', async () => {
  const env = world({ desired: 1, tasksReadyAfterPolls: 0 });
  let slow = false;
  const p = new ControlPlanePower({
    apiUrl: 'http://127.0.0.1:4311/', operatorToken: TOKEN, config: { ...CONFIG, mode: 'always-on' }, system: env.system, pollMs: 1_000,
    fetchImpl: async (input, init) => {
      if (slow && String(input).endsWith('/api/compute/jobs')) await new Promise((_, reject) => { init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true }); });
      return env.fetchImpl(input, init);
    },
  });
  await p.start();
  slow = true;
  const get = () => p.callFetch('http://127.0.0.1:4311/api/compute/jobs', { headers: { authorization: `Bearer ${TOKEN}` }, signal: AbortSignal.timeout(20) });
  await assert.rejects(get());
  await assert.rejects(get());
  assert.equal(env.w.tunnelsOpened, 1);
  assert.equal(env.w.tunnelsClosed, 0);
});

const alwaysOn = (env: ReturnType<typeof world>, extra: { fetchImpl?: typeof fetch } = {}) =>
  new ControlPlanePower({ apiUrl: 'http://127.0.0.1:4311/', operatorToken: TOKEN, config: { ...CONFIG, mode: 'always-on' }, system: env.system, fetchImpl: extra.fetchImpl ?? env.fetchImpl, pollMs: 1_000, probeTimeoutMs: 20 });
const authorized = (init: RequestInit = {}): RequestInit => ({ headers: { authorization: `Bearer ${TOKEN}` }, ...init });
const JOBS = 'http://127.0.0.1:4311/api/compute/jobs';

test('always-on mode: no tunnel is opened after the server closed, even when a reconnect was under way', async () => {
  const env = world({ desired: 1, tasksReadyAfterPolls: 0 });
  const p = alwaysOn(env);
  env.w.onAws = async (command) => { if (command === 'describe-tasks') await p.shutdown(); };
  await assert.rejects(p.callFetch(JOBS, authorized()));
  assert.equal(env.w.tunnelsOpened, 0);
});

test('always-on mode: a reconnect never raises a service that was lowered while it was under way', async () => {
  const env = world({ desired: 1, tasksReadyAfterPolls: 0 });
  const p = alwaysOn(env);
  env.w.onAws = (command) => { if (command === 'describe-services') env.w.desired = 0; };
  await assert.rejects(p.callFetch(JOBS, authorized()));
  assert.equal(env.w.desired, 0);
  assert.ok(!env.w.awsCalls.some((c) => c.startsWith('ecs update-service')));
});

test('always-on mode: after the tunnel process ends, nothing is sent to its old port', async () => {
  const env = world({ desired: 1, tasksReadyAfterPolls: 0 });
  const p = alwaysOn(env);
  await p.start();
  const old = String(env.w.tunnelPort);
  env.w.endTunnel();
  env.w.ports = [];
  assert.ok((await p.callFetch(JOBS, authorized())).ok);
  assert.ok(!env.w.ports.includes(old), env.w.ports.join());
  assert.equal(env.w.tunnelsOpened, 2);
});

test('always-on mode: an error answer or one lost check does not count as a silent tunnel', async () => {
  const env = world({ desired: 1, tasksReadyAfterPolls: 0 });
  let checks = 0;
  const silent = (init?: RequestInit) => new Promise<never>((_, reject) => { init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true }); });
  let slow = false;
  const p = alwaysOn(env, { fetchImpl: async (input, init) => {
    if (!slow) return env.fetchImpl(input, init);
    if (!String(input).endsWith('/health')) return silent(init);
    checks += 1;
    return checks === 1 ? silent(init) : new Response('busy', { status: 503 });
  } });
  await p.start();
  slow = true;
  await assert.rejects(p.callFetch(JOBS, authorized({ signal: AbortSignal.timeout(20) })));
  await assert.rejects(p.callFetch(JOBS, authorized({ signal: AbortSignal.timeout(100) })));
  assert.ok(checks >= 2);
  assert.equal(env.w.tunnelsClosed, 0);
});

test('always-on mode: a change that ran out of time while the tunnel was replaced is reported as not sent', async () => {
  const env = world({ desired: 1, tasksReadyAfterPolls: 0 });
  const p = alwaysOn(env);
  await p.start();
  env.w.tunnelHung = true;
  await assert.rejects(p.callFetch(JOBS, authorized({ signal: AbortSignal.timeout(10) })));
  const error = await p.callFetch(JOBS, authorized({ method: 'POST', body: '{}', signal: AbortSignal.timeout(5) })).then(() => null, (e: unknown) => e);
  assert.ok(requestWasNotSent(error));
  assert.equal(env.w.posts, 0);
});

test('always-on mode: a reconnect ignores the unread result of an earlier start', async () => {
  const env = world({ desired: 1, tasksReadyAfterPolls: 5, realSleepMs: 5 });
  const p = alwaysOn(env);
  assert.equal((await p.start(1)).state, 'starting');
  for (let i = 0; i < 200 && (await p.state()) !== 'running'; i += 1) await new Promise((r) => setTimeout(r, 5));
  env.w.endTunnel();
  assert.ok((await p.callFetch(JOBS, authorized())).ok);
  assert.equal(env.w.tunnelsOpened, 2);
});

for (const [profile, tool] of [['delivery', 'hivemind_delivery_list'], ['compute', 'hivemind_compute_list'], ['collab', 'hivemind_collab_list']] as const) {
  test(`${profile} profile: the server opens its own tunnel and never changes the desired count`, async (t) => {
    const env = world({ desired: 1, tasksReadyAfterPolls: 0 });
    const server = createHivemindMcpServer({ apiUrl: 'http://127.0.0.1:4311', operatorToken: TOKEN, profile, controlPlanePower: CONFIG, powerSystem: env.system, fetchImpl: env.fetchImpl });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: profile, version: '0.1.0' });
    await client.connect(clientTransport);
    t.after(() => client.close());
    assert.ok(!(await client.callTool({ name: tool, arguments: {} })).isError);
    assert.equal(env.w.tunnelsOpened, 1);
    await server.close();
    assert.equal(env.w.tunnelsClosed, 1);
    assert.ok(!env.w.awsCalls.some((c) => c.startsWith('ecs update-service')));
  });
}

for (const [name, script, expected] of [
  ['ends with SIGINT, so the plugin closes its AWS session', "process.on('SIGINT', () => process.exit(7))", { code: 7, signal: null }],
  ['is forced to end when it ignores SIGINT', "process.on('SIGINT', () => {})", { code: null, signal: 'SIGTERM' }],
] as const) {
  test(`a closed tunnel process ${name}`, async () => {
    const listeners = process.listenerCount('exit');
    const child = spawn(process.execPath, ['-e', `${script}; setInterval(() => {}, 1000); console.log('up')`], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const exited = new Promise((resolve) => { child.once('exit', (code, signal) => resolve({ code, signal })); });
    let exits = 0;
    const tunnel = tunnelProcess(child, () => { exits += 1; }, 200);
    await new Promise((resolve) => { child.stdout!.once('data', resolve); });
    tunnel.close();
    tunnel.close();
    assert.deepEqual(await exited, expected);
    assert.equal(exits, 1);
    assert.equal(process.listenerCount('exit'), listeners, 'no exit listener is left behind');
  });
}

test('always-on mode: a start during a reconnect keeps its own time limit, then raises a lowered service', async () => {
  const env = world({ desired: 1, tasksReadyAfterPolls: 0 });
  const p = alwaysOn(env);
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  env.w.onAws = async (command) => { if (command === 'describe-services' && env.w.desired === 1) { await held; env.w.desired = 0; } };
  const reconnect = p.reconnect();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal((await p.start(20)).state, 'starting');
  release();
  assert.equal((await reconnect)?.state, 'stopped');
  assert.equal((await p.start()).state, 'running');
  assert.equal(env.w.desired, 1);
});

test('always-on mode: closing during a start leaves the raised service up', async () => {
  const env = world({ desired: 0, tasksReadyAfterPolls: 1 });
  const p = alwaysOn(env);
  env.w.onAws = async (command) => { if (command === 'describe-tasks') await p.shutdown(); };
  await p.start();
  assert.equal(env.w.tunnelsOpened, 0);
  assert.equal(env.w.desired, 1);
});

test('always-on mode: a start keeps a tunnel that answers while the API itself is slow', async () => {
  const env = world({ desired: 1, tasksReadyAfterPolls: 0 });
  let failing = false;
  const p = alwaysOn(env, { fetchImpl: async (input, init) => (failing && !String(input).endsWith('/health') ? new Response('{}', { status: 503 }) : env.fetchImpl(input, init)) });
  await p.start();
  failing = true;
  assert.equal((await p.start()).state, 'running');
  assert.equal(env.w.tunnelsClosed, 0);
});

test('on-demand mode: closing during the first lookups of a start still lowers the service it raises', async () => {
  const env = world({ desired: 0, tasksReadyAfterPolls: 1 });
  const p = env.power();
  let closing: Promise<string> | undefined;
  env.w.onAws = (command) => { if (command === 'describe-services') closing ??= p.shutdown(); };
  await p.start();
  assert.equal(await closing, 'stopped');
  assert.equal(env.w.desired, 0);
  assert.equal(env.w.tunnelOpen, false);
});

test('on-demand mode: a replaced tunnel gets time to free its port before the next one opens on it', async () => {
  const env = world({ desired: 1, tasksReadyAfterPolls: 0 });
  const p = env.power();
  await p.start();
  env.w.tunnelOpen = false;
  const before = env.w.now;
  assert.equal((await p.start()).state, 'running');
  assert.ok(env.w.now - before >= 3_000);
});
