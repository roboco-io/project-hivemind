export const PROJECT_DASHBOARD_SCHEMA_VERSION = 1 as const;

export const PROJECT_DASHBOARD_HEALTH = ['healthy', 'degraded', 'attention', 'critical', 'idle'] as const;
export type ProjectDashboardHealth = (typeof PROJECT_DASHBOARD_HEALTH)[number];

export const PROJECT_DASHBOARD_TONES = ['neutral', 'success', 'running', 'attention', 'danger'] as const;
export type ProjectDashboardTone = (typeof PROJECT_DASHBOARD_TONES)[number];

export const PROJECT_DASHBOARD_SECTION_KINDS = [
  'key_value',
  'progress',
  'table',
  'timeline',
  'alerts',
  'chart',
  'pipeline',
  'board',
  'markdown',
  'log',
] as const;
export type ProjectDashboardSectionKind = (typeof PROJECT_DASHBOARD_SECTION_KINDS)[number];

export const PROJECT_DASHBOARD_SPANS = ['half', 'full'] as const;
export type ProjectDashboardSpan = (typeof PROJECT_DASHBOARD_SPANS)[number];

export const PROJECT_DASHBOARD_CHART_TYPES = ['line', 'bar', 'area'] as const;
export type ProjectDashboardChartType = (typeof PROJECT_DASHBOARD_CHART_TYPES)[number];

export const PROJECT_DASHBOARD_STAGE_STATUSES = ['done', 'active', 'pending', 'failed', 'skipped'] as const;
export type ProjectDashboardStageStatus = (typeof PROJECT_DASHBOARD_STAGE_STATUSES)[number];

export interface ProjectDashboardMetric {
  id: string;
  label: string;
  value: string;
  delta?: string;
  badge?: string;
  detail?: string;
  tone?: ProjectDashboardTone;
  /** Optional 2..30 numeric values rendered as a mini inline SVG sparkline. */
  sparkline?: number[];
}

export interface ProjectDashboardLink {
  label: string;
  /** Strictly https:// URL (no javascript:, data:, or http://). */
  url: string;
}

export interface ProjectDashboardSectionBase {
  id: string;
  title: string;
  description?: string;
  /** Optional sub-tab name so a project can group sections into custom HUD tabs (e.g. "학습", "벤치마크", "로그"). */
  tab?: string;
  /** Layout width hint in the HUD grid: 'half' (default 2-column) or 'full' (full-width). */
  span?: ProjectDashboardSpan;
}

export interface ProjectDashboardKeyValueSection extends ProjectDashboardSectionBase {
  kind: 'key_value';
  items: Array<{
    label: string;
    value: string;
    tone?: ProjectDashboardTone;
  }>;
}

export interface ProjectDashboardProgressSection extends ProjectDashboardSectionBase {
  kind: 'progress';
  items: Array<{
    label: string;
    current: number;
    total: number;
    unit?: string;
    detail?: string;
    tone?: ProjectDashboardTone;
  }>;
}

export interface ProjectDashboardTableSection extends ProjectDashboardSectionBase {
  kind: 'table';
  columns: string[];
  rows: string[][];
}

export interface ProjectDashboardTimelineSection extends ProjectDashboardSectionBase {
  kind: 'timeline';
  items: Array<{
    at: string;
    title: string;
    detail?: string;
    tone?: ProjectDashboardTone;
  }>;
}

export interface ProjectDashboardAlertsSection extends ProjectDashboardSectionBase {
  kind: 'alerts';
  items: Array<{
    severity: 'info' | 'warning' | 'error';
    title: string;
    detail?: string;
  }>;
}

export interface ProjectDashboardChartSeries {
  name: string;
  tone?: ProjectDashboardTone;
  points: Array<{ x: string; y: number }>;
}

export interface ProjectDashboardChartSection extends ProjectDashboardSectionBase {
  kind: 'chart';
  chartType: ProjectDashboardChartType;
  yUnit?: string;
  yMin?: number;
  yMax?: number;
  series: ProjectDashboardChartSeries[];
}

export interface ProjectDashboardPipelineSection extends ProjectDashboardSectionBase {
  kind: 'pipeline';
  stages: Array<{
    label: string;
    status: ProjectDashboardStageStatus;
    metric?: string;
    detail?: string;
  }>;
}

export interface ProjectDashboardBoardCard {
  title: string;
  subtitle?: string;
  detail?: string;
  badges?: string[];
  tone?: ProjectDashboardTone;
}

export interface ProjectDashboardBoardSection extends ProjectDashboardSectionBase {
  kind: 'board';
  columns: Array<{
    title: string;
    tone?: ProjectDashboardTone;
    cards: ProjectDashboardBoardCard[];
  }>;
}

export interface ProjectDashboardMarkdownSection extends ProjectDashboardSectionBase {
  kind: 'markdown';
  /** Safe plain markdown subset (# headings, - bullets, > quotes, ``` code blocks, paragraphs) rendered via textContent only. */
  content: string;
}

export interface ProjectDashboardLogSection extends ProjectDashboardSectionBase {
  kind: 'log';
  lines: Array<{
    at?: string;
    level?: 'debug' | 'info' | 'warn' | 'error';
    text: string;
  }>;
}

export type ProjectDashboardSection =
  | ProjectDashboardKeyValueSection
  | ProjectDashboardProgressSection
  | ProjectDashboardTableSection
  | ProjectDashboardTimelineSection
  | ProjectDashboardAlertsSection
  | ProjectDashboardChartSection
  | ProjectDashboardPipelineSection
  | ProjectDashboardBoardSection
  | ProjectDashboardMarkdownSection
  | ProjectDashboardLogSection;

export interface ProjectDashboardInput {
  schemaVersion?: 1;
  /** Short headline describing the project's current internal state. */
  headline: string;
  /** Optional 1-2 sentence summary of internal progress or status. */
  summary?: string;
  /** Overall internal health indicator. Defaults to 'healthy'. */
  health?: ProjectDashboardHealth;
  /** Optional current stage/phase label (e.g. "SFT 학습 · 4단계", "자율 개선 루프 #14"). */
  phase?: string | null;
  /** Optional producer label (e.g. "smf-autonomy-loop", "eval-pipeline"). */
  source?: string | null;
  /** Optional staleness threshold in seconds (60..604800, default 3600). */
  ttlSeconds?: number;
  /** Up to 16 top-level KPI metrics (with optional delta, badge, and inline SVG sparkline). */
  metrics?: ProjectDashboardMetric[];
  /** Up to 16 flexible widgets (chart, pipeline, board, markdown, log, table, progress, key_value, timeline, alerts) with optional tab & span. */
  sections?: ProjectDashboardSection[];
  /** Up to 12 safe https:// links (e.g. Hugging Face, GitHub PR, W&B, experiment report). */
  links?: ProjectDashboardLink[];
}

export interface ProjectDashboardReport {
  schemaVersion: 1;
  headline: string;
  summary: string;
  health: ProjectDashboardHealth;
  phase: string | null;
  source: string | null;
  ttlSeconds: number;
  metrics: ProjectDashboardMetric[];
  sections: ProjectDashboardSection[];
  links: ProjectDashboardLink[];
  reportedAt: string;
  reportedBy: string;
}
