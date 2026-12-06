import { createHash, createHmac } from 'node:crypto';
import { assertAwsRegion } from './autonomous-aws-region.js';
import type { AwsEcsCredentials } from './aws-ecs-driver.js';

export interface PersistentAgyWorkerDriverConfig {
  region: string;
  allowedRegions?: string[];
  clusterArn: string;
  taskDefinition: string;
  taskFamily?: string;
  subnets: string[];
  securityGroups: string[];
  assignPublicIp?: 'ENABLED' | 'DISABLED';
  credentials: () => Promise<AwsEcsCredentials> | AwsEcsCredentials;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export interface PersistentAgyWakeResult {
  action: 'started' | 'already_running';
  taskArn: string;
}

export interface AgyWorkerTtlSweepSummary {
  clusterArn: string;
  taskFamily: string;
  checked: number;
  stopped: { taskArn: string; ageMs: number; reason: string }[];
  kept: { taskArn: string; ageMs: number }[];
  errors: string[];
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function hmac(key: Buffer | string, value: string): Buffer {
  return createHmac('sha256', key).update(value, 'utf8').digest();
}

function signAwsJsonRequest(options: {
  service: string;
  region: string;
  host: string;
  target: string;
  body: string;
  credentials: AwsEcsCredentials;
  nowMs: number;
}): Record<string, string> {
  const iso = new Date(options.nowMs).toISOString().replace(/[:-]|\.\d{3}/g, '');
  const amzDate = iso.slice(0, 15) + 'Z';
  const dateStamp = iso.slice(0, 8);
  const payloadHash = sha256Hex(options.body);
  const headers: Record<string, string> = {
    'content-type': 'application/x-amz-json-1.1',
    host: options.host,
    'x-amz-date': amzDate,
    'x-amz-target': options.target,
    ...(options.credentials.sessionToken ? { 'x-amz-security-token': options.credentials.sessionToken } : {}),
  };
  const sortedKeys = Object.keys(headers).sort();
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${headers[k]!.trim()}\n`).join('');
  const signedHeaders = sortedKeys.join(';');
  const canonicalRequest = ['POST', '/', '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${dateStamp}/${options.region}/${options.service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const kDate = hmac(`AWS4${options.credentials.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, options.region);
  const kService = hmac(kRegion, options.service);
  const kSigning = hmac(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');
  return {
    ...headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${options.credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

export function extractTaskDefinitionFamily(taskDefinition: string): string {
  const trimmed = taskDefinition.trim();
  const afterSlash = trimmed.includes('/') ? trimmed.slice(trimmed.lastIndexOf('/') + 1) : trimmed;
  const family = afterSlash.includes(':') ? afterSlash.slice(0, afterSlash.indexOf(':')) : afterSlash;
  if (!family || !/^[A-Za-z0-9_-]{1,255}$/.test(family)) {
    throw new Error(`Invalid ECS task definition family: ${taskDefinition}`);
  }
  return family;
}

async function callEcsApi(options: {
  region: string;
  action: 'ListTasks' | 'DescribeTasks' | 'RunTask' | 'StopTask';
  payload: Record<string, unknown>;
  credentials: () => Promise<AwsEcsCredentials> | AwsEcsCredentials;
  fetchImpl: typeof fetch;
  nowMs: number;
  signal?: AbortSignal;
}): Promise<Record<string, unknown>> {
  const creds = await options.credentials();
  const host = `ecs.${options.region}.amazonaws.com`;
  const body = JSON.stringify(options.payload);
  const headers = signAwsJsonRequest({
    service: 'ecs',
    region: options.region,
    host,
    target: `AmazonEC2ContainerServiceV20141113.${options.action}`,
    body,
    credentials: creds,
    nowMs: options.nowMs,
  });
  const response = await options.fetchImpl(`https://${host}/`, {
    method: 'POST',
    headers,
    body,
    redirect: 'error',
    signal: options.signal ?? AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(`AWS ECS ${options.action} failed with HTTP ${response.status}`);
  }
  return (await response.json()) as Record<string, unknown>;
}

/**
 * On-demand launcher for the single persistent Fargate + KMS EFS Antigravity (`agy`) worker.
 *
 * Guarantees at most one active `agy-worker` task is started so concurrent tasks do not race on
 * the shared EFS file-based OAuth store, and launches strictly on On-Demand `FARGATE` (never
 * Fargate Spot) with `enableExecuteCommand: true` so the operator can inspect or re-authenticate
 * via SSM without any public inbound port.
 */
export class AwsPersistentAgyWorkerDriver {
  readonly taskFamily: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly config: PersistentAgyWorkerDriverConfig) {
    assertAwsRegion(config.region, config.allowedRegions);
    if (!config.clusterArn.trim() || !config.taskDefinition.trim()) {
      throw new Error('Persistent agy worker driver requires clusterArn and taskDefinition');
    }
    if (!config.subnets.length || !config.securityGroups.length) {
      throw new Error('Persistent agy worker driver requires subnets and securityGroups');
    }
    this.taskFamily = config.taskFamily?.trim() || extractTaskDefinitionFamily(config.taskDefinition);
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.now = config.now ?? Date.now;
  }

  private async ecsCall(
    action: 'ListTasks' | 'DescribeTasks' | 'RunTask' | 'StopTask',
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return callEcsApi({
      region: this.config.region,
      action,
      payload,
      credentials: this.config.credentials,
      fetchImpl: this.fetchImpl,
      nowMs: this.now(),
      signal,
    });
  }

  async listActiveTaskArns(signal?: AbortSignal): Promise<string[]> {
    const listed = await this.ecsCall(
      'ListTasks',
      {
        cluster: this.config.clusterArn,
        family: this.taskFamily,
        desiredStatus: 'RUNNING',
      },
      signal,
    );
    const arns = Array.isArray(listed.taskArns)
      ? listed.taskArns.filter((v): v is string => typeof v === 'string' && v.length > 0)
      : [];
    return arns;
  }

  async ensureRunning(reasonTaskId: string, signal?: AbortSignal): Promise<PersistentAgyWakeResult> {
    const active = await this.listActiveTaskArns(signal);
    if (active.length > 0) {
      return { action: 'already_running', taskArn: active[0]! };
    }

    const result = await this.ecsCall(
      'RunTask',
      {
        cluster: this.config.clusterArn,
        taskDefinition: this.config.taskDefinition,
        count: 1,
        launchType: 'FARGATE',
        enableExecuteCommand: true,
        startedBy: 'hivemind-agy-worker',
        networkConfiguration: {
          awsvpcConfiguration: {
            subnets: this.config.subnets,
            securityGroups: this.config.securityGroups,
            assignPublicIp: this.config.assignPublicIp ?? 'ENABLED',
          },
        },
        tags: [
          { key: 'hivemind:kind', value: 'persistent-agy-worker' },
          { key: 'hivemind:wakeTaskId', value: reasonTaskId.slice(0, 128) },
        ],
      },
      signal,
    );
    const tasks = result.tasks as { taskArn?: string }[] | undefined;
    const taskArn = tasks?.[0]?.taskArn;
    if (!taskArn) throw new Error('AWS ECS RunTask for persistent agy worker returned no taskArn');
    return { action: 'started', taskArn };
  }
}

/**
 * Out-of-band ECS TTL Guard for the persistent Antigravity (`agy`) worker.
 * Sweeps ONLY tasks belonging to `taskFamily` whose runtime exceeds `maxLifetimeMs` and stops them
 * so idle/hung worker or SSM-login tasks cannot incur unbounded Fargate compute charges.
 */
export async function sweepExpiredAgyWorkerTasks(options: {
  region: string;
  allowedRegions?: string[];
  clusterArn: string;
  taskFamily: string;
  maxLifetimeMs: number;
  credentials: () => Promise<AwsEcsCredentials> | AwsEcsCredentials;
  fetchImpl?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal;
}): Promise<AgyWorkerTtlSweepSummary> {
  assertAwsRegion(options.region, options.allowedRegions);
  if (!Number.isSafeInteger(options.maxLifetimeMs) || options.maxLifetimeMs < 60_000) {
    throw new Error('maxLifetimeMs must be at least 60000 ms');
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const nowMs = (options.now ?? Date.now)();
  const summary: AgyWorkerTtlSweepSummary = {
    clusterArn: options.clusterArn,
    taskFamily: options.taskFamily,
    checked: 0,
    stopped: [],
    kept: [],
    errors: [],
  };

  const listed = await callEcsApi({
    region: options.region,
    action: 'ListTasks',
    payload: {
      cluster: options.clusterArn,
      family: options.taskFamily,
      desiredStatus: 'RUNNING',
    },
    credentials: options.credentials,
    fetchImpl,
    nowMs,
    signal: options.signal,
  });

  const taskArns = Array.isArray(listed.taskArns)
    ? listed.taskArns.filter((v): v is string => typeof v === 'string' && v.length > 0)
    : [];
  if (taskArns.length === 0) return summary;

  const described = await callEcsApi({
    region: options.region,
    action: 'DescribeTasks',
    payload: { cluster: options.clusterArn, tasks: taskArns },
    credentials: options.credentials,
    fetchImpl,
    nowMs,
    signal: options.signal,
  });

  const tasks = Array.isArray(described.tasks)
    ? (described.tasks as Array<{
        taskArn?: string;
        taskDefinitionArn?: string;
        lastStatus?: string;
        startedAt?: string | number;
        createdAt?: string | number;
      }>)
    : [];

  for (const task of tasks) {
    if (!task.taskArn) continue;
    // Fail-closed: double check the task actually belongs to the expected agy worker family.
    if (
      !task.taskDefinitionArn ||
      extractTaskDefinitionFamily(task.taskDefinitionArn) !== options.taskFamily
    ) {
      continue;
    }
    if (task.lastStatus === 'STOPPED' || task.lastStatus === 'DEPROVISIONING') continue;
    summary.checked += 1;

    const rawTimestamp = task.startedAt ?? task.createdAt;
    let startedMs: number | null = null;
    if (typeof rawTimestamp === 'number' && Number.isFinite(rawTimestamp)) {
      startedMs = rawTimestamp < 1e12 ? rawTimestamp * 1000 : rawTimestamp;
    } else if (typeof rawTimestamp === 'string' && rawTimestamp.trim()) {
      const parsed = Date.parse(rawTimestamp);
      if (Number.isFinite(parsed)) startedMs = parsed;
    }

    const ageMs = startedMs !== null ? Math.max(0, nowMs - startedMs) : options.maxLifetimeMs + 1;
    if (ageMs <= options.maxLifetimeMs) {
      summary.kept.push({ taskArn: task.taskArn, ageMs });
      continue;
    }

    const reason =
      startedMs === null
        ? 'HIVEMIND Agy Worker TTL Guard: task missing startedAt timestamp (fail-closed)'
        : `HIVEMIND Agy Worker TTL Guard: task exceeded max lifetime (${Math.round(ageMs / 1000)}s > ${Math.round(options.maxLifetimeMs / 1000)}s)`;
    try {
      await callEcsApi({
        region: options.region,
        action: 'StopTask',
        payload: { cluster: options.clusterArn, task: task.taskArn, reason: reason.slice(0, 255) },
        credentials: options.credentials,
        fetchImpl,
        nowMs,
        signal: options.signal,
      });
      summary.stopped.push({ taskArn: task.taskArn, ageMs, reason });
    } catch (error) {
      summary.errors.push(
        `StopTask ${task.taskArn}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300),
      );
    }
  }

  return summary;
}
