import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  DeliveryLease,
  DeliveryModelUsage,
  DeliveryPreflightReport,
  DeliveryProvider,
} from '../../../packages/contracts/src/delivery.js';
import type { S3ObjectPort } from '../../../packages/adapters/src/aws-s3-artifacts.js';
import {
  assertNoForbiddenAgyBillingEnv,
  invokeAgyCli,
  redactAgyOutput,
  type AgyMode,
  type AgyOutputFormat,
} from '../../../packages/adapters/src/agy.js';
import { processEnvironment } from '../../../packages/adapters/src/process.js';
import {
  acquireAgyAuthLock,
  AgyAuthenticationExpiredError,
  assertIsolatedAgyPaths,
  collectAgyCredentialSecrets,
  hardenAgyAuthStore,
} from './agy-auth-guard.js';
import {
  buildWorkerPrompt,
  runWorkerPreflight,
  type WorkerPromptSpec,
} from './aws-worker-policy.js';
import { runAwsWorkerOnce, type AwsWorkerExecutor } from './aws-worker-runtime.js';
import { usageOutcome } from './model-usage.js';

export interface SelfHostedDeliveryWorkerConfig {
  apiUrl: string;
  workerId: string;
  workerToken: string;
  provider: DeliveryProvider;
  cliCommand?: string;
  model?: string;
  mode?: AgyMode;
  outputFormat?: AgyOutputFormat;
  sandbox?: boolean;
  /** When true, refuses disabling `--sandbox` (enforced on persistent AWS agy workers). */
  requireSandbox?: boolean;
  /** When true, requires an existing non-empty `~/.gemini` OAuth store before running `agy`. */
  requireAuthStore?: boolean;
  /** When true, refuses startup/run if forbidden API-key/GCP billing env vars are present. */
  strictAuthEnv?: boolean;
  /** Persistent OAuth credential home directory (defaults to `home` / `HOME`). */
  authHome?: string;
  /** Exclusive lock file serializing concurrent `agy` runs/OAuth refreshes (defaults to `<authHome>/.hivemind-agy.lock`). */
  authLockFile?: string;
  authLockTtlMs?: number;
  authLockWaitTimeoutMs?: number;
  timeoutMs?: number;
  leaseMs?: number;
  heartbeatMs?: number;
  workRoot?: string;
  home?: string;
  /** Optional direct S3 artifact port; omitted means HTTP/SSM relay through the Control Plane. */
  s3?: S3ObjectPort;
  /** Optional custom executor override (used by tests or non-agy providers). */
  executor?: AwsWorkerExecutor;
  fetchImpl?: typeof fetch;
}

export interface DeliveryLoopOptions {
  once?: boolean;
  pollMs?: number;
  idleTimeoutMs?: number;
  maxLifetimeMs?: number;
  exitOnAuthExpired?: boolean;
  signal?: AbortSignal;
  now?: () => number;
  onLog?: (message: string) => void;
  onError?: (message: string) => void;
}

export interface DeliveryLoopResult {
  stopReason: 'once' | 'idle_timeout' | 'max_lifetime' | 'auth_expired' | 'aborted';
  processedCount: number;
  failedCount: number;
}

interface SelfHostedWorkerSpec extends WorkerPromptSpec {
  priorConversationId?: string | null;
  bundle?: { baseCommit: string; bundleSha256: string; sizeBytes: number; fileCount: number; s3Key?: string };
  latestCheckpointRef?: string | null;
}

/**
 * S3ObjectPort backed by the Control Plane HTTP/SSM artifact relay endpoints so a self-hosted worker
 * needs only `HIVEMIND_API_URL` and `HIVEMIND_WORKER_TOKEN` (no direct AWS IAM credentials).
 */
export function createControlPlaneDeliveryArtifactsPort(options: {
  apiUrl: string;
  workerToken: string;
  workerId: string;
  taskId: string;
  runId: string;
  leaseToken: string;
  bundleS3Key: string;
  checkpointS3Key?: string;
  fetchImpl?: typeof fetch;
}): S3ObjectPort {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = new URL(options.apiUrl);
  const leaseHeaders = {
    authorization: `Bearer ${options.workerToken}`,
    'x-hivemind-worker-id': options.workerId,
    'x-hivemind-lease-token': options.leaseToken,
  };

  return {
    async getObject(key, expectedSha256, signal) {
      let path: string;
      if (key === options.bundleS3Key) {
        path = `/api/delivery/tasks/${encodeURIComponent(options.taskId)}/bundle?runId=${encodeURIComponent(options.runId)}`;
      } else if (options.checkpointS3Key && key === options.checkpointS3Key) {
        path = `/api/delivery/tasks/${encodeURIComponent(options.taskId)}/checkpoint?runId=${encodeURIComponent(options.runId)}`;
      } else {
        throw new Error(`Control-plane artifact relay refuses unexpected key: ${key}`);
      }
      const res = await fetchImpl(new URL(path, baseUrl), {
        method: 'GET',
        redirect: 'error',
        headers: leaseHeaders,
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000),
      });
      if (!res.ok) throw new Error(`Artifact download ${path} failed (${res.status})`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (expectedSha256) {
        const actual = createHash('sha256').update(bytes).digest('hex');
        if (actual !== expectedSha256.toLowerCase()) {
          throw new Error(`Artifact SHA-256 mismatch for ${key}`);
        }
      }
      return bytes;
    },

    async putObject(key, body, _contentType, signal) {
      const sha256 = createHash('sha256').update(body).digest('hex');
      const expectedPatchKey = `patches/${options.taskId}/${options.runId}.patch`;
      const expectedCheckpointKey = `sessions/${options.taskId}/${options.runId}.json`;
      const textBody = Buffer.from(body).toString('utf8');
      if (key === expectedPatchKey) {
        const res = await fetchImpl(new URL(`/api/delivery/tasks/${encodeURIComponent(options.taskId)}/patch`, baseUrl), {
          method: 'POST',
          redirect: 'error',
          headers: {
            authorization: `Bearer ${options.workerToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            workerId: options.workerId,
            runId: options.runId,
            leaseToken: options.leaseToken,
            patch: textBody,
            patchSha256: sha256,
          }),
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000),
        });
        if (!res.ok) throw new Error(`Patch upload failed (${res.status})`);
        return { sha256 };
      }
      if (key === expectedCheckpointKey) {
        const res = await fetchImpl(
          new URL(`/api/delivery/tasks/${encodeURIComponent(options.taskId)}/checkpoint`, baseUrl),
          {
            method: 'POST',
            redirect: 'error',
            headers: {
              authorization: `Bearer ${options.workerToken}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              workerId: options.workerId,
              runId: options.runId,
              leaseToken: options.leaseToken,
              checkpoint: textBody,
            }),
            signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000),
          },
        );
        if (!res.ok) throw new Error(`Checkpoint upload failed (${res.status})`);
        return { sha256 };
      }
      throw new Error(`Control-plane artifact relay refuses unexpected upload key: ${key}`);
    },
  };
}

/**
 * Polls the Control Plane once for a queued SW delivery task matching `config.provider`, executes it on
 * this self-hosted machine (for `agy`, using the host's locally logged-in official `agy` CLI), uploads
 * the resulting clean patch to S3 (directly or via the Control Plane HTTP/SSM relay), and hands off to
 * the independent verifier and trusted Draft PR Publisher.
 */
export async function runDeliveryOnce(
  config: SelfHostedDeliveryWorkerConfig,
  signal?: AbortSignal,
): Promise<boolean> {
  const fetchImpl = config.fetchImpl ?? fetch;
  const baseUrl = new URL(config.apiUrl);
  if (!['http:', 'https:'].includes(baseUrl.protocol)) {
    throw new Error('API URL must use HTTP or HTTPS');
  }
  const authHome = config.authHome ?? config.home ?? process.env.HOME ?? homedir();
  const effectiveWorkRoot = config.workRoot ?? tmpdir();
  if (config.provider === 'agy') {
    if (config.requireSandbox && config.sandbox === false) {
      throw new Error('Persistent agy worker requires --sandbox to stay enabled');
    }
    if (config.strictAuthEnv) {
      assertNoForbiddenAgyBillingEnv(process.env);
    }
    await assertIsolatedAgyPaths(authHome, effectiveWorkRoot);
  }
  const controller = new AbortController();
  const workSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const runtimeSecrets = new Set<string>([config.workerToken]);
  const redact = (value: string) => redactAgyOutput(value, [...runtimeSecrets]);

  const postJson = async <T>(
    path: string,
    body: unknown,
    requestSignal: AbortSignal = workSignal,
  ): Promise<T> => {
    const res = await fetchImpl(new URL(path, baseUrl), {
      method: 'POST',
      redirect: 'error',
      headers: {
        authorization: `Bearer ${config.workerToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.any([requestSignal, AbortSignal.timeout(30_000)]),
    });
    if (!res.ok) throw new Error(`Delivery worker request ${path} failed (${res.status})`);
    return (await res.json()) as T;
  };

  const lease = await postJson<DeliveryLease | null>('/api/delivery/workers/claim', {
    workerId: config.workerId,
    provider: config.provider,
    ...(config.leaseMs !== undefined ? { leaseMs: config.leaseMs } : {}),
  });
  if (!lease) return false;

  const taskId = lease.task.id;
  const runId = lease.runId;
  const leaseToken = lease.leaseToken;
  const taskPath = `/api/delivery/tasks/${encodeURIComponent(taskId)}`;
  const heartbeatStop = new AbortController();
  const heartbeatSignal = AbortSignal.any([workSignal, heartbeatStop.signal]);
  const heartbeatMs = config.heartbeatMs ?? Math.min(15_000, Math.floor((config.leaseMs ?? 60_000) / 3));

  const heartbeats = (async () => {
    try {
      while (!heartbeatSignal.aborted) {
        await delay(heartbeatMs, undefined, { signal: heartbeatSignal });
        await postJson(
          `${taskPath}/heartbeat`,
          {
            workerId: config.workerId,
            runId,
            leaseToken,
            ...(config.leaseMs !== undefined ? { leaseMs: config.leaseMs } : {}),
          },
          heartbeatSignal,
        );
      }
    } catch (error) {
      if (!heartbeatStop.signal.aborted && !workSignal.aborted) {
        controller.abort(
          new Error(
            `Delivery worker heartbeat rejected or unavailable: ${error instanceof Error ? error.message : 'unknown error'}`,
          ),
        );
      }
    }
  })();

  try {
    const specUrl = new URL(`${taskPath}/worker-spec`, baseUrl);
    specUrl.searchParams.set('runId', runId);
    const specRes = await fetchImpl(specUrl, {
      method: 'GET',
      redirect: 'error',
      headers: {
        authorization: `Bearer ${config.workerToken}`,
        'x-hivemind-worker-id': config.workerId,
        'x-hivemind-lease-token': leaseToken,
      },
      signal: AbortSignal.any([workSignal, AbortSignal.timeout(15_000)]),
    });
    if (!specRes.ok) {
      throw new Error(`Failed to fetch delivery worker spec (${specRes.status})`);
    }
    const spec = (await specRes.json()) as SelfHostedWorkerSpec;
    if (spec.provider !== config.provider) {
      throw new Error('Delivery task provider does not match this worker');
    }

    const bundleS3Key = spec.bundle?.s3Key ?? lease.task.bundle?.s3Key;
    const bundleSha256 = spec.bundle?.bundleSha256 ?? lease.task.bundle?.bundleSha256;
    if (!bundleS3Key || !bundleSha256) {
      throw new Error('Delivery task is missing its pinned S3 bundle manifest');
    }
    const checkpointS3Key = spec.latestCheckpointRef ?? lease.task.latestCheckpointRef ?? undefined;

    const s3 =
      config.s3 ??
      createControlPlaneDeliveryArtifactsPort({
        apiUrl: config.apiUrl,
        workerToken: config.workerToken,
        workerId: config.workerId,
        taskId,
        runId,
        leaseToken,
        bundleS3Key,
        ...(checkpointS3Key ? { checkpointS3Key } : {}),
        fetchImpl,
      });

    let reportedConversationId: string | undefined;
    const forbiddenPatchValues: string[] = [config.workerToken];
    const addForbiddenSecrets = (values: readonly string[]) => {
      for (const secret of values) {
        if (secret && secret.length >= 8) {
          runtimeSecrets.add(secret);
          if (!forbiddenPatchValues.includes(secret)) forbiddenPatchValues.push(secret);
        }
      }
    };

    const executor: AwsWorkerExecutor = config.executor ?? {
      async run(ctx) {
        if (config.provider !== 'agy') {
          throw new Error(`Self-hosted delivery default executor supports agy; configure a custom executor for ${config.provider}`);
        }
        const home = authHome;
        const cliBin = config.cliCommand ?? 'agy';
        const lockFile =
          config.authLockFile ??
          (config.authHome
            ? join(config.authHome, '.hivemind-agy.lock')
            : join(tmpdir(), `hivemind-agy-${createHash('sha256').update(resolve(home)).digest('hex').slice(0, 16)}.lock`));
        const configuredTimeout = spec.executionPolicy?.maxIterationDurationMs ?? config.timeoutMs ?? 600_000;
        const lock = await acquireAgyAuthLock(lockFile, {
          workerId: config.workerId,
          ttlMs: config.authLockTtlMs ?? Math.max(configuredTimeout + 120_000, 180_000),
          waitTimeoutMs: config.authLockWaitTimeoutMs ?? 30_000,
          signal: ctx.signal,
        });

        try {
          await hardenAgyAuthStore(home, { requireAuthStore: config.requireAuthStore });
          addForbiddenSecrets(await collectAgyCredentialSecrets(home));

          const preflightEnv = processEnvironment(home, 'agy');
          const preflight: Omit<DeliveryPreflightReport, 'checkedAt'> = await runWorkerPreflight({
            runId: ctx.runId,
            provider: 'agy',
            cliBin,
            workspacePath: ctx.workspacePath,
            authReady: true,
            executionPolicy: spec.executionPolicy,
            env: preflightEnv,
            signal: ctx.signal,
          });
          await postJson(`${taskPath}/preflight`, preflight, ctx.signal);
          if (!preflight.ok) {
            throw new Error(`Worker preflight failed: ${preflight.reason ?? 'unknown preflight failure'}`);
          }

          const prompt = buildWorkerPrompt(spec, Boolean(ctx.restoredCheckpointPatch));
          const invoked = await invokeAgyCli({
            agyCommand: cliBin,
            cwd: ctx.workspacePath,
            prompt,
            signal: ctx.signal,
            timeoutMs: configuredTimeout,
            model: config.model,
            mode: config.mode,
            outputFormat: config.outputFormat,
            sandbox: config.requireSandbox ? true : config.sandbox,
            conversationId: spec.priorConversationId ?? undefined,
            home,
            redactSecrets: [...runtimeSecrets],
          });

          // Re-scan ~/.gemini after execution so any freshly rotated OAuth token is also blocked from patches.
          addForbiddenSecrets(await collectAgyCredentialSecrets(home));

          const usageReport: Omit<DeliveryModelUsage, 'recordedAt' | 'provider'> = {
            runId: ctx.runId,
            iteration: ctx.iteration,
            outcome: usageOutcome(invoked.evidence.status),
            inputTokens: invoked.evidence.usage?.inputTokens ?? null,
            cachedInputTokens: invoked.evidence.usage?.cachedInputTokens ?? null,
            cacheWriteInputTokens: invoked.cacheWriteInputTokens,
            outputTokens: invoked.evidence.usage?.outputTokens ?? null,
            reasoningOutputTokens: invoked.reasoningOutputTokens,
            source: invoked.evidence.usage ? 'agy_json' : 'unavailable',
            durationMs: Math.max(0, Math.round(invoked.durationMs)),
          };
          await postJson(`${taskPath}/model-usage`, usageReport, ctx.signal).catch(() => undefined);

          if (invoked.evidence.status !== 'passed') {
            const detail = redact(invoked.summary || invoked.evidence.stderr || `agy ${invoked.evidence.status}`).slice(0, 1800);
            const message = `agy CLI failed (${invoked.evidence.status}, exit ${invoked.evidence.exitCode ?? 'null'}): ${detail}`;
            if (invoked.authError) {
              throw new AgyAuthenticationExpiredError(message);
            }
            throw new Error(message);
          }
          if (invoked.conversationId) {
            reportedConversationId = invoked.conversationId;
          }
          return {
            summary: redact(invoked.summary || `agy iteration ${ctx.iteration} completed.`).slice(0, 4000),
          };
        } finally {
          await lock.release().catch(() => undefined);
        }
      },
    };

    if (config.workRoot) {
      await mkdir(config.workRoot, { recursive: true, mode: 0o700 });
    }
    const outcome = await runAwsWorkerOnce({
      taskId,
      runId,
      iteration: lease.task.currentIteration,
      baseCommit: spec.baseCommit,
      bundleS3Key,
      bundleSha256,
      checkpointS3Key,
      preserveWorkspaceOnRetry: spec.executionPolicy?.preserveWorkspaceOnRetry ?? false,
      s3,
      abortSignal: workSignal,
      workRoot: config.workRoot,
      forbiddenPatchValues,
      control: {
        async reportSpotInterrupted() {
          // Self-hosted workers do not receive Fargate Spot SIGTERM signals.
        },
      },
      executor,
    });

    heartbeatStop.abort();
    await heartbeats;
    workSignal.throwIfAborted();

    if (outcome.kind !== 'completed') {
      throw new Error('Self-hosted delivery worker did not reach completion');
    }

    await postJson(`${taskPath}/worker-completed`, {
      workerId: config.workerId,
      runId,
      leaseToken,
      patchS3Key: outcome.patchS3Key,
      patchSha256: outcome.patchSha256,
      summary: redact(outcome.summary).slice(0, 4000),
      ...(outcome.checkpointS3Key ? { checkpointS3Key: outcome.checkpointS3Key } : {}),
      ...(reportedConversationId ? { conversationId: reportedConversationId } : {}),
    });
    return true;
  } catch (error) {
    if (!workSignal.aborted) {
      const safeReason = redact(error instanceof Error ? error.message : 'Unknown self-hosted delivery worker error').slice(0, 2000);
      await postJson(
        `${taskPath}/worker-failed`,
        { workerId: config.workerId, runId, leaseToken, reason: safeReason },
        AbortSignal.timeout(10_000),
      ).catch(() => undefined);
    }
    throw error;
  } finally {
    heartbeatStop.abort();
    await heartbeats;
  }
}

/**
 * Polling loop for a self-hosted or AWS persistent Fargate `agy` delivery worker.
 * Enforces idle auto-stop (`idleTimeoutMs`), hard maximum lifetime (`maxLifetimeMs`), and optional
 * fail-fast shutdown on OAuth expiration (`exitOnAuthExpired`) so Fargate compute drops to $0/hr
 * whenever no work is queued or operator SSM re-login is needed.
 */
export async function runDeliveryLoop(
  config: SelfHostedDeliveryWorkerConfig,
  options: DeliveryLoopOptions = {},
): Promise<DeliveryLoopResult> {
  const now = options.now ?? Date.now;
  const pollMs = options.pollMs ?? 2_000;
  const startedAt = now();
  let lastActiveAt = startedAt;
  let processedCount = 0;
  let failedCount = 0;

  const lifetimeController = new AbortController();
  const loopSignal = options.signal
    ? AbortSignal.any([options.signal, lifetimeController.signal])
    : lifetimeController.signal;
  const maxLifetimeTimer =
    options.maxLifetimeMs !== undefined
      ? setTimeout(() => {
          lifetimeController.abort(new Error('Persistent delivery worker reached maxLifetimeMs'));
        }, options.maxLifetimeMs)
      : undefined;

  try {
    while (!loopSignal.aborted) {
      if (options.maxLifetimeMs !== undefined && now() - startedAt >= options.maxLifetimeMs) {
        options.onLog?.('Persistent delivery worker reached max lifetime; exiting cleanly.');
        return { stopReason: 'max_lifetime', processedCount, failedCount };
      }

      try {
        const processed = await runDeliveryOnce(config, loopSignal);
        if (processed) {
          processedCount += 1;
          lastActiveAt = now();
          options.onLog?.(`${config.provider} delivery patch submitted to control plane.`);
        } else {
          options.onLog?.('No approved delivery task available.');
        }
      } catch (error) {
        if (lifetimeController.signal.aborted && !options.signal?.aborted) {
          return { stopReason: 'max_lifetime', processedCount, failedCount };
        }
        if (options.signal?.aborted) {
          return { stopReason: 'aborted', processedCount, failedCount };
        }
        failedCount += 1;
        lastActiveAt = now();
        const message = redactAgyOutput(
          error instanceof Error ? error.message : 'Delivery worker execution failed.',
          [config.workerToken],
        );
        options.onError?.(message);
        if (options.exitOnAuthExpired && error instanceof AgyAuthenticationExpiredError) {
          options.onError?.(
            'Authentication expired; stopping persistent worker immediately to avoid idle billing until SSM OOB re-login.',
          );
          return { stopReason: 'auth_expired', processedCount, failedCount };
        }
        if (options.once) throw error;
      }

      if (options.once) {
        return { stopReason: 'once', processedCount, failedCount };
      }
      if (lifetimeController.signal.aborted && !options.signal?.aborted) {
        return { stopReason: 'max_lifetime', processedCount, failedCount };
      }
      if (options.signal?.aborted) {
        return { stopReason: 'aborted', processedCount, failedCount };
      }
      if (options.idleTimeoutMs !== undefined && now() - lastActiveAt >= options.idleTimeoutMs) {
        options.onLog?.(
          `No queued ${config.provider} delivery tasks for ${options.idleTimeoutMs}ms; exiting cleanly to stop idle compute.`,
        );
        return { stopReason: 'idle_timeout', processedCount, failedCount };
      }

      const remainingLifetime =
        options.maxLifetimeMs !== undefined ? Math.max(0, options.maxLifetimeMs - (now() - startedAt)) : pollMs;
      const remainingIdle =
        options.idleTimeoutMs !== undefined ? Math.max(0, options.idleTimeoutMs - (now() - lastActiveAt)) : pollMs;
      const waitMs = Math.min(pollMs, remainingLifetime, remainingIdle);
      if (waitMs > 0) {
        await delay(waitMs, undefined, { signal: loopSignal }).catch(() => undefined);
      }
    }

    if (lifetimeController.signal.aborted && !options.signal?.aborted) {
      return { stopReason: 'max_lifetime', processedCount, failedCount };
    }
    return { stopReason: 'aborted', processedCount, failedCount };
  } finally {
    if (maxLifetimeTimer) clearTimeout(maxLifetimeTimer);
  }
}
