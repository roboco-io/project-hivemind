import type { FastifyInstance } from 'fastify';
import type { ApprovalDecisionRecord } from '../../../packages/contracts/src/approval-policy.js';
import type {
  CreateProjectInput,
  IssueProjectTokenInput,
  ProjectDashboardInput,
  UpdateProjectInput,
} from '../../../packages/contracts/src/projects.js';
import { approvalPolicyVersion } from '../../../packages/core/src/approval-policy.js';
import { PROJECT_DASHBOARD_SCHEMA_DOC } from '../../../packages/core/src/project-dashboard.js';
import type { ComputeStore } from '../../../packages/core/src/compute.js';
import type { DeliveryStore } from '../../../packages/core/src/delivery.js';
import type { AgentCollabService } from '../../../packages/core/src/agent-collab.js';
import type { AutonomyTriggerStore } from '../../../packages/core/src/autonomy-trigger.js';
import {
  DEFAULT_PROJECT_ID,
  PROJECT_TEMPLATE_PRESETS,
  type ProjectStore,
} from '../../../packages/core/src/projects.js';
import { DomainError } from '../../../packages/core/src/store.js';
import { getPrincipal, requireOperator, requireOperatorOrAgent, type HostAuthContext } from './auth.js';

export interface ProjectsApiOptions {
  auth: HostAuthContext;
  store: ProjectStore;
  computeStore: ComputeStore;
  deliveryStore: DeliveryStore;
  collabService: AgentCollabService;
  autonomyStore: AutonomyTriggerStore;
}

export function registerProjectRoutes(app: FastifyInstance, options: ProjectsApiOptions): void {
  const { auth, store, computeStore, deliveryStore, collabService, autonomyStore } = options;
  const operatorOnly = requireOperator(auth);
  const operatorOrAgent = requireOperatorOrAgent(auth);

  app.get('/api/projects/templates', { onRequest: operatorOnly }, async () => ({
    templates: PROJECT_TEMPLATE_PRESETS,
  }));

  /** Returns the declarative v1 Project Dashboard schema & example payload for HIVEMIND HUD integration. */
  app.get('/api/projects/dashboard-schema', { onRequest: operatorOrAgent }, async () => PROJECT_DASHBOARD_SCHEMA_DOC);

  const canWriteProjectDashboard = (scopes: ReadonlySet<string>): boolean =>
    scopes.has('dashboard:write') ||
    scopes.has('compute:write') ||
    scopes.has('delivery:write') ||
    scopes.has('collab:write');

  app.get('/api/projects', { onRequest: operatorOnly }, async () => ({
    storageBackend: store.storageBackend,
    projects: await store.list(),
    events: await store.events(undefined, 100),
  }));

  /** Allows a project-scoped agent token to inspect ONLY its own project manifest & remaining budget. */
  app.get('/api/projects/me', { onRequest: operatorOrAgent }, async (request) => {
    const principal = getPrincipal(request);
    if (!principal) throw new DomainError('Unauthorized', 401);
    if (principal.role === 'project_agent') {
      const project = await store.get(principal.projectId);
      const ledger = await computeStore.ledger({
        projectId: project.id,
        projectBudgetCaps: { [project.id]: project.budget.computeBudgetCapMicros },
      });
      return { project, ledger };
    }
    if (principal.role === 'legacy_agent') {
      return {
        project: principal.projectId ? await store.find(principal.projectId) : null,
        ledger: await computeStore.ledger(principal.projectId ? { projectId: principal.projectId } : undefined),
      };
    }
    return {
      role: 'operator',
      projects: await store.list(),
    };
  });

  /** Project-agent convenience endpoint to read its own reported HUD dashboard. */
  app.get('/api/projects/me/dashboard', { onRequest: operatorOrAgent }, async (request) => {
    const principal = getPrincipal(request);
    if (!principal) throw new DomainError('Unauthorized', 401);
    if (principal.role === 'project_agent') {
      const project = await store.get(principal.projectId);
      return { projectId: project.id, dashboard: project.dashboard };
    }
    if (principal.role === 'legacy_agent') {
      const project = principal.projectId ? await store.find(principal.projectId) : null;
      return { projectId: principal.projectId, dashboard: project?.dashboard ?? null };
    }
    const all = await store.list();
    return {
      projects: all.map((p) => ({ projectId: p.id, name: p.name, status: p.status, dashboard: p.dashboard })),
    };
  });

  /** Project-agent convenience endpoint to push its internal status dashboard to HIVEMIND HUD. */
  app.put<{ Body: ProjectDashboardInput }>(
    '/api/projects/me/dashboard',
    { onRequest: operatorOrAgent, bodyLimit: 131072 },
    async (request) => {
      const principal = getPrincipal(request);
      if (!principal) throw new DomainError('Unauthorized', 401);
      if (principal.role === 'project_agent') {
        if (!canWriteProjectDashboard(principal.scopes)) {
          throw new DomainError("Project token lacks 'dashboard:write' scope", 403);
        }
        const dashboard = await store.reportDashboard(principal.projectId, request.body, `agent:${principal.tokenId}`);
        return { projectId: principal.projectId, dashboard };
      }
      if (principal.role === 'legacy_agent') {
        if (!principal.projectId) {
          throw new DomainError('Legacy agent token is not bound to a project; use PUT /api/projects/:id/dashboard', 400);
        }
        const dashboard = await store.reportDashboard(principal.projectId, request.body, 'agent:legacy');
        return { projectId: principal.projectId, dashboard };
      }
      throw new DomainError('Operator requests must specify a project via PUT /api/projects/:id/dashboard', 400);
    },
  );

  app.post<{ Body: CreateProjectInput }>(
    '/api/projects',
    { onRequest: operatorOnly, bodyLimit: 65536 },
    async (request, reply) => {
      const created = await store.create(request.body);
      return reply.code(201).send(created);
    },
  );

  app.get<{ Params: { id: string } }>('/api/projects/:id', { onRequest: operatorOnly }, async (request) => {
    const project = await store.get(request.params.id);
    const [events, ledger, deliveryTasks, computeJobs, collabSessions, triggers] = await Promise.all([
      store.events(project.id, 100),
      computeStore.ledger({
        projectId: project.id,
        projectBudgetCaps: { [project.id]: project.budget.computeBudgetCapMicros },
      }),
      deliveryStore.list(project.id),
      computeStore.list(project.id),
      collabService.listSessions(),
      autonomyStore.list(),
    ]);
    return {
      project,
      events,
      ledger,
      counts: {
        deliveryTasks: deliveryTasks.length,
        computeJobs: computeJobs.length,
        collabSessions: collabSessions.filter((s) => (s.projectId ?? DEFAULT_PROJECT_ID) === project.id).length,
        autonomyTriggers: triggers.filter((t) => (t.projectId ?? DEFAULT_PROJECT_ID) === project.id).length,
      },
    };
  });

  app.patch<{ Params: { id: string }; Body: UpdateProjectInput }>(
    '/api/projects/:id',
    { onRequest: operatorOnly, bodyLimit: 65536 },
    async (request) => store.update(request.params.id, request.body),
  );

  app.post<{ Params: { id: string }; Body: IssueProjectTokenInput }>(
    '/api/projects/:id/tokens',
    { onRequest: operatorOnly, bodyLimit: 8192 },
    async (request, reply) => {
      const issued = await store.issueToken(request.params.id, request.body);
      reply.header('cache-control', 'no-store');
      return reply.code(201).send(issued);
    },
  );

  app.delete<{ Params: { id: string; tokenId: string }; Body?: { reason?: string } }>(
    '/api/projects/:id/tokens/:tokenId',
    { onRequest: operatorOnly, bodyLimit: 4096 },
    async (request) =>
      store.revokeToken(request.params.id, request.params.tokenId, request.body?.reason ?? 'Revoked by operator'),
  );

  app.get<{ Params: { id: string } }>('/api/projects/:id/ledger', { onRequest: operatorOnly }, async (request) => {
    const project = await store.get(request.params.id);
    return computeStore.ledger({
      projectId: project.id,
      projectBudgetCaps: { [project.id]: project.budget.computeBudgetCapMicros },
    });
  });

  app.get<{ Params: { id: string } }>('/api/projects/:id/dashboard', { onRequest: operatorOrAgent }, async (request) => {
    const principal = getPrincipal(request);
    if (!principal) throw new DomainError('Unauthorized', 401);
    if (principal.role === 'project_agent' && request.params.id !== principal.projectId) {
      // Same 404 as a missing project to prevent cross-project ID enumeration.
      throw new DomainError(`Project '${request.params.id}' not found`, 404);
    }
    const project = await store.get(request.params.id);
    return { projectId: project.id, dashboard: project.dashboard };
  });

  app.put<{ Params: { id: string }; Body: ProjectDashboardInput }>(
    '/api/projects/:id/dashboard',
    { onRequest: operatorOrAgent, bodyLimit: 131072 },
    async (request) => {
      const principal = getPrincipal(request);
      if (!principal) throw new DomainError('Unauthorized', 401);
      if (principal.role === 'project_agent') {
        if (request.params.id !== principal.projectId) {
          throw new DomainError(`Project token for '${principal.projectId}' cannot update dashboard of '${request.params.id}'`, 403);
        }
        if (!canWriteProjectDashboard(principal.scopes)) {
          throw new DomainError("Project token lacks 'dashboard:write' scope", 403);
        }
        const dashboard = await store.reportDashboard(principal.projectId, request.body, `agent:${principal.tokenId}`);
        return { projectId: principal.projectId, dashboard };
      }
      if (principal.role === 'legacy_agent') {
        if (principal.projectId && principal.projectId !== request.params.id) {
          throw new DomainError(`Agent token for '${principal.projectId}' cannot update dashboard of '${request.params.id}'`, 403);
        }
        const dashboard = await store.reportDashboard(request.params.id, request.body, 'agent:legacy');
        return { projectId: request.params.id, dashboard };
      }
      const dashboard = await store.reportDashboard(request.params.id, request.body, 'operator');
      return { projectId: request.params.id, dashboard };
    },
  );

  app.delete<{ Params: { id: string } }>('/api/projects/:id/dashboard', { onRequest: operatorOnly }, async (request) => {
    await store.clearDashboard(request.params.id, 'operator');
    return { projectId: request.params.id, cleared: true };
  });

  /** Returns the project's approval policy and chronological decision evidence across compute & delivery. */
  app.get<{ Params: { id: string }; Querystring: { outcome?: string; gate?: string; limit?: string } }>(
    '/api/projects/:id/approvals',
    { onRequest: operatorOnly },
    async (request) => {
      const project = await store.get(request.params.id);
      const [jobs, tasks] = await Promise.all([computeStore.list(project.id), deliveryStore.list(project.id)]);
      const decisions = collectApprovalDecisions(jobs, tasks, {
        projectId: project.id,
        outcome: request.query.outcome,
        gate: request.query.gate,
        limit: Number(request.query.limit ?? 100),
      });
      return {
        projectId: project.id,
        approvalPolicy: project.approvalPolicy,
        policyVersion: approvalPolicyVersion(project.approvalPolicy),
        decisions,
      };
    },
  );

  /** Host-wide chronological audit trail of all approval policy evaluations and operator decisions. */
  app.get<{ Querystring: { projectId?: string; outcome?: string; gate?: string; limit?: string } }>(
    '/api/approvals',
    { onRequest: operatorOnly },
    async (request) => {
      const projectId = request.query.projectId?.trim() || undefined;
      const [jobs, tasks] = await Promise.all([computeStore.list(projectId), deliveryStore.list(projectId)]);
      const decisions = collectApprovalDecisions(jobs, tasks, {
        projectId,
        outcome: request.query.outcome,
        gate: request.query.gate,
        limit: Number(request.query.limit ?? 150),
      });
      return { decisions };
    },
  );
}

export function collectApprovalDecisions(
  jobs: ReadonlyArray<{ approvalDecisions?: ApprovalDecisionRecord[] }>,
  tasks: ReadonlyArray<{ approvalDecisions?: ApprovalDecisionRecord[] }>,
  filter: { projectId?: string; outcome?: string; gate?: string; limit?: number } = {},
): ApprovalDecisionRecord[] {
  const all: ApprovalDecisionRecord[] = [];
  for (const job of jobs) {
    if (Array.isArray(job.approvalDecisions)) all.push(...job.approvalDecisions);
  }
  for (const task of tasks) {
    if (Array.isArray(task.approvalDecisions)) all.push(...task.approvalDecisions);
  }
  const filtered = all.filter((d) => {
    if (filter.projectId && d.projectId !== filter.projectId) return false;
    if (filter.outcome && d.outcome !== filter.outcome) return false;
    if (filter.gate && d.gate !== filter.gate) return false;
    return true;
  });
  filtered.sort((a, b) => (b.decidedAt || '').localeCompare(a.decidedAt || ''));
  const max = Number.isFinite(filter.limit) && (filter.limit as number) > 0 ? Math.min(filter.limit as number, 500) : 150;
  return filtered.slice(0, max);
}
