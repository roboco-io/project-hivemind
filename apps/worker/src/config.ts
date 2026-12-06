import { resolve } from 'node:path';
import { assertNoForbiddenAgyBillingEnv, type AgyMode, type AgyOutputFormat } from '../../../packages/adapters/src/agy.js';

export type WorkerMode = 'local' | 'delivery';

export interface LocalWorkerSettings {
  repositoryPath: string;
  worktreeRoot: string;
  repositoryId: string;
  codexCommand?: string;
  claudeCommand?: string;
  agyCommand?: string;
  mode?: AgyMode;
  outputFormat?: AgyOutputFormat;
  sandbox?: boolean;
  model?: string;
  testCommand: string[];
  setupCommand?: string[];
  timeoutMs: number;
  testTimeoutMs: number;
}

export interface SelfHostedDeliverySettings {
  cliCommand: string;
  model?: string;
  mode?: AgyMode;
  outputFormat?: AgyOutputFormat;
  sandbox?: boolean;
  requireSandbox?: boolean;
  requireAuthStore?: boolean;
  strictAuthEnv?: boolean;
  authHome?: string;
  authLockFile?: string;
  pollMs: number;
  idleTimeoutMs?: number;
  maxLifetimeMs?: number;
  exitOnAuthExpired?: boolean;
  timeoutMs: number;
  leaseMs: number;
  heartbeatMs: number;
  workRoot?: string;
}

export interface WorkerSettings {
  apiUrl: string;
  workerId: string;
  workerToken: string;
  provider: 'mock' | 'codex' | 'claude' | 'agy';
  workerMode: WorkerMode;
  repositoryId?: string;
  codex?: LocalWorkerSettings;
  claude?: LocalWorkerSettings;
  agy?: LocalWorkerSettings;
  delivery?: SelfHostedDeliverySettings;
}
function command(value: string | undefined, name: string, fallback?: string[]): string[] | undefined {
  if (value === undefined || value === '') return fallback;
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { throw new Error(`${name} must be a JSON argv array`); }
  if (!Array.isArray(parsed) || !parsed.length || parsed.length > 32 || parsed.some(item => typeof item !== 'string' || !item.trim() || item.length > 1000 || item.includes('\0'))) throw new Error(`${name} must be a nonempty JSON argv array`);
  return parsed as string[];
}
function timeout(value: string | undefined, fallback: number, name: string, min = 1000, max = 3600000): number {
  const ms = value === undefined || value === '' ? fallback : Number(value);
  if (!Number.isInteger(ms) || ms < min || ms > max) throw new Error(`${name} must be ${min}..${max} milliseconds`);
  return ms;
}
function agyMode(value: string | undefined): AgyMode {
  const mode = value?.trim() || 'accept-edits';
  if (mode !== 'accept-edits' && mode !== 'auto' && mode !== 'plan') {
    throw new Error('HIVEMIND_AGY_MODE must be accept-edits, auto or plan');
  }
  return mode;
}
function agyOutputFormat(value: string | undefined): AgyOutputFormat {
  const fmt = value?.trim() || 'json';
  if (fmt !== 'json' && fmt !== 'stream-json') {
    throw new Error('HIVEMIND_AGY_OUTPUT_FORMAT must be json or stream-json');
  }
  return fmt;
}
function boolFlag(value: string | undefined, fallback: boolean, name: string): boolean {
  if (value === undefined || value === '') return fallback;
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  throw new Error(`${name} must be true or false`);
}
function optionalTimeout(value: string | undefined, name: string, min = 1000, max = 86_400_000): number | undefined {
  if (value === undefined || value === '') return undefined;
  return timeout(value, min, name, min, max);
}
function agySandbox(value: string | undefined): boolean {
  return boolFlag(value, true, 'HIVEMIND_AGY_SANDBOX');
}
export function loadWorkerSettings(env: NodeJS.ProcessEnv): WorkerSettings {
  const provider = env.HIVEMIND_PROVIDER ?? 'mock';
  if (provider !== 'mock' && provider !== 'codex' && provider !== 'claude' && provider !== 'agy') {
    throw new Error('HIVEMIND_PROVIDER must be mock, codex, claude or agy');
  }
  const workerMode = (env.HIVEMIND_WORKER_MODE ?? 'local').trim();
  if (workerMode !== 'local' && workerMode !== 'delivery') {
    throw new Error('HIVEMIND_WORKER_MODE must be local or delivery');
  }
  const config: WorkerSettings = {
    apiUrl: env.HIVEMIND_API_URL ?? 'http://127.0.0.1:4310',
    workerId: env.HIVEMIND_WORKER_ID ?? (provider === 'mock' ? 'worker-local-1' : `worker-${provider}-1`),
    workerToken: env.HIVEMIND_WORKER_TOKEN ?? 'local-worker-only',
    provider,
    workerMode,
  };
  if (workerMode === 'delivery') {
    if (provider === 'mock') throw new Error('HIVEMIND_WORKER_MODE=delivery requires provider codex, claude or agy');
    const prefix = provider === 'codex' ? 'HIVEMIND_CODEX' : provider === 'claude' ? 'HIVEMIND_CLAUDE' : 'HIVEMIND_AGY';
    const cliCommand =
      provider === 'codex'
        ? env.HIVEMIND_CODEX_BIN ?? 'codex'
        : provider === 'claude'
          ? env.HIVEMIND_CLAUDE_BIN ?? 'claude'
          : env.HIVEMIND_AGY_BIN ?? 'agy';
    const leaseMs = timeout(env.HIVEMIND_DELIVERY_LEASE_MS, 60000, 'HIVEMIND_DELIVERY_LEASE_MS', 5000, 300000);
    const heartbeatMs = timeout(env.HIVEMIND_DELIVERY_HEARTBEAT_MS, Math.min(15000, Math.floor(leaseMs / 3)), 'HIVEMIND_DELIVERY_HEARTBEAT_MS', 1000, 120000);
    const pollMs = timeout(env.HIVEMIND_DELIVERY_POLL_MS, 2000, 'HIVEMIND_DELIVERY_POLL_MS', 200, 60000);
    const agyOptions =
      provider === 'agy'
        ? (() => {
            const sandbox = agySandbox(env.HIVEMIND_AGY_SANDBOX);
            const requireSandbox = boolFlag(env.HIVEMIND_AGY_REQUIRE_SANDBOX, false, 'HIVEMIND_AGY_REQUIRE_SANDBOX');
            if (requireSandbox && !sandbox) {
              throw new Error('HIVEMIND_AGY_SANDBOX cannot be false when HIVEMIND_AGY_REQUIRE_SANDBOX is true');
            }
            const strictAuthEnv = boolFlag(env.HIVEMIND_AGY_STRICT_AUTH_ENV, false, 'HIVEMIND_AGY_STRICT_AUTH_ENV');
            if (strictAuthEnv) {
              assertNoForbiddenAgyBillingEnv(env);
            }
            const requireAuthStore = boolFlag(env.HIVEMIND_AGY_REQUIRE_AUTH_STORE, false, 'HIVEMIND_AGY_REQUIRE_AUTH_STORE');
            const exitOnAuthExpired = boolFlag(env.HIVEMIND_AGY_EXIT_ON_AUTH_EXPIRED, false, 'HIVEMIND_AGY_EXIT_ON_AUTH_EXPIRED');
            const idleTimeoutMs = optionalTimeout(env.HIVEMIND_AGY_IDLE_TIMEOUT_MS, 'HIVEMIND_AGY_IDLE_TIMEOUT_MS', 1000, 86_400_000);
            const maxLifetimeMs = optionalTimeout(env.HIVEMIND_AGY_MAX_LIFETIME_MS, 'HIVEMIND_AGY_MAX_LIFETIME_MS', 5000, 86_400_000);
            return {
              mode: agyMode(env.HIVEMIND_AGY_MODE),
              outputFormat: agyOutputFormat(env.HIVEMIND_AGY_OUTPUT_FORMAT),
              sandbox,
              requireSandbox,
              requireAuthStore,
              strictAuthEnv,
              exitOnAuthExpired,
              ...(env.HIVEMIND_AGY_AUTH_HOME?.trim() ? { authHome: resolve(env.HIVEMIND_AGY_AUTH_HOME) } : {}),
              ...(env.HIVEMIND_AGY_LOCK_FILE?.trim() ? { authLockFile: resolve(env.HIVEMIND_AGY_LOCK_FILE) } : {}),
              ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
              ...(maxLifetimeMs !== undefined ? { maxLifetimeMs } : {}),
            };
          })()
        : {};
    config.delivery = {
      cliCommand,
      ...(env[`${prefix}_MODEL`] ? { model: env[`${prefix}_MODEL`] } : {}),
      ...agyOptions,
      pollMs,
      timeoutMs: timeout(env[`${prefix}_TIMEOUT_MS`], 600000, `${prefix}_TIMEOUT_MS`),
      leaseMs,
      heartbeatMs,
      ...(env.HIVEMIND_WORK_ROOT?.trim() ? { workRoot: resolve(env.HIVEMIND_WORK_ROOT) } : {}),
    };
    return config;
  }
  if (provider === 'mock') return config;
  if (!env.HIVEMIND_REPO_PATH?.trim()) throw new Error(`HIVEMIND_REPO_PATH is required for a ${provider} worker`);
  config.repositoryId = 'local';
  const prefix = provider === 'codex' ? 'HIVEMIND_CODEX' : provider === 'claude' ? 'HIVEMIND_CLAUDE' : 'HIVEMIND_AGY';
  const local: LocalWorkerSettings = {
    repositoryPath: resolve(env.HIVEMIND_REPO_PATH),
    worktreeRoot: resolve(env.HIVEMIND_WORKTREE_ROOT ?? 'data/worktrees'),
    repositoryId: 'local',
    ...(provider === 'codex'
      ? { codexCommand: env.HIVEMIND_CODEX_BIN ?? 'codex' }
      : provider === 'claude'
        ? { claudeCommand: env.HIVEMIND_CLAUDE_BIN ?? 'claude' }
        : {
            agyCommand: env.HIVEMIND_AGY_BIN ?? 'agy',
            mode: agyMode(env.HIVEMIND_AGY_MODE),
            outputFormat: agyOutputFormat(env.HIVEMIND_AGY_OUTPUT_FORMAT),
            sandbox: agySandbox(env.HIVEMIND_AGY_SANDBOX),
          }),
    ...(env[`${prefix}_MODEL`] ? { model: env[`${prefix}_MODEL`] } : {}),
    testCommand: command(env.HIVEMIND_TEST_COMMAND, 'HIVEMIND_TEST_COMMAND', ['npm', 'run', 'check'])!,
    ...(env.HIVEMIND_SETUP_COMMAND ? { setupCommand: command(env.HIVEMIND_SETUP_COMMAND, 'HIVEMIND_SETUP_COMMAND') } : {}),
    timeoutMs: timeout(env[`${prefix}_TIMEOUT_MS`], 600000, `${prefix}_TIMEOUT_MS`),
    testTimeoutMs: timeout(env.HIVEMIND_TEST_TIMEOUT_MS, 120000, 'HIVEMIND_TEST_TIMEOUT_MS'),
  };
  config[provider] = local;
  return config;
}
