import { homedir } from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import type { AgentAdapter, AgentRunEvidence } from '../../contracts/src/index.js';
import { runProcess, processEnvironment } from './process.js';
import { createLocalAdapter, taskPrompt, type LocalExecutionOptions } from './local-execution.js';

export type AgyMode = 'accept-edits' | 'auto' | 'plan';
export type AgyOutputFormat = 'json' | 'stream-json';

export interface AgyOptions extends LocalExecutionOptions {
  agyCommand?: string;
  mode?: AgyMode;
  outputFormat?: AgyOutputFormat;
  sandbox?: boolean;
  conversationId?: string;
}

export interface AgyCliInvocationOptions {
  agyCommand?: string;
  cwd: string;
  prompt: string;
  signal: AbortSignal;
  timeoutMs?: number;
  model?: string;
  mode?: AgyMode;
  outputFormat?: AgyOutputFormat;
  sandbox?: boolean;
  conversationId?: string;
  home?: string;
  extraEnv?: Record<string, string>;
  redactSecrets?: readonly string[];
}

export interface AgyCliResult {
  summary: string;
  evidence: AgentRunEvidence;
  conversationId: string | null;
  cacheWriteInputTokens: number | null;
  reasoningOutputTokens: number | null;
  authError: boolean;
  permissionDenied: boolean;
  durationMs: number;
}

type JsonRecord = Record<string, unknown>;

const VALID_MODES = new Set<AgyMode>(['accept-edits', 'auto', 'plan']);
const VALID_FORMATS = new Set<AgyOutputFormat>(['json', 'stream-json']);
const CONVERSATION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,200}$/;
const AUTH_ERROR_PATTERN =
  /\b(?:auth(?:entication)?[_ -]?(?:expired|failed|error|required)|unauthenticated|unauthorized|login[_ -]?required|not logged in|session[_ -]?expired|token[_ -]?expired|token has been expired or revoked|re-?authenticate|please log in|invalid[_ -]?grant|oauth)\b/i;
const INTERACTIVE_AUTH_PROMPT_PATTERN =
  /(?:accounts\.google\.com\/o\/oauth2|enter (?:the )?authorization code|paste (?:the )?(?:authorization )?code|open (?:this|the following) url in (?:your|a) browser|token has been expired or revoked|invalid_grant|authentication expired|session expired.*log ?in|please log ?in|agy acp --login)/i;

export const FORBIDDEN_AGY_BILLING_ENV_VARS = [
  'GEMINI_API_KEY',
  'AGY_ADC_AUTH',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_GENAI_USE_VERTEXAI',
] as const;

/**
 * Refuses API-key / GCP ADC / Vertex pay-as-you-go environment variables in strict persistent `agy` mode.
 */
export function assertNoForbiddenAgyBillingEnv(env: NodeJS.ProcessEnv): void {
  const present = FORBIDDEN_AGY_BILLING_ENV_VARS.filter((name) => Boolean(env[name]?.trim()));
  if (present.length > 0) {
    throw new Error(
      `Forbidden Antigravity API-key/GCP billing environment variable(s) configured: ${present.join(', ')}. Consumer OOB login only.`,
    );
  }
}

const record = (value: unknown): JsonRecord | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : null;
const counter = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export function redactAgyOutput(raw: string, extraSecrets: readonly string[] = []): string {
  let out = raw;
  for (const secret of [...extraSecrets].sort((a, b) => b.length - a.length)) {
    if (secret && secret.length >= 8) out = out.replaceAll(secret, '[REDACTED]');
  }
  return out
    .replace(/Bearer\s+[^\s"'<>]+/gi, 'Bearer [REDACTED]')
    .replace(/\bya29\.[A-Za-z0-9._-]{10,}/g, '[REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, '[REDACTED]')
    .replace(/\b1\/\/[0-9A-Za-z_-]{16,}/g, '[REDACTED]')
    .replace(
      /((?:access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|oauth[_-]?token|gemini[_-]?api[_-]?key|agy[_-]?adc[_-]?auth|authorization|password|secret)\s*[=:]\s*)[^\s,"'}]+/gi,
      '$1[REDACTED]',
    );
}

export function buildAgyCommand(options: {
  agyCommand?: string;
  mode?: AgyMode;
  outputFormat?: AgyOutputFormat;
  sandbox?: boolean;
  model?: string;
  conversationId?: string;
  prompt?: string;
}): string[] {
  const mode = options.mode ?? 'accept-edits';
  if (!VALID_MODES.has(mode)) throw new Error(`Invalid agy mode: ${String(mode)}`);
  const outputFormat = options.outputFormat ?? 'json';
  if (!VALID_FORMATS.has(outputFormat)) throw new Error(`Invalid agy outputFormat: ${String(outputFormat)}`);
  if (options.conversationId !== undefined && !CONVERSATION_ID_PATTERN.test(options.conversationId)) {
    throw new Error('Invalid agy conversationId');
  }
  const command = [
    options.agyCommand ?? 'agy',
    '--output-format',
    outputFormat,
    '--mode',
    mode,
    ...(options.sandbox !== false ? ['--sandbox'] : []),
    '--disable-slash-commands',
  ];
  if (options.model) command.push('--model', options.model);
  if (options.conversationId) command.push('--conversation', options.conversationId);
  // Official `agy -p` takes the prompt as its flag value; attaching via `-p=<prompt>` prevents
  // flag-swallowing (e.g. `-p --output-format`) and safely handles prompts starting with `-`.
  if (options.prompt !== undefined) command.push(`-p=${options.prompt}`);
  else command.push('-p');
  return command;
}

function extractConversationId(obj: JsonRecord | null): string | null {
  if (!obj) return null;
  for (const key of ['conversation_id', 'conversationId', 'session_id', 'sessionId'] as const) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) {
      const trimmed = val.trim().slice(0, 200);
      if (CONVERSATION_ID_PATTERN.test(trimmed)) return trimmed;
    }
  }
  return null;
}

function extractModel(obj: JsonRecord | null, configuredModel?: string): string | null {
  if (configuredModel) return configuredModel.slice(0, 160);
  if (!obj) return null;
  if (typeof obj.model === 'string' && obj.model.trim()) return obj.model.trim().slice(0, 160);
  const models = record(obj.modelUsage ?? obj.model_usage);
  if (models) {
    const names = Object.keys(models);
    if (names.length === 1 && names[0]) return names[0].slice(0, 160);
  }
  return null;
}

function extractUsage(value: unknown): {
  usage: AgentRunEvidence['usage'];
  cacheWriteInputTokens: number | null;
  reasoningOutputTokens: number | null;
} {
  const u = record(value);
  if (!u) return { usage: null, cacheWriteInputTokens: null, reasoningOutputTokens: null };
  const rawInput = u.input_tokens ?? u.inputTokens ?? u.prompt_tokens ?? u.promptTokens;
  const rawOutput = u.output_tokens ?? u.outputTokens ?? u.completion_tokens ?? u.completionTokens;
  const rawCached =
    u.cached_input_tokens ??
    u.cachedInputTokens ??
    u.cache_read_input_tokens ??
    u.cacheReadInputTokens ??
    u.cached_tokens ??
    u.cachedTokens ??
    0;
  const rawCacheCreate = u.cache_creation_input_tokens ?? u.cacheCreationInputTokens ?? 0;
  const rawReasoning = u.reasoning_output_tokens ?? u.reasoningOutputTokens ?? u.thinking_tokens ?? u.thinkingTokens;

  if (!counter(rawInput) || !counter(rawOutput) || !counter(rawCached) || !counter(rawCacheCreate)) {
    return { usage: null, cacheWriteInputTokens: null, reasoningOutputTokens: null };
  }
  const hasSeparateCacheFields =
    u.cache_read_input_tokens !== undefined ||
    u.cacheReadInputTokens !== undefined ||
    u.cache_creation_input_tokens !== undefined ||
    u.cacheCreationInputTokens !== undefined;
  const totalInput = hasSeparateCacheFields ? rawInput + rawCached + rawCacheCreate : rawInput;
  if (!Number.isSafeInteger(totalInput)) {
    return { usage: null, cacheWriteInputTokens: null, reasoningOutputTokens: null };
  }
  return {
    usage: { inputTokens: totalInput, cachedInputTokens: rawCached, outputTokens: rawOutput },
    cacheWriteInputTokens: rawCacheCreate > 0 ? rawCacheCreate : null,
    reasoningOutputTokens: counter(rawReasoning) ? rawReasoning : null,
  };
}

function hasPermissionDenial(obj: JsonRecord | null): boolean {
  if (!obj) return false;
  for (const key of ['permission_denials', 'permissionDenials'] as const) {
    if (obj[key] !== undefined) {
      if (!Array.isArray(obj[key]) || obj[key].length > 0) return true;
    }
  }
  const status = typeof obj.status === 'string' ? obj.status.toLowerCase() : '';
  const subtype = typeof obj.subtype === 'string' ? obj.subtype.toLowerCase() : '';
  const errorCode = typeof (obj.error_code ?? obj.errorCode) === 'string'
    ? String(obj.error_code ?? obj.errorCode).toLowerCase()
    : '';
  return status === 'permission_denied' || subtype === 'permission_denied' || errorCode === 'permission_denied';
}

function hasAuthFailure(obj: JsonRecord | null, stderr: string, textSummary: string): boolean {
  const fields: string[] = [stderr, textSummary];
  if (obj) {
    for (const key of ['error_code', 'errorCode', 'subtype', 'status', 'error', 'message'] as const) {
      const val = obj[key];
      if (typeof val === 'string') fields.push(val);
      else if (record(val)) {
        const nested = record(val)!;
        if (typeof nested.code === 'string') fields.push(nested.code);
        if (typeof nested.message === 'string') fields.push(nested.message);
      }
    }
    if (Array.isArray(obj.errors)) {
      for (const item of obj.errors) if (typeof item === 'string') fields.push(item);
    }
  }
  return fields.some((entry) => AUTH_ERROR_PATTERN.test(entry));
}

function extractResponseText(obj: JsonRecord | null): string | null {
  if (!obj) return null;
  if (typeof obj.response === 'string') return obj.response;
  if (typeof obj.result === 'string') return obj.result;
  if (typeof obj.text === 'string') return obj.text;
  return null;
}

function extractErrorText(obj: JsonRecord | null): string {
  if (!obj) return '';
  if (typeof obj.error === 'string') return obj.error;
  const errObj = record(obj.error);
  if (errObj && typeof errObj.message === 'string') return errObj.message;
  if (Array.isArray(obj.errors)) {
    return obj.errors.filter((entry): entry is string => typeof entry === 'string').join('\n');
  }
  if (typeof obj.message === 'string') return obj.message;
  return '';
}

function terminalJsonResult(value: unknown): JsonRecord | null {
  if (!Array.isArray(value)) return record(value);
  const last = record(value.at(-1));
  if (!last || last.type !== 'result' || value.some((entry) => record(entry) === null)) return null;
  return value.filter((entry) => record(entry)?.type === 'result').length === 1 ? last : null;
}

function evaluateResultEnvelope(
  result: JsonRecord,
  fallbackText: string,
  stderr: string,
): { rejection: string; summaryText: string; authError: boolean; permissionDenied: boolean } {
  const responseText = extractResponseText(result);
  const errorText = extractErrorText(result);
  const summaryText = (responseText ?? fallbackText ?? errorText).trim();
  const permissionDenied = hasPermissionDenial(result);
  const stopReason = String(result.stop_reason ?? result.stopReason ?? '').toLowerCase();
  const statusStr = typeof result.status === 'string' ? result.status.toLowerCase() : '';
  const subtypeStr = typeof result.subtype === 'string' ? result.subtype.toLowerCase() : '';
  const hasExplicitError =
    result.is_error === true ||
    result.isError === true ||
    result.error !== undefined ||
    ['error', 'failed', 'auth_expired', 'unauthenticated', 'unauthorized', 'permission_denied', 'refused', 'cancelled', 'timed_out'].includes(statusStr) ||
    subtypeStr.startsWith('error') ||
    subtypeStr === 'failed';
  const authError = hasAuthFailure(result, hasExplicitError ? stderr : '', hasExplicitError ? summaryText : '');

  let rejection = '';
  if (authError && (hasExplicitError || statusStr === 'auth_expired' || statusStr === 'unauthenticated' || statusStr === 'unauthorized')) {
    rejection = 'Antigravity authentication expired or missing. Run `agy` interactively to re-authenticate on this worker host.';
  } else if (permissionDenied) {
    rejection = 'Antigravity reported denied tool permissions.';
  } else if (stopReason === 'refusal' || statusStr === 'refused') {
    rejection = 'Antigravity refused the requested task.';
  } else if (hasExplicitError) {
    rejection = 'Antigravity did not report a successful result.';
  } else {
    const claudeStyleSuccess =
      result.type === 'result' &&
      result.subtype === 'success' &&
      result.is_error === false &&
      typeof (responseText ?? (fallbackText || null)) === 'string';
    const agyStyleSuccess =
      (statusStr === 'success' || statusStr === 'completed' || statusStr === 'ok') &&
      result.is_error !== true &&
      result.isError !== true &&
      typeof (responseText ?? (fallbackText || null)) === 'string';
    if (!claudeStyleSuccess && !agyStyleSuccess) {
      rejection = 'Antigravity did not report a successful result.';
    }
  }
  return { rejection, summaryText: summaryText || errorText, authError, permissionDenied };
}

export async function invokeAgyCli(options: AgyCliInvocationOptions): Promise<AgyCliResult> {
  const outputFormat = options.outputFormat ?? 'json';
  const command = buildAgyCommand({
    agyCommand: options.agyCommand,
    mode: options.mode,
    outputFormat,
    sandbox: options.sandbox,
    model: options.model,
    conversationId: options.conversationId,
    prompt: options.prompt,
  });
  const env: NodeJS.ProcessEnv = {
    ...processEnvironment(options.home ?? process.env.HOME ?? homedir(), 'agy'),
    ...(options.extraEnv ?? {}),
  };
  assertNoForbiddenAgyBillingEnv(env);
  const redact = (value: string) => redactAgyOutput(value, options.redactSecrets ?? []);

  // Fail-fast controller: if agy prints an interactive OOB login prompt or expired-token error on stderr
  // and blocks waiting for input on a headless host, abort immediately instead of waiting for timeoutMs.
  const failFastController = new AbortController();
  const childSignal = AbortSignal.any([options.signal, failFastController.signal]);
  let authFailFastTriggered = false;
  let stderrWindow = '';
  const watchStderrForAuthPrompt = (chunk: Buffer) => {
    if (authFailFastTriggered) return;
    stderrWindow = (stderrWindow + chunk.toString('utf8')).slice(-4096);
    if (INTERACTIVE_AUTH_PROMPT_PATTERN.test(stderrWindow)) {
      authFailFastTriggered = true;
      failFastController.abort(new Error('Antigravity authentication expired'));
    }
  };
  const authExpiredMessage =
    'Authentication expired: Antigravity OAuth session expired, revoked, or missing. Re-authenticate via SSM OOB login (`agy acp --login`).';

  if (outputFormat === 'stream-json') {
    let invalid = false;
    let sawErrorEvent = false;
    let sawPermissionDenial = false;
    let sawAuthError = false;
    let terminalEvent: JsonRecord | null = null;
    let conversationId: string | null = options.conversationId ?? null;
    let model: string | null = options.model ?? null;
    let usageInfo: ReturnType<typeof extractUsage> = {
      usage: null,
      cacheWriteInputTokens: null,
      reasoningOutputTokens: null,
    };
    const textChunks: string[] = [];
    const errorMessages: string[] = [];
    let pending = '';
    let dropping = false;
    const decoder = new StringDecoder('utf8');

    const parseLine = (line: string) => {
      if (!line.trim()) return;
      try {
        const event = record(JSON.parse(line));
        if (!event) {
          invalid = true;
          return;
        }
        const conv = extractConversationId(event);
        if (conv) conversationId = conv;
        const foundModel = extractModel(event, options.model);
        if (foundModel) model = foundModel;
        const extractedUsage = extractUsage(event.usage);
        if (extractedUsage.usage) usageInfo = extractedUsage;
        if (hasPermissionDenial(event) || event.type === 'permission_denied') {
          sawPermissionDenial = true;
        }
        const eventType = typeof event.type === 'string' ? event.type.toLowerCase() : '';
        if (eventType === 'error' || eventType === 'turn.failed' || event.is_error === true || event.isError === true) {
          sawErrorEvent = true;
          const errMsg = extractErrorText(event);
          if (errMsg) errorMessages.push(errMsg);
          if (hasAuthFailure(event, '', errMsg)) sawAuthError = true;
        }
        if (eventType === 'text_delta' || eventType === 'content_block_delta' || eventType === 'assistant') {
          const piece =
            typeof event.delta === 'string'
              ? event.delta
              : typeof event.text === 'string'
                ? event.text
                : typeof record(event.delta)?.text === 'string'
                  ? String(record(event.delta)!.text)
                  : '';
          if (piece) textChunks.push(piece);
        }
        if (eventType === 'result' || eventType === 'turn.completed' || eventType === 'done') {
          terminalEvent = event;
        }
      } catch {
        invalid = true;
      }
    };

    const consume = (chunk: string) => {
      if (dropping) {
        const end = chunk.indexOf('\n');
        if (end === -1) return;
        chunk = chunk.slice(end + 1);
        dropping = false;
      }
      pending += chunk;
      let end: number;
      while ((end = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        if (line.length > 1_000_000) invalid = true;
        else parseLine(line);
      }
      if (pending.length > 1_000_000) {
        pending = '';
        dropping = true;
        invalid = true;
      }
    };

    let execution: Awaited<ReturnType<typeof runProcess>>;
    const startedAt = Date.now();
    try {
      execution = await runProcess(command, {
        cwd: options.cwd,
        signal: childSignal,
        timeoutMs: options.timeoutMs ?? 600_000,
        env,
        maxOutputBytes: 1_000_000,
        onStdout: (chunk) => consume(decoder.write(chunk)),
        onStderr: watchStderrForAuthPrompt,
      });
    } catch (error) {
      if (authFailFastTriggered && !options.signal.aborted) {
        const stderr = redact(`${stderrWindow}\n${authExpiredMessage}`).slice(0, 16_000);
        return {
          summary: authExpiredMessage,
          conversationId,
          cacheWriteInputTokens: usageInfo.cacheWriteInputTokens,
          reasoningOutputTokens: usageInfo.reasoningOutputTokens,
          authError: true,
          permissionDenied: false,
          durationMs: Date.now() - startedAt,
          evidence: {
            status: 'error',
            exitCode: null,
            threadId: conversationId,
            model,
            usage: usageInfo.usage,
            stderr,
          },
        };
      }
      throw error;
    }
    consume(decoder.end());
    if (pending && !dropping) parseLine(pending);

    let rejection = '';
    let summaryText = textChunks.join('').trim();
    let authError = sawAuthError || (execution.status !== 'passed' && AUTH_ERROR_PATTERN.test(execution.stderr));
    let permissionDenied = sawPermissionDenial;

    if (invalid) {
      rejection = 'Antigravity stream-json output contained malformed or oversized lines.';
    } else if (terminalEvent) {
      const evaluated = evaluateResultEnvelope(terminalEvent, summaryText, execution.stderr);
      if (evaluated.summaryText) summaryText = evaluated.summaryText;
      if (evaluated.authError) authError = true;
      if (evaluated.permissionDenied) permissionDenied = true;
      rejection = evaluated.rejection;
    } else if (sawAuthError) {
      rejection = 'Antigravity authentication expired or missing. Run `agy` interactively to re-authenticate on this worker host.';
    } else if (sawPermissionDenial) {
      rejection = 'Antigravity reported denied tool permissions.';
    } else if (sawErrorEvent) {
      rejection = 'Antigravity reported an execution error.';
    } else if (execution.status === 'passed') {
      rejection = 'Antigravity stream-json output did not include a terminal result event.';
    }
    if (!rejection && sawPermissionDenial) rejection = 'Antigravity reported denied tool permissions.';
    if (!rejection && sawErrorEvent) rejection = 'Antigravity reported an execution error.';
    if (!summaryText && errorMessages.length) summaryText = errorMessages.join('\n');
    if (execution.status !== 'passed' && authError && !rejection) {
      rejection = 'Antigravity authentication expired or missing. Run `agy` interactively to re-authenticate on this worker host.';
    }

    const status = execution.status === 'passed' && rejection ? 'error' : execution.status;
    let summary = redact(summaryText).slice(0, 12_000);
    if (rejection) summary = `${summary.slice(0, 11_600)}${summary ? '\n' : ''}${rejection}`;
    const stderr = redact(`${execution.stderr}${rejection ? `${execution.stderr ? '\n' : ''}${rejection}` : ''}`).slice(0, 16_000);

    return {
      summary,
      conversationId,
      cacheWriteInputTokens: usageInfo.cacheWriteInputTokens,
      reasoningOutputTokens: usageInfo.reasoningOutputTokens,
      authError,
      permissionDenied,
      durationMs: execution.durationMs,
      evidence: {
        status,
        exitCode: execution.exitCode,
        threadId: conversationId,
        model,
        usage: usageInfo.usage,
        stderr,
      },
    };
  }

  // Default: --output-format json
  let execution: Awaited<ReturnType<typeof runProcess>>;
  const startedAt = Date.now();
  try {
    execution = await runProcess(command, {
      cwd: options.cwd,
      signal: childSignal,
      timeoutMs: options.timeoutMs ?? 600_000,
      env,
      maxOutputBytes: 1_000_000,
      onStderr: watchStderrForAuthPrompt,
    });
  } catch (error) {
    if (authFailFastTriggered && !options.signal.aborted) {
      const stderr = redact(`${stderrWindow}\n${authExpiredMessage}`).slice(0, 16_000);
      return {
        summary: authExpiredMessage,
        conversationId: options.conversationId ?? null,
        cacheWriteInputTokens: null,
        reasoningOutputTokens: null,
        authError: true,
        permissionDenied: false,
        durationMs: Date.now() - startedAt,
        evidence: {
          status: 'error',
          exitCode: null,
          threadId: options.conversationId ?? null,
          model: options.model ?? null,
          usage: null,
          stderr,
        },
      };
    }
    throw error;
  }

  let result: JsonRecord | null = null;
  let rejection = '';
  let summaryText = '';
  let authError = execution.status !== 'passed' && AUTH_ERROR_PATTERN.test(execution.stderr);
  let permissionDenied = false;

  if (execution.truncated) {
    rejection = 'Antigravity JSON output exceeded the capture limit.';
  } else {
    try {
      result = terminalJsonResult(JSON.parse(execution.stdout));
    } catch {
      rejection = 'Antigravity did not return valid JSON.';
    }
    if (!result && !rejection) {
      rejection = 'Antigravity did not return a result object.';
    }
  }

  if (result) {
    const evaluated = evaluateResultEnvelope(result, '', execution.stderr);
    rejection = evaluated.rejection;
    summaryText = evaluated.summaryText;
    if (evaluated.authError) authError = true;
    if (evaluated.permissionDenied) permissionDenied = true;
  } else if (execution.status !== 'passed' && authError) {
    rejection = 'Antigravity authentication expired or missing. Run `agy` interactively to re-authenticate on this worker host.';
  }

  const status = execution.status === 'passed' && rejection ? 'error' : execution.status;
  const conversationId = extractConversationId(result) ?? options.conversationId ?? null;
  const model = extractModel(result, options.model);
  const usageInfo = extractUsage(result?.usage);
  let summary = redact(summaryText).slice(0, 12_000);
  if (rejection) summary = `${summary.slice(0, 11_600)}${summary ? '\n' : ''}${rejection}`;
  const stderr = redact(`${execution.stderr}${rejection ? `${execution.stderr ? '\n' : ''}${rejection}` : ''}`).slice(0, 16_000);

  return {
    summary,
    conversationId,
    cacheWriteInputTokens: usageInfo.cacheWriteInputTokens,
    reasoningOutputTokens: usageInfo.reasoningOutputTokens,
    authError,
    permissionDenied,
    durationMs: execution.durationMs,
    evidence: {
      status,
      exitCode: execution.exitCode,
      threadId: conversationId,
      model,
      usage: usageInfo.usage,
      stderr,
    },
  };
}

export function createAgyAdapter(options: AgyOptions): AgentAdapter {
  // Validate CLI mode/format eagerly at adapter creation.
  buildAgyCommand({
    agyCommand: options.agyCommand,
    mode: options.mode,
    outputFormat: options.outputFormat,
    sandbox: options.sandbox,
    model: options.model,
    conversationId: options.conversationId,
  });
  return createLocalAdapter('agy', options, async (workspace, task, signal) => {
    const invoked = await invokeAgyCli({
      agyCommand: options.agyCommand,
      cwd: workspace.path,
      prompt: taskPrompt(task),
      signal,
      timeoutMs: options.timeoutMs,
      model: options.model,
      mode: options.mode,
      outputFormat: options.outputFormat,
      sandbox: options.sandbox,
      conversationId: options.conversationId,
    });
    return { summary: invoked.summary, evidence: invoked.evidence };
  });
}
