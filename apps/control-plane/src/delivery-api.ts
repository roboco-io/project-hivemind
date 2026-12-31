import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { RequestApprovalInput } from '../../../packages/contracts/src/approval-policy.js';
import type {
  CreateDeliveryTask,
  DeliveryModelUsage,
  DeliveryPreflightReport,
  DeliveryProvider,
  DraftPrPublication,
  HumanDeliveryDecision,
  VerificationAttestation,
} from '../../../packages/contracts/src/delivery.js';
import {
  evaluateDeliveryExecuteApproval,
  makeOperatorDecisionRecord,
} from '../../../packages/core/src/approval-policy.js';
import { DeliveryStore } from '../../../packages/core/src/delivery.js';
import {
  assertProjectCapability,
  assertProjectRepository,
  DEFAULT_PROJECT_ID,
  type ProjectStore,
} from '../../../packages/core/src/projects.js';
import { DomainError, equalSecret } from '../../../packages/core/src/store.js';
import { authenticateRequest, getPrincipal, type HostAuthContext } from './auth.js';
import type { DeliveryOrchestrator } from './delivery-orchestrator.js';

const FORBIDDEN_CREDENTIAL_PATTERN = /(?:\bya29\.[A-Za-z0-9._-]{10,}|\bAIza[0-9A-Za-z_-]{20,}|\b1\/\/[0-9A-Za-z_-]{16,})/;

function assertArtifactHasNoSecrets(content: string, secrets: readonly string[]): void {
  for (const secret of secrets) {
    if (secret && secret.length >= 8 && content.includes(secret)) {
      throw new DomainError('Submitted artifact contains a protected token and was rejected', 400);
    }
  }
  if (FORBIDDEN_CREDENTIAL_PATTERN.test(content)) {
    throw new DomainError('Submitted artifact contains a provider credential pattern and was rejected', 400);
  }
}

function headerValue(value: string | string[] | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

export interface DeliveryApiOptions {
  store: DeliveryStore;
  projects?: ProjectStore;
  auth?: HostAuthContext;
  operatorToken: string;
  workerToken: string;
  orchestrator?: DeliveryOrchestrator;
  /** Host legacy agent token: may read only the tasks an autonomy trigger sends. */
  agentToken?: string;
  /** Repository and branch prefix of each autonomy trigger; a task matching one is readable by the legacy agent. */
  agentReadableScopes?: () => Promise<Array<{ repository: string; branchPrefix: string }>>;
}

export function registerDeliveryRoutes(app: FastifyInstance, options: DeliveryApiOptions): void {
  const { store, projects, auth, operatorToken, workerToken, orchestrator, agentToken, agentReadableScopes } = options;

  const authorize = (role: 'operator' | 'worker') => async (request: FastifyRequest, reply: FastifyReply) => {
    const expected = role === 'operator' ? operatorToken : workerToken;
    if (!equalSecret(request.headers.authorization ?? '', `Bearer ${expected}`)) {
      return reply.code(401).send({ error: 'Unauthorized' });
    }
  };

  const operatorOnly = authorize('operator');
  const workerOnly = authorize('worker');
  const isLegacyAgent = (request: FastifyRequest) =>
    Boolean(agentToken && agentReadableScopes) && equalSecret(request.headers.authorization ?? '', `Bearer ${agentToken}`);

  const operatorOrAgentRead = async (request: FastifyRequest, reply: FastifyReply) => {
    if (auth) {
      const p = await authenticateRequest(request, auth);
      if (p?.role === 'operator') return;
      if (p?.role === 'project_agent') {
        if (!p.scopes.has('delivery:read')) return reply.code(403).send({ error: "Project token lacks required scope 'delivery:read'" });
        return;
      }
      if (p?.role === 'legacy_agent' && agentReadableScopes) return;
      return reply.code(401).send({ error: 'Unauthorized' });
    }
    if (!isLegacyAgent(request) && !equalSecret(request.headers.authorization ?? '', `Bearer ${operatorToken}`)) {
      return reply.code(401).send({ error: 'Unauthorized' });
    }
  };

  const operatorOrAgentWrite = async (request: FastifyRequest, reply: FastifyReply) => {
    if (auth) {
      const p = await authenticateRequest(request, auth);
      if (p?.role === 'operator') return;
      if (p?.role === 'project_agent') {
        if (!p.scopes.has('delivery:write')) return reply.code(403).send({ error: "Project token lacks required scope 'delivery:write'" });
        return;
      }
      return reply.code(401).send({ error: 'Unauthorized' });
    }
    return operatorOnly(request, reply);
  };

  const legacyAgentFilter = async () => {
    const scopes = await agentReadableScopes!();
    return (task: Awaited<ReturnType<DeliveryStore['get']>>) =>
      scopes.some((s) => s.repository === task.delivery.repository && s.branchPrefix === task.delivery.branchPrefix);
  };

  app.get<{ Querystring: { projectId?: string } }>('/api/delivery/tasks', { onRequest: operatorOrAgentRead }, async (request) => {
    const principal = getPrincipal(request);
    if (principal?.role === 'project_agent') {
      const tasks = await store.list(principal.projectId);
      const events = await store.events();
      const ids = new Set(tasks.map((t) => t.id));
      return { storageBackend: store.storageBackend, tasks, events: events.filter((e) => ids.has(e.taskId)) };
    }
    if (principal?.role === 'legacy_agent' || (!auth && isLegacyAgent(request))) {
      const tasks = await store.list();
      const events = await store.events();
      const readable = await legacyAgentFilter();
      const visible = tasks.filter(readable);
      const ids = new Set(visible.map((t) => t.id));
      return { storageBackend: store.storageBackend, tasks: visible, events: events.filter((e) => ids.has(e.taskId)) };
    }
    const projectId = request.query.projectId?.trim() || undefined;
    const tasks = await store.list(projectId);
    const events = await store.events();
    if (!projectId) return { storageBackend: store.storageBackend, tasks, events };
    const ids = new Set(tasks.map((t) => t.id));
    return { storageBackend: store.storageBackend, tasks, events: events.filter((e) => ids.has(e.taskId)) };
  });

  app.get<{
    Querystring: {
      workloadClass?: string;
      minPlacementScore?: string;
      maxHourlyPriceUsd?: string;
      trendWindowHours?: string;
    };
  }>('/api/delivery/spot-placement', { onRequest: operatorOnly }, async (request) => {
    if (!orchestrator) {
      throw new DomainError('AWS Spot placement advisor is unavailable in local mock mode', 503);
    }
    const { workloadClass, minPlacementScore, maxHourlyPriceUsd, trendWindowHours } = request.query;
    return orchestrator.evaluateSpotPlacement(
      {
        ...(workloadClass ? { workloadClass } : {}),
        ...(minPlacementScore !== undefined ? { minPlacementScore: Number(minPlacementScore) } : {}),
        ...(maxHourlyPriceUsd !== undefined ? { maxHourlyPriceUsd: Number(maxHourlyPriceUsd) } : {}),
        ...(trendWindowHours !== undefined ? { trendWindowHours: Number(trendWindowHours) } : {}),
      },
      AbortSignal.timeout(20_000),
    );
  });

  app.post('/api/delivery/reconcile', { onRequest: operatorOnly, bodyLimit: 1024 }, async () => {
    if (!orchestrator) {
      throw new DomainError('Delivery orchestrator is unavailable in local mock mode', 503);
    }
    return orchestrator.reconcileRunningTasks(AbortSignal.timeout(30_000));
  });

  app.get<{ Params: { id: string } }>('/api/delivery/tasks/:id', { onRequest: operatorOrAgentRead }, async (request) => {
    const task = await store.get(request.params.id);
    const principal = getPrincipal(request);
    if (principal?.role === 'project_agent' && (task.projectId ?? DEFAULT_PROJECT_ID) !== principal.projectId) {
      throw new DomainError('Delivery task not found', 404);
    }
    if ((principal?.role === 'legacy_agent' || (!auth && isLegacyAgent(request))) && !(await legacyAgentFilter())(task)) {
      throw new DomainError('Delivery task not found', 404);
    }
    return { task, events: await store.events(request.params.id) };
  });

  app.post<{ Body: CreateDeliveryTask }>(
    '/api/delivery/tasks',
    { onRequest: operatorOrAgentWrite, bodyLimit: 131072 },
    async (request, reply) => {
      const principal = getPrincipal(request);
      let targetProjectId = request.body.projectId;
      if (principal?.role === 'project_agent') {
        if (targetProjectId && targetProjectId !== principal.projectId) {
          throw new DomainError(`Project token for '${principal.projectId}' cannot register tasks under '${targetProjectId}'`, 403);
        }
        targetProjectId = principal.projectId;
      }
      let policyContext: { extraAutoMergeRepositories?: readonly string[]; allowAgentAccess?: boolean } = {};
      if (projects && targetProjectId && targetProjectId !== DEFAULT_PROJECT_ID) {
        const project = await projects.get(targetProjectId);
        assertProjectCapability(project, 'delivery');
        assertProjectRepository(project, request.body.delivery.repository);
        if (request.body.budgetMicros > project.budget.maxDeliveryTaskBudgetMicros) {
          throw new DomainError(
            `Delivery budgetMicros (${request.body.budgetMicros}) exceeds project '${project.id}' ceiling (${project.budget.maxDeliveryTaskBudgetMicros})`,
            403,
          );
        }
        policyContext = {
          extraAutoMergeRepositories: project.delivery.autoMergeRepositories,
          allowAgentAccess: project.delivery.allowAgentAccess,
        };
      }
      const created = await store.create(
        { ...request.body, ...(targetProjectId ? { projectId: targetProjectId } : {}) },
        policyContext,
      );
      if (orchestrator) {
        await orchestrator.uploadAcceptanceSpec(created, AbortSignal.timeout(30_000));
      }
      return reply.code(201).send(created);
    },
  );

  app.post<{ Params: { id: string }; Body: RequestApprovalInput }>(
    '/api/delivery/tasks/:id/request-approval',
    { onRequest: operatorOrAgentWrite, bodyLimit: 16384 },
    async (request, reply) => {
      const principal = getPrincipal(request);
      const task = await store.get(request.params.id);
      const taskProjectId = task.projectId ?? DEFAULT_PROJECT_ID;
      if (principal?.role === 'project_agent' && taskProjectId !== principal.projectId) {
        throw new DomainError('Delivery task not found', 404);
      }
      const project =
        projects && taskProjectId !== DEFAULT_PROJECT_ID ? await projects.find(taskProjectId) : null;
      if (project) assertProjectCapability(project, 'delivery');

      const actorKind = principal?.role === 'operator' ? 'operator' : 'agent';
      const actorId =
        principal?.role === 'project_agent'
          ? `agent:${principal.tokenId}`
          : 'operator';

      const decision = evaluateDeliveryExecuteApproval({
        project,
        task,
        approvalFingerprint: String(request.body?.approvalFingerprint ?? ''),
        actorKind,
        actorId,
        agentAssessment: {
          ...(request.body?.recommendedOutcome ? { recommendedOutcome: request.body.recommendedOutcome } : {}),
          ...(request.body?.rationale ? { rationale: request.body.rationale } : {}),
        },
        nowIso: new Date().toISOString(),
      });

      let updated = await store.recordApprovalDecision(task.id, decision);
      if (decision.outcome === 'auto_approved') {
        const reason = request.body?.rationale?.trim()
          ? `[자동 승인 · 정책 ${decision.policyVersion}] ${request.body.rationale.trim()}`
          : `[자동 승인 · 정책 ${decision.policyVersion}] ${decision.summary}`;
        updated = await store.approve(task.id, request.body.approvalFingerprint, reason);
        if (orchestrator && updated.bundle?.s3Key) {
          if (updated.provider === 'agy' && orchestrator.agyDispatchMode !== 'spot') {
            if (orchestrator.agyDispatchMode === 'persistent') {
              const woken = await orchestrator.wakePersistentAgyWorker(updated.id, AbortSignal.timeout(30_000));
              if (woken) {
                console.log(
                  JSON.stringify({
                    event: 'hivemind.delivery.persistent_agy_woken',
                    taskId: updated.id,
                    action: woken.action,
                    ecsTaskArn: woken.taskArn,
                  }),
                );
              }
            }
          } else {
            const dispatched = await orchestrator.dispatchWorker(updated.id, AbortSignal.timeout(30_000));
            updated = dispatched.task;
          }
        }
        return reply.code(200).send({ decision, executed: true, task: updated });
      }
      if (decision.outcome === 'manual_approval_required') {
        return reply.code(202).send({ decision, executed: false, task: updated });
      }
      return reply.code(403).send({ error: decision.summary, decision, executed: false, task: updated });
    },
  );

  app.post<{ Params: { id: string }; Body: { approvalFingerprint: string; reason: string } }>(
    '/api/delivery/tasks/:id/approve',
    { onRequest: operatorOnly, bodyLimit: 16384 },
    async (request) => {
      const approved = await store.approve(request.params.id, request.body.approvalFingerprint, request.body.reason);
      const taskProjectId = approved.projectId ?? DEFAULT_PROJECT_ID;
      const project = projects && taskProjectId !== DEFAULT_PROJECT_ID ? await projects.find(taskProjectId) : null;
      await store.recordApprovalDecision(
        approved.id,
        makeOperatorDecisionRecord({
          project,
          gate: 'delivery_execute',
          targetKind: 'delivery_task',
          targetId: approved.id,
          targetTitle: approved.title,
          projectId: taskProjectId,
          approvalFingerprint: approved.approvalFingerprint,
          approved: true,
          reason: request.body.reason,
          nowIso: new Date().toISOString(),
        }),
      );
      if (orchestrator && approved.bundle?.s3Key) {
        if (approved.provider === 'agy' && orchestrator.agyDispatchMode !== 'spot') {
          if (orchestrator.agyDispatchMode === 'persistent') {
            const woken = await orchestrator.wakePersistentAgyWorker(approved.id, AbortSignal.timeout(30_000));
            if (woken) {
              console.log(
                JSON.stringify({
                  event: 'hivemind.delivery.persistent_agy_woken',
                  taskId: approved.id,
                  action: woken.action,
                  ecsTaskArn: woken.taskArn,
                }),
              );
            }
          }
          return store.get(approved.id);
        }
        const dispatched = await orchestrator.dispatchWorker(approved.id, AbortSignal.timeout(30_000));
        console.log(
          JSON.stringify({
            event: 'hivemind.delivery.worker_dispatched',
            taskId: approved.id,
            runId: dispatched.runId,
            iteration: dispatched.task.currentIteration,
            ecsTaskArn: dispatched.ecsTaskArn,
          }),
        );
        return dispatched.task;
      }
      return store.get(approved.id);
    },
  );

  app.post<{ Params: { id: string }; Body: DraftPrPublication }>(
    '/api/delivery/tasks/:id/publish-draft-pr',
    { onRequest: operatorOnly, bodyLimit: 32768 },
    async (request) => await store.recordDraftPrPublication(request.params.id, request.body),
  );

  app.post<{ Params: { id: string }; Body: Omit<HumanDeliveryDecision, 'decidedAt'> }>(
    '/api/delivery/tasks/:id/human-decision',
    { onRequest: operatorOnly, bodyLimit: 16384 },
    async (request) => {
      const decided = await store.recordHumanDecision(request.params.id, request.body);
      const taskProjectId = decided.projectId ?? DEFAULT_PROJECT_ID;
      const project = projects && taskProjectId !== DEFAULT_PROJECT_ID ? await projects.find(taskProjectId) : null;
      return store.recordApprovalDecision(
        decided.id,
        makeOperatorDecisionRecord({
          project,
          gate: 'delivery_merge',
          targetKind: 'delivery_task',
          targetId: decided.id,
          targetTitle: decided.title,
          projectId: taskProjectId,
          approvalFingerprint: decided.approvalFingerprint,
          approved: request.body.decision === 'approve',
          reason: request.body.reason,
          nowIso: new Date().toISOString(),
        }),
      );
    },
  );

  app.post<{ Params: { id: string }; Body: { reason: string } }>(
    '/api/delivery/tasks/:id/cancel',
    { onRequest: operatorOnly, bodyLimit: 16384 },
    async (request) => {
      // With an orchestrator, cancelling also stops the ECS task that executes the run.
      if (!orchestrator) return store.cancel(request.params.id, request.body.reason);
      const cancelled = await orchestrator.cancelTask(request.params.id, request.body.reason);
      return { ...cancelled.task, stoppedEcsTask: cancelled.stoppedEcsTask, stopError: cancelled.stopError };
    },
  );

  app.post<{ Body: { workerId: string; provider: DeliveryProvider; leaseMs?: number } }>(
    '/api/delivery/workers/claim',
    { onRequest: workerOnly, bodyLimit: 4096 },
    async (request, reply) => {
      const lease = await store.claimNext(request.body.workerId, request.body.provider, {
        ...(request.body.leaseMs !== undefined ? { leaseMs: request.body.leaseMs } : {}),
      });
      return reply.type('application/json').send(lease === null ? 'null' : lease);
    },
  );

  app.post<{ Params: { id: string }; Body: { workerId: string; runId: string; leaseToken: string; leaseMs?: number } }>(
    '/api/delivery/tasks/:id/heartbeat',
    { onRequest: workerOnly, bodyLimit: 4096 },
    async (request) =>
      await store.heartbeat(
        request.params.id,
        request.body.workerId,
        request.body.runId,
        request.body.leaseToken,
        { ...(request.body.leaseMs !== undefined ? { leaseMs: request.body.leaseMs } : {}) },
      ),
  );

  app.post<{ Params: { id: string }; Body: { workerId: string; runId: string; leaseToken: string; reason: string } }>(
    '/api/delivery/tasks/:id/worker-failed',
    { onRequest: workerOnly, bodyLimit: 16384 },
    async (request) =>
      await store.failClaimedRun(
        request.params.id,
        request.body.workerId,
        request.body.runId,
        request.body.leaseToken,
        request.body.reason,
      ),
  );

  app.get<{ Params: { id: string }; Querystring: { runId?: string } }>(
    '/api/delivery/tasks/:id/bundle',
    { onRequest: workerOnly },
    async (request, reply) => {
      if (!orchestrator) {
        throw new DomainError('Delivery artifact relay is unavailable without an orchestrator', 503);
      }
      const runId = request.query.runId?.trim() ?? '';
      let task = await store.get(request.params.id);
      if (await store.hasActiveSelfHostedLease(task.id)) {
        const workerId = headerValue(request.headers['x-hivemind-worker-id']);
        const leaseToken = headerValue(request.headers['x-hivemind-lease-token']);
        task = await store.verifyActiveLease(task.id, workerId, runId, leaseToken);
      } else if (!runId || task.status !== 'running' || task.activeRunId !== runId) {
        throw new DomainError('Active run mismatch for bundle download', 409);
      }
      const bytes = await orchestrator.getTaskBundleBytes(task, AbortSignal.timeout(60_000));
      if (task.bundle?.bundleSha256) reply.header('x-hivemind-sha256', task.bundle.bundleSha256);
      return reply.type('application/octet-stream').send(Buffer.from(bytes));
    },
  );

  app.get<{ Params: { id: string }; Querystring: { runId?: string } }>(
    '/api/delivery/tasks/:id/checkpoint',
    { onRequest: workerOnly },
    async (request, reply) => {
      if (!orchestrator) {
        throw new DomainError('Delivery artifact relay is unavailable without an orchestrator', 503);
      }
      const runId = request.query.runId?.trim() ?? '';
      let task = await store.get(request.params.id);
      if (await store.hasActiveSelfHostedLease(task.id)) {
        const workerId = headerValue(request.headers['x-hivemind-worker-id']);
        const leaseToken = headerValue(request.headers['x-hivemind-lease-token']);
        task = await store.verifyActiveLease(task.id, workerId, runId, leaseToken);
      } else if (!runId || task.status !== 'running' || task.activeRunId !== runId) {
        throw new DomainError('Active run mismatch for checkpoint download', 409);
      }
      const bytes = await orchestrator.getTaskCheckpointBytes(task, AbortSignal.timeout(30_000));
      if (!bytes) throw new DomainError('No checkpoint available for this task', 404);
      return reply.type('application/json').send(Buffer.from(bytes));
    },
  );

  app.post<{
    Params: { id: string };
    Body: { workerId: string; runId: string; leaseToken: string; patch: string; patchSha256: string };
  }>(
    '/api/delivery/tasks/:id/patch',
    { onRequest: workerOnly, bodyLimit: 2_000_000 },
    async (request) => {
      if (!orchestrator) {
        throw new DomainError('Delivery artifact relay is unavailable without an orchestrator', 503);
      }
      const task = await store.verifyActiveLease(
        request.params.id,
        request.body.workerId,
        request.body.runId,
        request.body.leaseToken,
      );
      if (typeof request.body.patch !== 'string') {
        throw new DomainError('Invalid patch payload', 400);
      }
      assertArtifactHasNoSecrets(
        request.body.patch,
        [operatorToken, workerToken, ...(agentToken ? [agentToken] : [])],
      );
      return await orchestrator.uploadWorkerPatch(
        task.id,
        request.body.runId,
        request.body.patch,
        request.body.patchSha256,
        AbortSignal.timeout(60_000),
      );
    },
  );

  app.post<{
    Params: { id: string };
    Body: { workerId: string; runId: string; leaseToken: string; checkpoint: string };
  }>(
    '/api/delivery/tasks/:id/checkpoint',
    { onRequest: workerOnly, bodyLimit: 2_000_000 },
    async (request) => {
      if (!orchestrator) {
        throw new DomainError('Delivery artifact relay is unavailable without an orchestrator', 503);
      }
      const task = await store.verifyActiveLease(
        request.params.id,
        request.body.workerId,
        request.body.runId,
        request.body.leaseToken,
      );
      if (typeof request.body.checkpoint !== 'string') {
        throw new DomainError('Invalid checkpoint payload', 400);
      }
      assertArtifactHasNoSecrets(
        request.body.checkpoint,
        [operatorToken, workerToken, ...(agentToken ? [agentToken] : [])],
      );
      return await orchestrator.uploadWorkerCheckpoint(
        task.id,
        request.body.runId,
        request.body.checkpoint,
        AbortSignal.timeout(60_000),
      );
    },
  );

  app.get<{ Params: { id: string }; Querystring: { runId?: string } }>(
    '/api/delivery/tasks/:id/worker-spec',
    { onRequest: workerOnly },
    async (request) => {
      const runId = request.query.runId?.trim() ?? '';
      let task = await store.get(request.params.id);
      let workerId: string | undefined;
      if (await store.hasActiveSelfHostedLease(task.id)) {
        workerId = headerValue(request.headers['x-hivemind-worker-id']);
        const leaseToken = headerValue(request.headers['x-hivemind-lease-token']);
        task = await store.verifyActiveLease(task.id, workerId, runId, leaseToken);
      } else if (!runId || task.status !== 'running' || task.activeRunId !== runId) {
        throw new DomainError('Active run mismatch for worker spec', 409);
      }
      return {
        taskId: task.id,
        runId,
        iteration: task.currentIteration,
        maxIterations: task.maxIterations,
        provider: task.provider,
        title: task.title,
        instructions: task.instructions,
        baseCommit: task.acceptance.baseCommit,
        acceptancePaths: task.acceptance.files.map((file) => file.path),
        testCommand: task.acceptance.testCommand,
        executionPolicy: task.executionPolicy,
        priorVerificationSummary:
          task.latestAttestation && !task.latestAttestation.checksPassed
            ? task.latestAttestation.summary
            : null,
        ...(workerId && task.latestConversationId && task.latestConversationWorkerId === workerId
          ? { priorConversationId: task.latestConversationId }
          : { priorConversationId: null }),
        ...(task.bundle ? { bundle: task.bundle } : {}),
        ...(task.latestCheckpointRef ? { latestCheckpointRef: task.latestCheckpointRef } : {}),
      };
    },
  );

  app.post<{ Params: { id: string }; Body: Omit<DeliveryPreflightReport, 'checkedAt'> }>(
    '/api/delivery/tasks/:id/preflight',
    { onRequest: workerOnly, bodyLimit: 16384 },
    async (request) => await store.recordPreflight(request.params.id, request.body),
  );

  app.post<{ Params: { id: string }; Body: Omit<DeliveryModelUsage, 'recordedAt' | 'provider'> }>(
    '/api/delivery/tasks/:id/model-usage',
    { onRequest: workerOnly, bodyLimit: 4096 },
    async (request) => {
      const body = (request.body ?? {}) as Partial<DeliveryModelUsage>;
      const task = await store.recordModelUsage(request.params.id, {
        runId: String(body.runId ?? ''),
        iteration: body.iteration as number,
        provider: 'codex',
        outcome: body.outcome as DeliveryModelUsage['outcome'],
        inputTokens: body.inputTokens ?? null,
        cachedInputTokens: body.cachedInputTokens ?? null,
        cacheWriteInputTokens: body.cacheWriteInputTokens ?? null,
        outputTokens: body.outputTokens ?? null,
        reasoningOutputTokens: body.reasoningOutputTokens ?? null,
        source: body.source as DeliveryModelUsage['source'],
        durationMs: body.durationMs as number,
      });
      return { ok: true, recorded: task.modelUsage?.length ?? 0 };
    },
  );

  app.post<{ Params: { id: string }; Body: { workerId: string; runId: string } }>(
    '/api/delivery/tasks/:id/start',
    { onRequest: workerOnly, bodyLimit: 16384 },
    async (request) => await store.startIteration(request.params.id, request.body.workerId, request.body.runId),
  );

  app.post<{
    Params: { id: string };
    Body: {
      runId: string;
      patchS3Key: string;
      patchSha256: string;
      summary?: string;
      checkpointS3Key?: string;
      workerId?: string;
      leaseToken?: string;
      conversationId?: string;
    };
  }>(
    '/api/delivery/tasks/:id/worker-completed',
    { onRequest: workerOnly, bodyLimit: 32768 },
    async (request) => {
      const task = await store.get(request.params.id);
      if (await store.hasActiveSelfHostedLease(task.id)) {
        await store.completeClaimedWorker(task.id, {
          workerId: String(request.body.workerId ?? ''),
          runId: String(request.body.runId ?? ''),
          leaseToken: String(request.body.leaseToken ?? ''),
          ...(request.body.summary !== undefined ? { summary: request.body.summary } : {}),
          ...(request.body.checkpointS3Key !== undefined ? { checkpointRef: request.body.checkpointS3Key } : {}),
          ...(request.body.conversationId !== undefined ? { conversationId: request.body.conversationId } : {}),
        });
      } else {
        if (task.status !== 'running' || task.activeRunId !== request.body.runId) {
          throw new DomainError('Active run mismatch for worker completion', 409);
        }
        if (request.body.summary?.trim() || request.body.checkpointS3Key?.trim()) {
          await store.recordWorkerSummary(
            task.id,
            request.body.runId,
            request.body.summary?.trim() || 'Worker execution completed',
            request.body.checkpointS3Key,
          );
        }
      }
      if (!orchestrator) {
        return { ok: true, task: await store.get(task.id) };
      }
      const dispatched = await orchestrator.recordWorkerCompletion(
        task.id,
        request.body.runId,
        request.body.patchS3Key,
        request.body.patchSha256,
        AbortSignal.timeout(30_000),
      );
      console.log(
        JSON.stringify({
          event: 'hivemind.delivery.verifier_dispatched',
          taskId: task.id,
          runId: request.body.runId,
          iteration: task.currentIteration,
          ecsTaskArn: dispatched.ecsTaskArn,
        }),
      );
      return { ok: true, verifierTaskArn: dispatched.ecsTaskArn };
    },
  );

  app.post<{ Params: { id: string }; Body: { runId: string; checkpointRef: string; reason: string } }>(
    '/api/delivery/tasks/:id/spot-interrupted',
    { onRequest: workerOnly, bodyLimit: 16384 },
    async (request) => {
      if (orchestrator) {
        const result = await orchestrator.handleSpotInterruption(
          request.params.id,
          request.body.runId,
          request.body.checkpointRef,
          request.body.reason,
          AbortSignal.timeout(30_000),
        );
        console.log(
          JSON.stringify({
            event: 'hivemind.delivery.spot_handled',
            taskId: request.params.id,
            status: result.task.status,
            redispatchedTaskArn: result.redispatched?.ecsTaskArn ?? null,
          }),
        );
        return result.task;
      }
      return await store.recordSpotInterruption(
        request.params.id,
        request.body.runId,
        request.body.checkpointRef,
        request.body.reason,
      );
    },
  );

  // Retries the auto-merge of a published task whose merge GitHub refused; protected-path changes stay refused.
  app.post<{ Params: { id: string } }>(
    '/api/delivery/tasks/:id/merge',
    { onRequest: operatorOnly, bodyLimit: 1024 },
    async (request) => {
      if (!orchestrator) throw new DomainError('Auto-merge requires the AWS delivery orchestrator', 503);
      return await orchestrator.retryAutoMerge(request.params.id, AbortSignal.timeout(90_000));
    },
  );

  // Retries the Draft PR publication of a verified task whose publication failed (the verifier's patch, as checked).
  app.post<{ Params: { id: string } }>(
    '/api/delivery/tasks/:id/publish',
    { onRequest: operatorOnly, bodyLimit: 1024 },
    async (request) => {
      if (!orchestrator) throw new DomainError('Draft PR publication requires the AWS delivery orchestrator', 503);
      try {
        return (await orchestrator.publishVerified(request.params.id, AbortSignal.timeout(90_000))).task;
      } catch (error) {
        if (error instanceof DomainError) throw error;
        await orchestrator.recordPublicationFailure(request.params.id, error);
        throw new DomainError('Draft PR publication failed; the reason is recorded as a delivery.publication_failed event', 502);
      }
    },
  );

  app.post<{ Params: { id: string }; Body: VerificationAttestation }>(
    '/api/delivery/tasks/:id/verify',
    { onRequest: workerOnly, bodyLimit: 65536 },
    async (request) => {
      if (orchestrator) {
        const task = await store.get(request.params.id);
        if (!task.activeRunId || request.body.runId !== task.activeRunId) {
          throw new DomainError('Verification must match the active running iteration', 409);
        }
        const patchS3Key = `patches/${task.id}/${task.activeRunId}.patch`;
        const result = await orchestrator.handleVerification(
          task.id,
          request.body,
          patchS3Key,
          AbortSignal.timeout(90_000),
        );
        console.log(
          JSON.stringify({
            event: 'hivemind.delivery.verification_handled',
            taskId: request.params.id,
            status: result.task.status,
            prUrl: result.publication?.prUrl ?? null,
            retriedTaskArn: result.retried?.ecsTaskArn ?? null,
          }),
        );
        return result.task;
      }
      return await store.recordVerification(request.params.id, request.body);
    },
  );
}
