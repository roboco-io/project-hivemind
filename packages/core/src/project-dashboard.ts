import {
  PROJECT_DASHBOARD_CHART_TYPES,
  PROJECT_DASHBOARD_HEALTH,
  PROJECT_DASHBOARD_SCHEMA_VERSION,
  PROJECT_DASHBOARD_SECTION_KINDS,
  PROJECT_DASHBOARD_SPANS,
  PROJECT_DASHBOARD_STAGE_STATUSES,
  PROJECT_DASHBOARD_TONES,
  type ProjectDashboardAlertsSection,
  type ProjectDashboardBoardCard,
  type ProjectDashboardBoardSection,
  type ProjectDashboardChartSection,
  type ProjectDashboardChartSeries,
  type ProjectDashboardChartType,
  type ProjectDashboardHealth,
  type ProjectDashboardInput,
  type ProjectDashboardKeyValueSection,
  type ProjectDashboardLink,
  type ProjectDashboardLogSection,
  type ProjectDashboardMarkdownSection,
  type ProjectDashboardMetric,
  type ProjectDashboardPipelineSection,
  type ProjectDashboardProgressSection,
  type ProjectDashboardReport,
  type ProjectDashboardSection,
  type ProjectDashboardSectionBase,
  type ProjectDashboardSpan,
  type ProjectDashboardStageStatus,
  type ProjectDashboardTableSection,
  type ProjectDashboardTimelineSection,
  type ProjectDashboardTone,
} from '../../contracts/src/project-dashboard.js';
import { DomainError } from './store.js';

export const PROJECT_DASHBOARD_LIMITS = {
  maxPayloadBytes: 65_536,
  maxMetrics: 16,
  maxSparklinePoints: 30,
  maxSections: 16,
  maxKeyValueItems: 24,
  maxProgressItems: 16,
  maxTableColumns: 10,
  maxTableRows: 60,
  maxTimelineItems: 40,
  maxAlertItems: 20,
  maxChartSeries: 5,
  maxChartPointsPerSeries: 60,
  maxPipelineStages: 12,
  maxBoardColumns: 6,
  maxBoardCardsPerColumn: 20,
  maxMarkdownChars: 8_000,
  maxLogLines: 80,
  maxLinks: 12,
  minTtlSeconds: 60,
  maxTtlSeconds: 604_800,
  defaultTtlSeconds: 3_600,
} as const;

const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const ALERT_SEVERITIES = ['info', 'warning', 'error'] as const;
const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;

function stripControlChars(raw: string, keepNewlines = false): string {
  return keepNewlines
    ? raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    : raw.replace(/[\u0000-\u001F\u007F]/g, ' ');
}

function requiredText(value: unknown, field: string, maxLen: number, keepNewlines = false): string {
  if (typeof value !== 'string') throw new DomainError(`Invalid ${field}: string required`, 400);
  const clean = stripControlChars(value, keepNewlines).trim();
  if (!clean) throw new DomainError(`Invalid ${field}: must be non-empty`, 400);
  if (clean.length > maxLen) throw new DomainError(`Invalid ${field}: exceeds ${maxLen} characters`, 400);
  return clean;
}

function optionalText(value: unknown, field: string, maxLen: number, keepNewlines = false): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  return requiredText(value, field, maxLen, keepNewlines);
}

function validateId(value: unknown, field: string): string {
  const clean = requiredText(value, field, 64);
  if (!ID_PATTERN.test(clean)) {
    throw new DomainError(`Invalid ${field}: must match ${ID_PATTERN.source}`, 400);
  }
  return clean;
}

function validateTone(value: unknown, field: string): ProjectDashboardTone | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !(PROJECT_DASHBOARD_TONES as readonly string[]).includes(value)) {
    throw new DomainError(`Invalid ${field}: must be one of ${PROJECT_DASHBOARD_TONES.join(', ')}`, 400);
  }
  return value as ProjectDashboardTone;
}

function validateSpan(value: unknown, field: string): ProjectDashboardSpan | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !(PROJECT_DASHBOARD_SPANS as readonly string[]).includes(value)) {
    throw new DomainError(`Invalid ${field}: must be one of ${PROJECT_DASHBOARD_SPANS.join(', ')}`, 400);
  }
  return value as ProjectDashboardSpan;
}

function validateHealth(value: unknown): ProjectDashboardHealth {
  if (value === undefined || value === null || value === '') return 'healthy';
  if (typeof value !== 'string' || !(PROJECT_DASHBOARD_HEALTH as readonly string[]).includes(value)) {
    throw new DomainError(`Invalid health: must be one of ${PROJECT_DASHBOARD_HEALTH.join(', ')}`, 400);
  }
  return value as ProjectDashboardHealth;
}

function validateHttpsUrl(value: unknown, field: string): string {
  const raw = requiredText(value, field, 512);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new DomainError(`Invalid ${field}: must be a valid https:// URL`, 400);
  }
  if (parsed.protocol !== 'https:') {
    throw new DomainError(`Invalid ${field}: only https:// links are allowed`, 400);
  }
  if (parsed.username || parsed.password) {
    throw new DomainError(`Invalid ${field}: embedded credentials are not allowed`, 400);
  }
  if (!parsed.hostname) {
    throw new DomainError(`Invalid ${field}: missing hostname`, 400);
  }
  return parsed.toString();
}

function validateMetrics(raw: unknown): ProjectDashboardMetric[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new DomainError('Invalid metrics: array required', 400);
  if (raw.length > PROJECT_DASHBOARD_LIMITS.maxMetrics) {
    throw new DomainError(`Too many metrics (max ${PROJECT_DASHBOARD_LIMITS.maxMetrics})`, 400);
  }
  const seen = new Set<string>();
  return raw.map((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new DomainError(`Invalid metrics[${idx}]`, 400);
    }
    const m = item as Record<string, unknown>;
    const id = validateId(m.id, `metrics[${idx}].id`);
    if (seen.has(id)) throw new DomainError(`Duplicate metric id: ${id}`, 400);
    seen.add(id);
    const label = requiredText(m.label, `metrics[${idx}].label`, 80);
    const value = requiredText(m.value, `metrics[${idx}].value`, 80);
    const delta = optionalText(m.delta, `metrics[${idx}].delta`, 48);
    const badge = optionalText(m.badge, `metrics[${idx}].badge`, 40);
    const detail = optionalText(m.detail, `metrics[${idx}].detail`, 200);
    const tone = validateTone(m.tone, `metrics[${idx}].tone`);
    let sparkline: number[] | undefined;
    if (m.sparkline !== undefined && m.sparkline !== null) {
      if (
        !Array.isArray(m.sparkline) ||
        m.sparkline.length < 2 ||
        m.sparkline.length > PROJECT_DASHBOARD_LIMITS.maxSparklinePoints
      ) {
        throw new DomainError(
          `Invalid metrics[${idx}].sparkline: 2..${PROJECT_DASHBOARD_LIMITS.maxSparklinePoints} finite numbers required`,
          400,
        );
      }
      sparkline = m.sparkline.map((v, k) => {
        if (typeof v !== 'number' || !Number.isFinite(v)) {
          throw new DomainError(`Invalid metrics[${idx}].sparkline[${k}]: finite number required`, 400);
        }
        return v;
      });
    }
    return {
      id,
      label,
      value,
      ...(delta !== undefined ? { delta } : {}),
      ...(badge !== undefined ? { badge } : {}),
      ...(detail !== undefined ? { detail } : {}),
      ...(tone !== undefined ? { tone } : {}),
      ...(sparkline !== undefined ? { sparkline } : {}),
    };
  });
}

function validateLinks(raw: unknown): ProjectDashboardLink[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new DomainError('Invalid links: array required', 400);
  if (raw.length > PROJECT_DASHBOARD_LIMITS.maxLinks) {
    throw new DomainError(`Too many links (max ${PROJECT_DASHBOARD_LIMITS.maxLinks})`, 400);
  }
  return raw.map((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new DomainError(`Invalid links[${idx}]`, 400);
    }
    const l = item as Record<string, unknown>;
    return {
      label: requiredText(l.label, `links[${idx}].label`, 64),
      url: validateHttpsUrl(l.url, `links[${idx}].url`),
    };
  });
}

function validateSection(raw: unknown, idx: number, seenIds: Set<string>): ProjectDashboardSection {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainError(`Invalid sections[${idx}]`, 400);
  }
  const s = raw as Record<string, unknown>;
  const kind = s.kind;
  if (typeof kind !== 'string' || !(PROJECT_DASHBOARD_SECTION_KINDS as readonly string[]).includes(kind)) {
    throw new DomainError(`Invalid sections[${idx}].kind: must be one of ${PROJECT_DASHBOARD_SECTION_KINDS.join(', ')}`, 400);
  }
  const id = validateId(s.id, `sections[${idx}].id`);
  if (seenIds.has(id)) throw new DomainError(`Duplicate section id: ${id}`, 400);
  seenIds.add(id);
  const title = requiredText(s.title, `sections[${idx}].title`, 100);
  const description = optionalText(s.description, `sections[${idx}].description`, 240);
  const tab = optionalText(s.tab, `sections[${idx}].tab`, 40);
  const span = validateSpan(s.span, `sections[${idx}].span`);
  const base: ProjectDashboardSectionBase = {
    id,
    title,
    ...(description !== undefined ? { description } : {}),
    ...(tab !== undefined ? { tab } : {}),
    ...(span !== undefined ? { span } : {}),
  };

  if (kind === 'key_value') {
    if (!Array.isArray(s.items) || s.items.length > PROJECT_DASHBOARD_LIMITS.maxKeyValueItems) {
      throw new DomainError(`Invalid sections[${idx}].items (0..${PROJECT_DASHBOARD_LIMITS.maxKeyValueItems})`, 400);
    }
    const items = s.items.map((entry, j) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new DomainError(`Invalid sections[${idx}].items[${j}]`, 400);
      }
      const e = entry as Record<string, unknown>;
      const tone = validateTone(e.tone, `sections[${idx}].items[${j}].tone`);
      return {
        label: requiredText(e.label, `sections[${idx}].items[${j}].label`, 80),
        value: requiredText(e.value, `sections[${idx}].items[${j}].value`, 240),
        ...(tone !== undefined ? { tone } : {}),
      };
    });
    const out: ProjectDashboardKeyValueSection = { ...base, kind: 'key_value', items };
    return out;
  }

  if (kind === 'progress') {
    if (!Array.isArray(s.items) || s.items.length > PROJECT_DASHBOARD_LIMITS.maxProgressItems) {
      throw new DomainError(`Invalid sections[${idx}].items (0..${PROJECT_DASHBOARD_LIMITS.maxProgressItems})`, 400);
    }
    const items = s.items.map((entry, j) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new DomainError(`Invalid sections[${idx}].items[${j}]`, 400);
      }
      const e = entry as Record<string, unknown>;
      if (typeof e.current !== 'number' || !Number.isFinite(e.current) || e.current < 0) {
        throw new DomainError(`Invalid sections[${idx}].items[${j}].current`, 400);
      }
      if (typeof e.total !== 'number' || !Number.isFinite(e.total) || e.total <= 0) {
        throw new DomainError(`Invalid sections[${idx}].items[${j}].total (must be > 0)`, 400);
      }
      const unit = optionalText(e.unit, `sections[${idx}].items[${j}].unit`, 24);
      const detail = optionalText(e.detail, `sections[${idx}].items[${j}].detail`, 200);
      const tone = validateTone(e.tone, `sections[${idx}].items[${j}].tone`);
      return {
        label: requiredText(e.label, `sections[${idx}].items[${j}].label`, 100),
        current: e.current,
        total: e.total,
        ...(unit !== undefined ? { unit } : {}),
        ...(detail !== undefined ? { detail } : {}),
        ...(tone !== undefined ? { tone } : {}),
      };
    });
    const out: ProjectDashboardProgressSection = { ...base, kind: 'progress', items };
    return out;
  }

  if (kind === 'table') {
    if (!Array.isArray(s.columns) || s.columns.length < 1 || s.columns.length > PROJECT_DASHBOARD_LIMITS.maxTableColumns) {
      throw new DomainError(`Invalid sections[${idx}].columns (1..${PROJECT_DASHBOARD_LIMITS.maxTableColumns})`, 400);
    }
    const columns = s.columns.map((c, j) => requiredText(c, `sections[${idx}].columns[${j}]`, 64));
    if (!Array.isArray(s.rows) || s.rows.length > PROJECT_DASHBOARD_LIMITS.maxTableRows) {
      throw new DomainError(`Invalid sections[${idx}].rows (0..${PROJECT_DASHBOARD_LIMITS.maxTableRows})`, 400);
    }
    const rows = s.rows.map((row, r) => {
      if (!Array.isArray(row) || row.length !== columns.length) {
        throw new DomainError(`Invalid sections[${idx}].rows[${r}]: must have ${columns.length} cells`, 400);
      }
      return row.map((cell, c) => {
        if (typeof cell !== 'string') throw new DomainError(`Invalid sections[${idx}].rows[${r}][${c}]: string required`, 400);
        const clean = stripControlChars(cell).trim();
        if (clean.length > 200) throw new DomainError(`Invalid sections[${idx}].rows[${r}][${c}]: exceeds 200 chars`, 400);
        return clean;
      });
    });
    const out: ProjectDashboardTableSection = { ...base, kind: 'table', columns, rows };
    return out;
  }

  if (kind === 'timeline') {
    if (!Array.isArray(s.items) || s.items.length > PROJECT_DASHBOARD_LIMITS.maxTimelineItems) {
      throw new DomainError(`Invalid sections[${idx}].items (0..${PROJECT_DASHBOARD_LIMITS.maxTimelineItems})`, 400);
    }
    const items = s.items.map((entry, j) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new DomainError(`Invalid sections[${idx}].items[${j}]`, 400);
      }
      const e = entry as Record<string, unknown>;
      const detail = optionalText(e.detail, `sections[${idx}].items[${j}].detail`, 240);
      const tone = validateTone(e.tone, `sections[${idx}].items[${j}].tone`);
      return {
        at: requiredText(e.at, `sections[${idx}].items[${j}].at`, 64),
        title: requiredText(e.title, `sections[${idx}].items[${j}].title`, 140),
        ...(detail !== undefined ? { detail } : {}),
        ...(tone !== undefined ? { tone } : {}),
      };
    });
    const out: ProjectDashboardTimelineSection = { ...base, kind: 'timeline', items };
    return out;
  }

  if (kind === 'alerts') {
    if (!Array.isArray(s.items) || s.items.length > PROJECT_DASHBOARD_LIMITS.maxAlertItems) {
      throw new DomainError(`Invalid sections[${idx}].items (0..${PROJECT_DASHBOARD_LIMITS.maxAlertItems})`, 400);
    }
    const items = s.items.map((entry, j) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new DomainError(`Invalid sections[${idx}].items[${j}]`, 400);
      }
      const e = entry as Record<string, unknown>;
      if (typeof e.severity !== 'string' || !(ALERT_SEVERITIES as readonly string[]).includes(e.severity)) {
        throw new DomainError(`Invalid sections[${idx}].items[${j}].severity (info | warning | error)`, 400);
      }
      const detail = optionalText(e.detail, `sections[${idx}].items[${j}].detail`, 300);
      return {
        severity: e.severity as 'info' | 'warning' | 'error',
        title: requiredText(e.title, `sections[${idx}].items[${j}].title`, 140),
        ...(detail !== undefined ? { detail } : {}),
      };
    });
    const out: ProjectDashboardAlertsSection = { ...base, kind: 'alerts', items };
    return out;
  }

  if (kind === 'chart') {
    const chartType = s.chartType;
    if (typeof chartType !== 'string' || !(PROJECT_DASHBOARD_CHART_TYPES as readonly string[]).includes(chartType)) {
      throw new DomainError(
        `Invalid sections[${idx}].chartType: must be one of ${PROJECT_DASHBOARD_CHART_TYPES.join(', ')}`,
        400,
      );
    }
    const yUnit = optionalText(s.yUnit, `sections[${idx}].yUnit`, 24);
    let yMin: number | undefined;
    if (s.yMin !== undefined && s.yMin !== null) {
      if (typeof s.yMin !== 'number' || !Number.isFinite(s.yMin)) throw new DomainError(`Invalid sections[${idx}].yMin`, 400);
      yMin = s.yMin;
    }
    let yMax: number | undefined;
    if (s.yMax !== undefined && s.yMax !== null) {
      if (typeof s.yMax !== 'number' || !Number.isFinite(s.yMax)) throw new DomainError(`Invalid sections[${idx}].yMax`, 400);
      yMax = s.yMax;
    }
    if (yMin !== undefined && yMax !== undefined && yMax <= yMin) {
      throw new DomainError(`Invalid sections[${idx}]: yMax must be greater than yMin`, 400);
    }
    if (!Array.isArray(s.series) || s.series.length < 1 || s.series.length > PROJECT_DASHBOARD_LIMITS.maxChartSeries) {
      throw new DomainError(`Invalid sections[${idx}].series (1..${PROJECT_DASHBOARD_LIMITS.maxChartSeries})`, 400);
    }
    const series: ProjectDashboardChartSeries[] = s.series.map((ser, si) => {
      if (!ser || typeof ser !== 'object' || Array.isArray(ser)) {
        throw new DomainError(`Invalid sections[${idx}].series[${si}]`, 400);
      }
      const sr = ser as Record<string, unknown>;
      const name = requiredText(sr.name, `sections[${idx}].series[${si}].name`, 64);
      const tone = validateTone(sr.tone, `sections[${idx}].series[${si}].tone`);
      if (
        !Array.isArray(sr.points) ||
        sr.points.length < 1 ||
        sr.points.length > PROJECT_DASHBOARD_LIMITS.maxChartPointsPerSeries
      ) {
        throw new DomainError(
          `Invalid sections[${idx}].series[${si}].points (1..${PROJECT_DASHBOARD_LIMITS.maxChartPointsPerSeries})`,
          400,
        );
      }
      const points = sr.points.map((pt, pi) => {
        if (!pt || typeof pt !== 'object' || Array.isArray(pt)) {
          throw new DomainError(`Invalid sections[${idx}].series[${si}].points[${pi}]`, 400);
        }
        const p = pt as Record<string, unknown>;
        const x = requiredText(p.x, `sections[${idx}].series[${si}].points[${pi}].x`, 40);
        if (typeof p.y !== 'number' || !Number.isFinite(p.y)) {
          throw new DomainError(`Invalid sections[${idx}].series[${si}].points[${pi}].y: finite number required`, 400);
        }
        return { x, y: p.y };
      });
      return { name, ...(tone !== undefined ? { tone } : {}), points };
    });
    const out: ProjectDashboardChartSection = {
      ...base,
      kind: 'chart',
      chartType: chartType as ProjectDashboardChartType,
      ...(yUnit !== undefined ? { yUnit } : {}),
      ...(yMin !== undefined ? { yMin } : {}),
      ...(yMax !== undefined ? { yMax } : {}),
      series,
    };
    return out;
  }

  if (kind === 'pipeline') {
    if (!Array.isArray(s.stages) || s.stages.length < 1 || s.stages.length > PROJECT_DASHBOARD_LIMITS.maxPipelineStages) {
      throw new DomainError(`Invalid sections[${idx}].stages (1..${PROJECT_DASHBOARD_LIMITS.maxPipelineStages})`, 400);
    }
    const stages = s.stages.map((st, si) => {
      if (!st || typeof st !== 'object' || Array.isArray(st)) {
        throw new DomainError(`Invalid sections[${idx}].stages[${si}]`, 400);
      }
      const item = st as Record<string, unknown>;
      if (
        typeof item.status !== 'string' ||
        !(PROJECT_DASHBOARD_STAGE_STATUSES as readonly string[]).includes(item.status)
      ) {
        throw new DomainError(
          `Invalid sections[${idx}].stages[${si}].status: must be one of ${PROJECT_DASHBOARD_STAGE_STATUSES.join(', ')}`,
          400,
        );
      }
      const metric = optionalText(item.metric, `sections[${idx}].stages[${si}].metric`, 48);
      const detail = optionalText(item.detail, `sections[${idx}].stages[${si}].detail`, 160);
      return {
        label: requiredText(item.label, `sections[${idx}].stages[${si}].label`, 80),
        status: item.status as ProjectDashboardStageStatus,
        ...(metric !== undefined ? { metric } : {}),
        ...(detail !== undefined ? { detail } : {}),
      };
    });
    const out: ProjectDashboardPipelineSection = { ...base, kind: 'pipeline', stages };
    return out;
  }

  if (kind === 'board') {
    if (!Array.isArray(s.columns) || s.columns.length < 1 || s.columns.length > PROJECT_DASHBOARD_LIMITS.maxBoardColumns) {
      throw new DomainError(`Invalid sections[${idx}].columns (1..${PROJECT_DASHBOARD_LIMITS.maxBoardColumns})`, 400);
    }
    const columns = s.columns.map((col, ci) => {
      if (!col || typeof col !== 'object' || Array.isArray(col)) {
        throw new DomainError(`Invalid sections[${idx}].columns[${ci}]`, 400);
      }
      const c = col as Record<string, unknown>;
      const colTitle = requiredText(c.title, `sections[${idx}].columns[${ci}].title`, 64);
      const colTone = validateTone(c.tone, `sections[${idx}].columns[${ci}].tone`);
      if (!Array.isArray(c.cards) || c.cards.length > PROJECT_DASHBOARD_LIMITS.maxBoardCardsPerColumn) {
        throw new DomainError(
          `Invalid sections[${idx}].columns[${ci}].cards (0..${PROJECT_DASHBOARD_LIMITS.maxBoardCardsPerColumn})`,
          400,
        );
      }
      const cards: ProjectDashboardBoardCard[] = c.cards.map((card, k) => {
        if (!card || typeof card !== 'object' || Array.isArray(card)) {
          throw new DomainError(`Invalid sections[${idx}].columns[${ci}].cards[${k}]`, 400);
        }
        const cd = card as Record<string, unknown>;
        const subtitle = optionalText(cd.subtitle, `sections[${idx}].columns[${ci}].cards[${k}].subtitle`, 80);
        const detail = optionalText(cd.detail, `sections[${idx}].columns[${ci}].cards[${k}].detail`, 240);
        const tone = validateTone(cd.tone, `sections[${idx}].columns[${ci}].cards[${k}].tone`);
        let badges: string[] | undefined;
        if (cd.badges !== undefined && cd.badges !== null) {
          if (!Array.isArray(cd.badges) || cd.badges.length > 6) {
            throw new DomainError(`Invalid sections[${idx}].columns[${ci}].cards[${k}].badges (0..6)`, 400);
          }
          badges = cd.badges.map((b, bi) =>
            requiredText(b, `sections[${idx}].columns[${ci}].cards[${k}].badges[${bi}]`, 32),
          );
        }
        return {
          title: requiredText(cd.title, `sections[${idx}].columns[${ci}].cards[${k}].title`, 120),
          ...(subtitle !== undefined ? { subtitle } : {}),
          ...(detail !== undefined ? { detail } : {}),
          ...(badges !== undefined ? { badges } : {}),
          ...(tone !== undefined ? { tone } : {}),
        };
      });
      return {
        title: colTitle,
        ...(colTone !== undefined ? { tone: colTone } : {}),
        cards,
      };
    });
    const out: ProjectDashboardBoardSection = { ...base, kind: 'board', columns };
    return out;
  }

  if (kind === 'markdown') {
    const content = requiredText(s.content, `sections[${idx}].content`, PROJECT_DASHBOARD_LIMITS.maxMarkdownChars, true);
    const out: ProjectDashboardMarkdownSection = { ...base, kind: 'markdown', content };
    return out;
  }

  // log
  if (!Array.isArray(s.lines) || s.lines.length > PROJECT_DASHBOARD_LIMITS.maxLogLines) {
    throw new DomainError(`Invalid sections[${idx}].lines (0..${PROJECT_DASHBOARD_LIMITS.maxLogLines})`, 400);
  }
  const lines = s.lines.map((entry, li) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new DomainError(`Invalid sections[${idx}].lines[${li}]`, 400);
    }
    const e = entry as Record<string, unknown>;
    const at = optionalText(e.at, `sections[${idx}].lines[${li}].at`, 40);
    let level: 'debug' | 'info' | 'warn' | 'error' | undefined;
    if (e.level !== undefined && e.level !== null && e.level !== '') {
      if (typeof e.level !== 'string' || !(LOG_LEVELS as readonly string[]).includes(e.level)) {
        throw new DomainError(`Invalid sections[${idx}].lines[${li}].level (${LOG_LEVELS.join('|')})`, 400);
      }
      level = e.level as 'debug' | 'info' | 'warn' | 'error';
    }
    return {
      ...(at !== undefined ? { at } : {}),
      ...(level !== undefined ? { level } : {}),
      text: requiredText(e.text, `sections[${idx}].lines[${li}].text`, 300),
    };
  });
  const out: ProjectDashboardLogSection = { ...base, kind: 'log', lines };
  return out;
}

export function validateProjectDashboardReport(
  input: ProjectDashboardInput,
  meta: { reportedAt: string; reportedBy: string },
): ProjectDashboardReport {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new DomainError('Invalid project dashboard payload', 400);
  }
  if (input.schemaVersion !== undefined && input.schemaVersion !== PROJECT_DASHBOARD_SCHEMA_VERSION) {
    throw new DomainError(`Unsupported dashboard schemaVersion: ${String(input.schemaVersion)} (expected 1)`, 400);
  }
  const headline = requiredText(input.headline, 'headline', 160);
  const summary = optionalText(input.summary, 'summary', 600) ?? '';
  const health = validateHealth(input.health);
  const phase = optionalText(input.phase, 'phase', 80) ?? null;
  const source = optionalText(input.source, 'source', 80) ?? null;

  let ttlSeconds: number = PROJECT_DASHBOARD_LIMITS.defaultTtlSeconds;
  if (input.ttlSeconds !== undefined) {
    if (
      !Number.isSafeInteger(input.ttlSeconds) ||
      input.ttlSeconds < PROJECT_DASHBOARD_LIMITS.minTtlSeconds ||
      input.ttlSeconds > PROJECT_DASHBOARD_LIMITS.maxTtlSeconds
    ) {
      throw new DomainError(
        `Invalid ttlSeconds: integer between ${PROJECT_DASHBOARD_LIMITS.minTtlSeconds} and ${PROJECT_DASHBOARD_LIMITS.maxTtlSeconds}`,
        400,
      );
    }
    ttlSeconds = input.ttlSeconds;
  }

  const metrics = validateMetrics(input.metrics);
  const links = validateLinks(input.links);

  const sectionsRaw = input.sections ?? [];
  if (!Array.isArray(sectionsRaw)) throw new DomainError('Invalid sections: array required', 400);
  if (sectionsRaw.length > PROJECT_DASHBOARD_LIMITS.maxSections) {
    throw new DomainError(`Too many sections (max ${PROJECT_DASHBOARD_LIMITS.maxSections})`, 400);
  }
  const seenSectionIds = new Set<string>();
  const sections = sectionsRaw.map((sec, idx) => validateSection(sec, idx, seenSectionIds));

  const report: ProjectDashboardReport = {
    schemaVersion: PROJECT_DASHBOARD_SCHEMA_VERSION,
    headline,
    summary,
    health,
    phase,
    source,
    ttlSeconds,
    metrics,
    sections,
    links,
    reportedAt: meta.reportedAt,
    reportedBy: requiredText(meta.reportedBy, 'reportedBy', 120),
  };

  const bytes = Buffer.byteLength(JSON.stringify(report), 'utf8');
  if (bytes > PROJECT_DASHBOARD_LIMITS.maxPayloadBytes) {
    throw new DomainError(
      `Project dashboard report exceeds max size (${bytes} > ${PROJECT_DASHBOARD_LIMITS.maxPayloadBytes} bytes)`,
      413,
    );
  }
  return report;
}

export function normalizeProjectDashboardReport(raw: unknown): ProjectDashboardReport | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Partial<ProjectDashboardReport>;
  if (typeof r.headline !== 'string' || !r.headline.trim()) return null;
  return {
    schemaVersion: 1,
    headline: r.headline,
    summary: typeof r.summary === 'string' ? r.summary : '',
    health: (PROJECT_DASHBOARD_HEALTH as readonly string[]).includes(String(r.health))
      ? (r.health as ProjectDashboardHealth)
      : 'healthy',
    phase: typeof r.phase === 'string' && r.phase ? r.phase : null,
    source: typeof r.source === 'string' && r.source ? r.source : null,
    ttlSeconds:
      typeof r.ttlSeconds === 'number' && Number.isSafeInteger(r.ttlSeconds)
        ? r.ttlSeconds
        : PROJECT_DASHBOARD_LIMITS.defaultTtlSeconds,
    metrics: Array.isArray(r.metrics) ? r.metrics : [],
    sections: Array.isArray(r.sections) ? r.sections : [],
    links: Array.isArray(r.links) ? r.links : [],
    reportedAt: typeof r.reportedAt === 'string' ? r.reportedAt : '',
    reportedBy: typeof r.reportedBy === 'string' ? r.reportedBy : 'unknown',
  };
}

export const PROJECT_DASHBOARD_SCHEMA_DOC = {
  schemaVersion: PROJECT_DASHBOARD_SCHEMA_VERSION,
  endpoints: {
    projectAgentPut: 'PUT /api/projects/me/dashboard',
    projectAgentGet: 'GET /api/projects/me/dashboard',
    operatorPut: 'PUT /api/projects/:projectId/dashboard',
    operatorGet: 'GET /api/projects/:projectId/dashboard',
    operatorDelete: 'DELETE /api/projects/:projectId/dashboard',
    mcpReportTool: 'hivemind_project_report_dashboard',
    mcpGetTool: 'hivemind_project_get_dashboard',
  },
  limits: PROJECT_DASHBOARD_LIMITS,
  healthValues: PROJECT_DASHBOARD_HEALTH,
  toneValues: PROJECT_DASHBOARD_TONES,
  spanValues: PROJECT_DASHBOARD_SPANS,
  sectionKinds: PROJECT_DASHBOARD_SECTION_KINDS,
  chartTypes: PROJECT_DASHBOARD_CHART_TYPES,
  stageStatuses: PROJECT_DASHBOARD_STAGE_STATUSES,
  example: {
    schemaVersion: 1,
    headline: 'SFT-v4 학습 완료 · 독립 검증 통과 (MMLU-Pro +2.1%p)',
    summary: '데이터 필터링 개선 후 1.5B 후보 모델이 기준 점수를 돌파했습니다. 자유 조합 위젯(차트·파이프라인·칸반·마크다운·로그)으로 내부 현황을 보고합니다.',
    health: 'healthy',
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
        tone: 'success',
        sparkline: [68.4, 69.8, 70.5, 72.1, 74.2],
      },
      {
        id: 'eval-loss',
        label: '검증 손실 (Loss)',
        value: '1.18',
        delta: '-0.09',
        tone: 'running',
        sparkline: [1.54, 1.41, 1.32, 1.27, 1.18],
      },
    ],
    sections: [
      {
        kind: 'pipeline',
        id: 'loop-stages',
        title: '자율 루프 파이프라인',
        tab: '개요',
        span: 'full',
        stages: [
          { label: '데이터 정제', status: 'done', metric: '42K 샘플' },
          { label: 'Spot GPU 학습', status: 'done', metric: '2.4K steps' },
          { label: '독립 검증', status: 'done', metric: '6/6 통과' },
          { label: 'HF 릴리즈', status: 'active', detail: '모델 카드 최종 확인 중' },
        ],
      },
      {
        kind: 'chart',
        id: 'score-trend',
        title: '실험 회차별 벤치마크 추이',
        tab: '개요',
        span: 'half',
        chartType: 'line',
        yUnit: '%',
        yMin: 65,
        yMax: 80,
        series: [
          {
            name: 'MMLU-Pro',
            tone: 'success',
            points: [
              { x: 'r10', y: 68.4 },
              { x: 'r11', y: 69.8 },
              { x: 'r12', y: 70.5 },
              { x: 'r13', y: 72.1 },
              { x: 'r14', y: 74.2 },
            ],
          },
        ],
      },
      {
        kind: 'board',
        id: 'hypothesis-board',
        title: '가설 · 실험 보드',
        tab: '실험',
        span: 'full',
        columns: [
          {
            title: '검증 완료',
            tone: 'success',
            cards: [{ title: '중복 필터링 임계치 0.85', subtitle: 'r14', badges: ['+2.1%p', '채택'], tone: 'success' }],
          },
          {
            title: '다음 후보',
            tone: 'running',
            cards: [{ title: 'DPO 선호도 정렬 2차', subtitle: 'r15 예정', badges: ['예상 $6.5'] }],
          },
        ],
      },
      {
        kind: 'markdown',
        id: 'analysis-note',
        title: '에이전트 분석 메모',
        tab: '실험',
        span: 'half',
        content: '### 핵심 발견\n- 저품질 합성 응답 14% 제거 시 추론 정확도가 가장 크게 상승\n> 다음 사이클에서는 수학 추론 비중을 25%로 상향 예정',
      },
      {
        kind: 'log',
        id: 'recent-logs',
        title: '최근 실행 로그',
        tab: '로그',
        span: 'full',
        lines: [
          { at: '12:41:02', level: 'info', text: 'eval suite completed: 6/6 benchmarks passed (mmlu_pro=0.742)' },
          { at: '12:41:08', level: 'info', text: 'checkpoint uploaded to s3://.../projects/silicon-model-factory/r14' },
        ],
      },
    ],
    links: [{ label: 'Hugging Face 저장소', url: 'https://huggingface.co/roboco-io' }],
  } satisfies ProjectDashboardInput,
} as const;
