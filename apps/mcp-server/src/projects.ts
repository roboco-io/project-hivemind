import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  PROJECT_CAPABILITIES,
  PROJECT_CREDENTIAL_PURPOSES,
  PROJECT_STATUSES,
  PROJECT_TEMPLATES,
} from '../../../packages/contracts/src/projects.js';
import {
  PROJECT_DASHBOARD_CHART_TYPES,
  PROJECT_DASHBOARD_HEALTH,
  PROJECT_DASHBOARD_SPANS,
  PROJECT_DASHBOARD_STAGE_STATUSES,
  PROJECT_DASHBOARD_TONES,
} from '../../../packages/contracts/src/project-dashboard.js';

export interface ProjectsMcpOptions {
  apiUrl: string;
  operatorToken: string;
  fetchImpl?: typeof fetch;
  redact?: (value: string) => string;
  /** Project-agent mode: exposes only self-inspection (hivemind_project_me). */
  agent?: boolean;
}

const TOOL_ERROR = 'HIVEMIND 프로젝트 요청을 처리하지 못했습니다. 연결·권한·입력과 프로젝트 상태를 확인하세요.';
const projectIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{1,48}$/);
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const mutation = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

export function registerProjectOperatorTools(server: McpServer, options: ProjectsMcpOptions): void {
  const fetchImpl = options.fetchImpl ?? fetch;
  const redact =
    options.redact ??
    ((text: string) =>
      text
        .replaceAll(options.operatorToken, '[REDACTED]')
        .replace(/Bearer\s+[^\s"'<>]+/gi, 'Bearer [REDACTED]'));

  const scrub = (value: unknown): unknown => {
    if (typeof value === 'string') return redact(value);
    if (Array.isArray(value)) return value.map(scrub);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrub(v)]));
    }
    return value;
  };

  async function api(
    method: 'GET' | 'POST' | 'PATCH' | 'PUT',
    path: string,
    signal: AbortSignal,
    body?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const encoded = body === undefined ? undefined : JSON.stringify(body);
    if (encoded && Buffer.byteLength(encoded) > 131_072) throw new Error(TOOL_ERROR);
    const response = await fetchImpl(new URL(path, options.apiUrl), {
      method,
      redirect: 'error',
      headers: {
        authorization: `Bearer ${options.operatorToken}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(encoded === undefined ? {} : { body: encoded }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    if (!response.ok) throw new Error(TOOL_ERROR);
    const parsed = (await response.json()) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(TOOL_ERROR);
    return parsed as Record<string, unknown>;
  }

  async function run(work: () => Promise<Record<string, unknown>>): Promise<CallToolResult> {
    try {
      const output = scrub(await work()) as Record<string, unknown>;
      return { content: [{ type: 'text', text: JSON.stringify(output) }], structuredContent: output };
    } catch {
      return { isError: true, content: [{ type: 'text', text: TOOL_ERROR }] };
    }
  }

  const dashboardToneSchema = z.enum(PROJECT_DASHBOARD_TONES);
  const dashboardSpanSchema = z.enum(PROJECT_DASHBOARD_SPANS);
  const dashboardSectionCommon = {
    id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/),
    title: z.string().trim().min(1).max(100),
    description: z.string().trim().min(1).max(240).optional(),
    tab: z.string().trim().min(1).max(40).optional(),
    span: dashboardSpanSchema.optional(),
  };
  const dashboardMetricSchema = z.strictObject({
    id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/),
    label: z.string().trim().min(1).max(80),
    value: z.string().trim().min(1).max(80),
    delta: z.string().trim().min(1).max(48).optional(),
    badge: z.string().trim().min(1).max(40).optional(),
    detail: z.string().trim().min(1).max(200).optional(),
    tone: dashboardToneSchema.optional(),
    sparkline: z.array(z.number().finite()).min(2).max(30).optional(),
  });
  const dashboardSectionSchema = z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('key_value'),
      ...dashboardSectionCommon,
      items: z
        .array(
          z.strictObject({
            label: z.string().trim().min(1).max(80),
            value: z.string().trim().min(1).max(240),
            tone: dashboardToneSchema.optional(),
          }),
        )
        .max(24),
    }),
    z.strictObject({
      kind: z.literal('progress'),
      ...dashboardSectionCommon,
      items: z
        .array(
          z.strictObject({
            label: z.string().trim().min(1).max(100),
            current: z.number().min(0),
            total: z.number().positive(),
            unit: z.string().trim().min(1).max(24).optional(),
            detail: z.string().trim().min(1).max(200).optional(),
            tone: dashboardToneSchema.optional(),
          }),
        )
        .max(16),
    }),
    z.strictObject({
      kind: z.literal('table'),
      ...dashboardSectionCommon,
      columns: z.array(z.string().trim().min(1).max(64)).min(1).max(10),
      rows: z.array(z.array(z.string().max(200)).min(1).max(10)).max(60),
    }),
    z.strictObject({
      kind: z.literal('timeline'),
      ...dashboardSectionCommon,
      items: z
        .array(
          z.strictObject({
            at: z.string().trim().min(1).max(64),
            title: z.string().trim().min(1).max(140),
            detail: z.string().trim().min(1).max(240).optional(),
            tone: dashboardToneSchema.optional(),
          }),
        )
        .max(40),
    }),
    z.strictObject({
      kind: z.literal('alerts'),
      ...dashboardSectionCommon,
      items: z
        .array(
          z.strictObject({
            severity: z.enum(['info', 'warning', 'error']),
            title: z.string().trim().min(1).max(140),
            detail: z.string().trim().min(1).max(300).optional(),
          }),
        )
        .max(20),
    }),
    z.strictObject({
      kind: z.literal('chart'),
      ...dashboardSectionCommon,
      chartType: z.enum(PROJECT_DASHBOARD_CHART_TYPES),
      yUnit: z.string().trim().min(1).max(24).optional(),
      yMin: z.number().finite().optional(),
      yMax: z.number().finite().optional(),
      series: z
        .array(
          z.strictObject({
            name: z.string().trim().min(1).max(64),
            tone: dashboardToneSchema.optional(),
            points: z
              .array(z.strictObject({ x: z.string().trim().min(1).max(40), y: z.number().finite() }))
              .min(1)
              .max(60),
          }),
        )
        .min(1)
        .max(5),
    }),
    z.strictObject({
      kind: z.literal('pipeline'),
      ...dashboardSectionCommon,
      stages: z
        .array(
          z.strictObject({
            label: z.string().trim().min(1).max(80),
            status: z.enum(PROJECT_DASHBOARD_STAGE_STATUSES),
            metric: z.string().trim().min(1).max(48).optional(),
            detail: z.string().trim().min(1).max(160).optional(),
          }),
        )
        .min(1)
        .max(12),
    }),
    z.strictObject({
      kind: z.literal('board'),
      ...dashboardSectionCommon,
      columns: z
        .array(
          z.strictObject({
            title: z.string().trim().min(1).max(64),
            tone: dashboardToneSchema.optional(),
            cards: z
              .array(
                z.strictObject({
                  title: z.string().trim().min(1).max(120),
                  subtitle: z.string().trim().min(1).max(80).optional(),
                  detail: z.string().trim().min(1).max(240).optional(),
                  badges: z.array(z.string().trim().min(1).max(32)).max(6).optional(),
                  tone: dashboardToneSchema.optional(),
                }),
              )
              .max(20),
          }),
        )
        .min(1)
        .max(6),
    }),
    z.strictObject({
      kind: z.literal('markdown'),
      ...dashboardSectionCommon,
      content: z.string().trim().min(1).max(8_000),
    }),
    z.strictObject({
      kind: z.literal('log'),
      ...dashboardSectionCommon,
      lines: z
        .array(
          z.strictObject({
            at: z.string().trim().min(1).max(40).optional(),
            level: z.enum(['debug', 'info', 'warn', 'error']).optional(),
            text: z.string().trim().min(1).max(300),
          }),
        )
        .max(80),
    }),
  ]);
  const dashboardPayloadFields = {
    schemaVersion: z.literal(1).optional(),
    headline: z.string().trim().min(1).max(160),
    summary: z.string().max(600).optional(),
    health: z.enum(PROJECT_DASHBOARD_HEALTH).optional(),
    phase: z.string().trim().min(1).max(80).nullable().optional(),
    source: z.string().trim().min(1).max(80).nullable().optional(),
    ttlSeconds: z.number().int().min(60).max(604_800).optional(),
    metrics: z.array(dashboardMetricSchema).max(16).optional(),
    sections: z.array(dashboardSectionSchema).max(16).optional(),
    links: z
      .array(
        z.strictObject({
          label: z.string().trim().min(1).max(64),
          url: z.string().url().startsWith('https://').max(512),
        }),
      )
      .max(12)
      .optional(),
  };

  if (options.agent) {
    server.registerTool(
      'hivemind_project_me',
      {
        title: 'HIVEMIND 현재 프로젝트 정보 조회',
        description: '현재 에이전트 토큰이 소속된 호스트 프로젝트의 정책, 허용 저장소·리전·S3 접두사 및 잔여 예산을 조회합니다.',
        inputSchema: z.strictObject({}),
        annotations: readOnly,
      },
      async (_args, extra) => run(() => api('GET', '/api/projects/me', extra.signal)),
    );
    server.registerTool(
      'hivemind_project_get_dashboard',
      {
        title: 'HIVEMIND 현재 프로젝트 대시보드 조회',
        description: 'HIVEMIND HUD에 현재 표시 중인 소속 프로젝트 내부 현황 대시보드 보고서를 조회합니다.',
        inputSchema: z.strictObject({}),
        annotations: readOnly,
      },
      async (_args, extra) => run(() => api('GET', '/api/projects/me/dashboard', extra.signal)),
    );
    server.registerTool(
      'hivemind_project_report_dashboard',
      {
        title: 'HIVEMIND 프로젝트 내부 현황 대시보드 보고',
        description:
          '소속 프로젝트의 내부 진행 현황(헤드라인, 상태, KPI 지표, 진행률, 테이블, 타임라인, 경고, https 링크)을 선언적 JSON 인터페이스로 HIVEMIND HUD에 게시합니다.',
        inputSchema: z.strictObject(dashboardPayloadFields),
        annotations: mutation,
      },
      async (args, extra) => run(() => api('PUT', '/api/projects/me/dashboard', extra.signal, args)),
    );
    return;
  }

  server.registerTool(
    'hivemind_project_list',
    {
      title: 'HIVEMIND 호스트 프로젝트 목록',
      description: 'HIVEMIND 인프라 호스트 위에 등록된 모든 프로젝트의 상태, 기능 권한, 예산 상한과 저장소 목록을 조회합니다.',
      inputSchema: z.strictObject({}),
      annotations: readOnly,
    },
    async (_args, extra) => run(() => api('GET', '/api/projects', extra.signal)),
  );

  server.registerTool(
    'hivemind_project_get',
    {
      title: 'HIVEMIND 호스트 프로젝트 상세',
      description: '프로젝트 매니페스트, 발급된 토큰 메타데이터(비밀 미포함), 컴퓨팅 예산 원장 및 서브시스템 작업 건수를 조회합니다.',
      inputSchema: z.strictObject({ projectId: projectIdSchema }),
      annotations: readOnly,
    },
    async ({ projectId }, extra) => run(() => api('GET', `/api/projects/${encodeURIComponent(projectId)}`, extra.signal)),
  );

  server.registerTool(
    'hivemind_project_register',
    {
      title: 'HIVEMIND 호스트 프로젝트 등록',
      description: 'HIVEMIND 호스트에 새 프로젝트를 등록합니다. 템플릿(generic, model-factory, sw-delivery, research-collab)으로 기본 정책을 채울 수 있습니다.',
      inputSchema: z.strictObject({
        id: projectIdSchema,
        name: z.string().trim().min(1).max(120),
        description: z.string().max(1000).optional(),
        template: z.enum(PROJECT_TEMPLATES).optional(),
        capabilities: z.array(z.enum(PROJECT_CAPABILITIES)).optional(),
        budget: z
          .strictObject({
            computeBudgetCapMicros: z.number().int().min(0).max(10_000_000_000).optional(),
            maxSingleJobCostMicros: z.number().int().min(1).max(10_000_000_000).nullable().optional(),
            maxDeliveryTaskBudgetMicros: z.number().int().min(0).max(1_000_000_000).optional(),
          })
          .optional(),
        delivery: z
          .strictObject({
            repositories: z.array(z.string().min(3).max(200)).max(32).optional(),
            autoMergeRepositories: z.array(z.string().min(3).max(200)).max(32).optional(),
            defaultBranchPrefix: z.string().min(1).max(64).optional(),
            defaultProtectedPaths: z.array(z.string().min(1).max(256)).max(64).optional(),
            allowAgentAccess: z.boolean().optional(),
            allowedWebHosts: z.array(z.string().min(3).max(253)).max(32).optional(),
          })
          .optional(),
        compute: z
          .strictObject({
            allowedRegions: z.array(z.string().min(4).max(32)).min(1).max(12).optional(),
            s3ArtifactPrefixes: z.array(z.string().min(2).max(256)).min(1).max(16).optional(),
            autoPublishHfRepoPrefixes: z.array(z.string().min(2).max(120)).max(16).optional(),
            credentialPurposes: z.array(z.enum(PROJECT_CREDENTIAL_PURPOSES)).optional(),
            maxLifetimeMs: z.number().int().min(60_000).max(604_800_000).optional(),
          })
          .optional(),
        notificationChannel: z.string().max(256).nullable().optional(),
      }),
      annotations: mutation,
    },
    async (args, extra) => run(() => api('POST', '/api/projects', extra.signal, args)),
  );

  server.registerTool(
    'hivemind_project_set_status',
    {
      title: 'HIVEMIND 프로젝트 상태 전환',
      description: '프로젝트를 active, paused(실행·토큰 인증 일시 정지), 또는 archived 상태로 변경합니다.',
      inputSchema: z.strictObject({
        projectId: projectIdSchema,
        status: z.enum(PROJECT_STATUSES),
      }),
      annotations: mutation,
    },
    async ({ projectId, status }, extra) =>
      run(() => api('PATCH', `/api/projects/${encodeURIComponent(projectId)}`, extra.signal, { status })),
  );

  server.registerTool(
    'hivemind_project_get_dashboard',
    {
      title: 'HIVEMIND 프로젝트 내부 대시보드 조회',
      description: '지정한 프로젝트가 HIVEMIND HUD에 보고한 최신 내부 현황 대시보드를 조회합니다.',
      inputSchema: z.strictObject({ projectId: projectIdSchema }),
      annotations: readOnly,
    },
    async ({ projectId }, extra) =>
      run(() => api('GET', `/api/projects/${encodeURIComponent(projectId)}/dashboard`, extra.signal)),
  );

  server.registerTool(
    'hivemind_project_report_dashboard',
    {
      title: 'HIVEMIND 프로젝트 내부 대시보드 게시',
      description:
        '지정한 프로젝트의 내부 현황(KPI, 진행률, 테이블, 타임라인, 경고, https 링크)을 HIVEMIND HUD에 표시하도록 보고합니다.',
      inputSchema: z.strictObject({
        projectId: projectIdSchema,
        ...dashboardPayloadFields,
      }),
      annotations: mutation,
    },
    async ({ projectId, ...payload }, extra) =>
      run(() => api('PUT', `/api/projects/${encodeURIComponent(projectId)}/dashboard`, extra.signal, payload)),
  );

  server.registerTool(
    'hivemind_approval_list',
    {
      title: 'HIVEMIND 승인 정책 판단 근거 이력 조회',
      description: '프로젝트별 자동 승인·수동 승인·수동 승인 요청·거부 판단과 규칙별 검증 근거를 최신순으로 조회합니다.',
      inputSchema: z.strictObject({
        projectId: projectIdSchema.optional(),
        outcome: z.enum(['auto_approved', 'manual_approved', 'manual_approval_required', 'rejected']).optional(),
        gate: z.enum(['compute_launch', 'compute_release', 'delivery_execute', 'delivery_merge']).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      }),
      annotations: readOnly,
    },
    async ({ projectId, outcome, gate, limit }, extra) =>
      run(() => {
        const params = new URLSearchParams();
        if (projectId) params.set('projectId', projectId);
        if (outcome) params.set('outcome', outcome);
        if (gate) params.set('gate', gate);
        if (limit) params.set('limit', String(limit));
        const qs = params.toString();
        return api('GET', `/api/approvals${qs ? `?${qs}` : ''}`, extra.signal);
      }),
  );
}
