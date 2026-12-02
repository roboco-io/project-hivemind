import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildApp } from '../apps/control-plane/src/app.js';
import { createHivemindMcpServer, MAX_TOOL_INPUT_ELEMENTS } from '../apps/mcp-server/src/server.js';

const OP = 'op-project-dashboard-test-token-1234567890';
const WK = 'wk-project-dashboard-test-token-1234567890';
const opHeaders = { authorization: `Bearer ${OP}` };

function sampleDashboard() {
  return {
    schemaVersion: 1 as const,
    headline: 'SFT-v4 학습 완료 · 독립 검증 통과 (MMLU-Pro 74.2%)',
    summary: '데이터 필터링 개선 후 1.5B 후보 모델이 기준 점수를 돌파했습니다.',
    health: 'healthy' as const,
    phase: '자율 루프 #14 · 공개 대기',
    source: 'smf-autonomy-loop',
    ttlSeconds: 3600,
    metrics: [
      {
        id: 'best-score',
        label: '최고 벤치마크',
        value: '74.2%',
        delta: '+2.1%p',
        badge: 'NEW BEST',
        detail: 'MMLU-Pro 기준',
        tone: 'success' as const,
        sparkline: [68.4, 69.8, 70.5, 72.1, 74.2],
      },
      { id: 'active-run', label: '현재 후보', value: 'smf-1.5b-r14', tone: 'running' as const },
    ],
    sections: [
      {
        kind: 'pipeline' as const,
        id: 'loop-stages',
        title: '자율 루프 단계',
        tab: '개요',
        span: 'full' as const,
        stages: [
          { label: '데이터 정제', status: 'done' as const, metric: '42K' },
          { label: 'GPU 학습', status: 'done' as const, metric: '2.4K steps' },
          { label: '독립 검증', status: 'active' as const, detail: '6/6 검토 중' },
          { label: 'HF 릴리즈', status: 'pending' as const },
        ],
      },
      {
        kind: 'chart' as const,
        id: 'score-trend',
        title: '회차별 점수 추이',
        tab: '개요',
        span: 'half' as const,
        chartType: 'line' as const,
        yUnit: '%',
        yMin: 65,
        yMax: 80,
        series: [
          {
            name: 'MMLU-Pro',
            tone: 'success' as const,
            points: [
              { x: 'r12', y: 70.5 },
              { x: 'r13', y: 72.1 },
              { x: 'r14', y: 74.2 },
            ],
          },
        ],
      },
      {
        kind: 'progress' as const,
        id: 'pipeline',
        title: '파이프라인 진행률',
        tab: '개요',
        span: 'half' as const,
        items: [
          { label: 'GPU 학습 스텝', current: 2400, total: 2400, unit: 'steps', tone: 'success' as const },
          { label: '공개 체크리스트', current: 3, total: 4, unit: '항목', detail: '모델 카드 확인 중', tone: 'running' as const },
        ],
      },
      {
        kind: 'board' as const,
        id: 'hypotheses',
        title: '가설 · 실험 보드',
        tab: '실험',
        span: 'full' as const,
        columns: [
          {
            title: '채택됨',
            tone: 'success' as const,
            cards: [{ title: '중복 필터링 0.85', subtitle: 'r14', badges: ['+2.1%p'], tone: 'success' as const }],
          },
          {
            title: '다음 후보',
            tone: 'running' as const,
            cards: [{ title: 'DPO 2차 정렬', subtitle: 'r15', badges: ['예상 $6.5'] }],
          },
        ],
      },
      {
        kind: 'table' as const,
        id: 'experiments',
        title: '최근 실험 비교',
        tab: '실험',
        columns: ['실험 ID', '점수', '상태'],
        rows: [
          ['exp-014', '74.2%', '최고'],
          ['exp-013', '72.1%', '보관'],
        ],
      },
      {
        kind: 'markdown' as const,
        id: 'notes',
        title: '에이전트 분석 노트',
        tab: '실험',
        content: '### 핵심 발견\n- 저품질 합성 응답 14% 제거 시 추론 정확도 상승\n> 다음 사이클은 수학 비중 상향\n```\nloss=1.18\n```',
      },
      {
        kind: 'key_value' as const,
        id: 'config',
        title: '현재 설정',
        tab: '실험',
        items: [{ label: '기반 모델', value: 'Qwen2.5-1.5B' }],
      },
      {
        kind: 'timeline' as const,
        id: 'milestones',
        title: '최근 마일스톤',
        tab: '로그',
        items: [{ at: '2026-11-30T03:00:00Z', title: '독립 검증 통과', detail: '6/6 항목 통과', tone: 'success' as const }],
      },
      {
        kind: 'log' as const,
        id: 'console',
        title: '최근 실행 로그',
        tab: '로그',
        span: 'full' as const,
        lines: [
          { at: '12:41:02', level: 'info' as const, text: 'eval suite passed (6/6)' },
          { at: '12:41:09', level: 'warn' as const, text: 'spot price spike detected in us-east-1' },
        ],
      },
      {
        kind: 'alerts' as const,
        id: 'alerts',
        title: '주의 사항',
        tab: '로그',
        items: [{ severity: 'info' as const, title: 'HF 공개 승인 대기 중' }],
      },
    ],
    links: [{ label: 'Hugging Face', url: 'https://huggingface.co/roboco-io' }],
  };
}

test('project-agent reports flexible 10-widget dashboard via PUT /api/projects/me/dashboard, enforces isolation & schema bounds, and surfaces in HUD snapshot', async (t) => {
  const app = buildApp({ operatorToken: OP, workerToken: WK });
  t.after(() => app.close());

  // Schema discovery works for operator
  const schemaRes = await app.inject({ method: 'GET', url: '/api/projects/dashboard-schema', headers: opHeaders });
  assert.equal(schemaRes.statusCode, 200);
  const schemaDoc = schemaRes.json();
  assert.equal(schemaDoc.schemaVersion, 1);
  assert.equal(schemaDoc.sectionKinds.length, 10);

  // Create two projects
  await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: opHeaders,
    payload: { id: 'smf', name: 'Silicon Model Factory', template: 'model-factory' },
  });
  await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: opHeaders,
    payload: { id: 'other-proj', name: 'Other Project', template: 'generic' },
  });

  const smfToken = (
    await app.inject({ method: 'POST', url: '/api/projects/smf/tokens', headers: opHeaders, payload: { label: 'loop' } })
  ).json().token as string;
  const smfHeaders = { authorization: `Bearer ${smfToken}` };

  // Read-only project token is blocked from writing dashboard
  const roToken = (
    await app.inject({
      method: 'POST',
      url: '/api/projects/smf/tokens',
      headers: opHeaders,
      payload: { label: 'readonly', scopes: ['compute:read'] },
    })
  ).json().token as string;
  const roRes = await app.inject({
    method: 'PUT',
    url: '/api/projects/me/dashboard',
    headers: { authorization: `Bearer ${roToken}` },
    payload: sampleDashboard(),
  });
  assert.equal(roRes.statusCode, 403);

  // Project agent reports its full 10-widget dashboard
  const putRes = await app.inject({
    method: 'PUT',
    url: '/api/projects/me/dashboard',
    headers: smfHeaders,
    payload: sampleDashboard(),
  });
  assert.equal(putRes.statusCode, 200);
  const putBody = putRes.json();
  assert.equal(putBody.projectId, 'smf');
  assert.equal(putBody.dashboard.headline, sampleDashboard().headline);
  assert.match(putBody.dashboard.reportedBy, /^agent:ptok-/);
  assert.equal(putBody.dashboard.sections.length, 10);
  assert.deepEqual(putBody.dashboard.metrics[0].sparkline, [68.4, 69.8, 70.5, 72.1, 74.2]);

  // Project agent reads its own dashboard
  const meGet = await app.inject({ method: 'GET', url: '/api/projects/me/dashboard', headers: smfHeaders });
  assert.equal(meGet.statusCode, 200);
  assert.equal(meGet.json().dashboard.headline, sampleDashboard().headline);

  // Cross-project isolation: smf token cannot write or read other-proj's dashboard
  const crossPut = await app.inject({
    method: 'PUT',
    url: '/api/projects/other-proj/dashboard',
    headers: smfHeaders,
    payload: sampleDashboard(),
  });
  assert.equal(crossPut.statusCode, 403);
  const crossGet = await app.inject({
    method: 'GET',
    url: '/api/projects/other-proj/dashboard',
    headers: smfHeaders,
  });
  assert.equal(crossGet.statusCode, 404);

  // Monitor snapshot exposes the reported dashboard for HUD rendering
  const snap = (await app.inject({ method: 'GET', url: '/api/monitor/snapshot', headers: opHeaders })).json();
  const smfInSnap = snap.projects.projects.find((p: { id: string }) => p.id === 'smf');
  assert.ok(smfInSnap?.dashboard);
  assert.equal(smfInSnap.dashboard.metrics.length, 2);
  assert.equal(smfInSnap.dashboard.sections.length, 10);
  assert.equal(smfInSnap.dashboard.links[0].url, 'https://huggingface.co/roboco-io');

  // Validation rejects unsafe link schemes (javascript:, http:), bad chart bounds, and mismatched table rows
  const badLink = await app.inject({
    method: 'PUT',
    url: '/api/projects/me/dashboard',
    headers: smfHeaders,
    payload: {
      headline: 'Bad link test',
      links: [{ label: 'XSS', url: 'javascript:alert(1)' }],
    },
  });
  assert.equal(badLink.statusCode, 400);

  const httpLink = await app.inject({
    method: 'PUT',
    url: '/api/projects/me/dashboard',
    headers: smfHeaders,
    payload: {
      headline: 'HTTP link test',
      links: [{ label: 'Plain HTTP', url: 'http://example.com' }],
    },
  });
  assert.equal(httpLink.statusCode, 400);

  const badTable = await app.inject({
    method: 'PUT',
    url: '/api/projects/me/dashboard',
    headers: smfHeaders,
    payload: {
      headline: 'Bad table',
      sections: [{ kind: 'table', id: 't1', title: 'T', columns: ['A', 'B'], rows: [['only-one']] }],
    },
  });
  assert.equal(badTable.statusCode, 400);

  const badChart = await app.inject({
    method: 'PUT',
    url: '/api/projects/me/dashboard',
    headers: smfHeaders,
    payload: {
      headline: 'Bad chart',
      sections: [
        {
          kind: 'chart',
          id: 'c1',
          title: 'C',
          chartType: 'line',
          yMin: 100,
          yMax: 50,
          series: [{ name: 's', points: [{ x: '1', y: 60 }] }],
        },
      ],
    },
  });
  assert.equal(badChart.statusCode, 400);

  // Oversized payload (>64KB) is rejected with 413
  const hugeRows = Array.from({ length: 60 }, (_, i) => [
    `row-${i}`,
    'x'.repeat(190),
    'y'.repeat(190),
    'z'.repeat(190),
    'w'.repeat(190),
    'v'.repeat(190),
    'u'.repeat(190),
  ]);
  const tooBig = await app.inject({
    method: 'PUT',
    url: '/api/projects/me/dashboard',
    headers: smfHeaders,
    payload: {
      headline: 'Too large',
      sections: [{ kind: 'table', id: 'big', title: 'Big', columns: ['1', '2', '3', '4', '5', '6', '7'], rows: hugeRows }],
    },
  });
  assert.equal(tooBig.statusCode, 413);

  // Operator can clear dashboard
  const delRes = await app.inject({ method: 'DELETE', url: '/api/projects/smf/dashboard', headers: opHeaders });
  assert.equal(delRes.statusCode, 200);
  const afterDel = (await app.inject({ method: 'GET', url: '/api/projects/smf/dashboard', headers: opHeaders })).json();
  assert.equal(afterDel.dashboard, null);
});

test('MCP project-agent reports and reads flexible project dashboard via hivemind_project_report_dashboard', async (t) => {
  const app = buildApp({ operatorToken: OP, workerToken: WK });
  t.after(() => app.close());

  await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: opHeaders,
    payload: { id: 'smf-mcp', name: 'SMF MCP', template: 'model-factory' },
  });
  const token = (
    await app.inject({ method: 'POST', url: '/api/projects/smf-mcp/tokens', headers: opHeaders, payload: { label: 'mcp' } })
  ).json().token as string;

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k] = v;
    });
    const res = await app.inject({
      method: (init?.method ?? 'GET') as 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
      url: `${url.pathname}${url.search}`,
      headers,
      ...(init?.body ? { payload: String(init.body) } : {}),
    });
    return new Response(res.body, { status: res.statusCode, headers: { 'content-type': 'application/json' } });
  };

  const server = createHivemindMcpServer({
    apiUrl: 'http://127.0.0.1:4310',
    operatorToken: token,
    profile: 'project-agent',
    fetchImpl,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-project-dashboard-mcp', version: '0.1.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close();
    await server.close();
  });

  const reported = (await client.callTool({
    name: 'hivemind_project_report_dashboard',
    arguments: {
      headline: 'MCP 보고: 3차 평가 진행 중',
      health: 'healthy',
      phase: '평가 #3',
      metrics: [{ id: 'loss', label: 'Eval Loss', value: '1.24', delta: '-0.08', tone: 'success', sparkline: [1.5, 1.32, 1.24] }],
      sections: [
        {
          kind: 'chart',
          id: 'loss-curve',
          title: 'Loss 추이',
          chartType: 'area',
          series: [{ name: 'eval_loss', tone: 'running', points: [{ x: 's1', y: 1.5 }, { x: 's2', y: 1.32 }, { x: 's3', y: 1.24 }] }],
        },
        {
          kind: 'markdown',
          id: 'note',
          title: '요약 메모',
          content: '- 수렴 안정적',
        },
      ],
    },
  })) as { isError?: boolean; structuredContent?: { projectId: string; dashboard: { headline: string; sections: unknown[] } } };
  assert.equal(reported.isError, undefined);
  assert.equal(reported.structuredContent?.projectId, 'smf-mcp');
  assert.equal(reported.structuredContent?.dashboard.headline, 'MCP 보고: 3차 평가 진행 중');
  assert.equal(reported.structuredContent?.dashboard.sections.length, 2);

  const fetched = (await client.callTool({
    name: 'hivemind_project_get_dashboard',
    arguments: {},
  })) as { isError?: boolean; structuredContent?: { dashboard: { headline: string; metrics: unknown[] } } };
  assert.equal(fetched.isError, undefined);
  assert.equal(fetched.structuredContent?.dashboard.headline, 'MCP 보고: 3차 평가 진행 중');
  assert.equal(fetched.structuredContent?.dashboard.metrics.length, 1);
});

test('MCP accepts a schema-sized dashboard report with more than 512 input elements and still caps oversized input', async (t) => {
  const app = buildApp({ operatorToken: OP, workerToken: WK });
  t.after(() => app.close());

  await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: opHeaders,
    payload: { id: 'smf-wide', name: 'SMF Wide', template: 'model-factory' },
  });
  const token = (
    await app.inject({ method: 'POST', url: '/api/projects/smf-wide/tokens', headers: opHeaders, payload: { label: 'mcp' } })
  ).json().token as string;

  let requests = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    requests += 1;
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k] = v;
    });
    const res = await app.inject({
      method: (init?.method ?? 'GET') as 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
      url: `${url.pathname}${url.search}`,
      headers,
      ...(init?.body ? { payload: String(init.body) } : {}),
    });
    return new Response(res.body, { status: res.statusCode, headers: { 'content-type': 'application/json' } });
  };

  const server = createHivemindMcpServer({ apiUrl: 'http://127.0.0.1:4310', operatorToken: token, profile: 'project-agent', fetchImpl });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-project-dashboard-wide', version: '0.1.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close();
    await server.close();
  });

  // 표 한 개가 스키마 최대 크기(60행 × 10열)이면 인자 원소가 600개를 넘는다.
  const columns = Array.from({ length: 10 }, (_, c) => `열 ${c}`);
  const rows = Array.from({ length: 60 }, (_, r) => columns.map((_, c) => `${r}-${c}`));
  const timeline = Array.from({ length: 40 }, (_, i) => ({ at: `2026-11-30 0${i % 10}:00 UTC`, title: `실행 ${i}`, detail: '커밋 abcdef0', tone: 'success' }));
  const reported = (await client.callTool({
    name: 'hivemind_project_report_dashboard',
    arguments: {
      schemaVersion: 1,
      headline: '레인 3개 현황',
      sections: [
        { kind: 'table', id: 'wide', title: '큰 표', columns, rows },
        { kind: 'timeline', id: 'runs', title: '최근 실행', items: timeline },
      ],
    },
  })) as { isError?: boolean; structuredContent?: { projectId: string; dashboard: { sections: Array<{ rows?: unknown[]; items?: unknown[] }> } } };
  assert.equal(reported.isError, undefined);
  assert.equal(reported.structuredContent?.projectId, 'smf-wide');
  assert.equal(reported.structuredContent?.dashboard.sections[0]?.rows?.length, 60);
  assert.equal(reported.structuredContent?.dashboard.sections[1]?.items?.length, 40);

  // 상한을 넘는 인자는 네트워크 호출 없이 거절한다.
  const before = requests;
  const oversized = (await client.callTool({
    name: 'hivemind_project_report_dashboard',
    arguments: { headline: '너무 큰 보고', links: Array.from({ length: MAX_TOOL_INPUT_ELEMENTS + 1 }, () => 'x') },
  })) as { isError?: boolean };
  assert.equal(oversized.isError, true);
  assert.equal(requests, before);
});
