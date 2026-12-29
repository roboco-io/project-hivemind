import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

/**
 * How a Control Plane request ended when it did not succeed.
 * - `rejected`: the Control Plane answered 4xx. Nothing was done.
 * - `not_sent`: no connection was made. Nothing was done.
 * - `unknown`: a change was sent and no usable answer came back. It may have been carried out.
 * - `failed`: a read did not complete.
 */
export type CallFailure = 'rejected' | 'not_sent' | 'unknown' | 'failed';

export class ControlPlaneCallError extends Error {
  constructor(
    readonly failure: CallFailure,
    message: string,
    readonly httpStatus?: number,
  ) {
    super(message);
  }
}

/**
 * Longest wait for a call whose Control Plane work has a 30-second limit. A compute launch may add one EC2
 * request, its repeat and a lookup (8 + 8 + 5 s) after that limit. It stays below 60 s, the usual limit of an MCP client.
 */
export const LAUNCH_CALL_TIMEOUT_MS = 55_000;

/** Cause code of an error raised before a request was handed to the network. */
export const NOT_SENT = 'HIVEMIND_NOT_SENT';
const NOT_SENT_CODES = new Set([NOT_SENT, 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

/** True only when the connection itself failed, so the server cannot have received the request. */
export function requestWasNotSent(error: unknown): boolean {
  const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof code === 'string' && NOT_SENT_CODES.has(code);
}

/** A repeated change could run twice. Only a read, or a request that never left, may be sent again. */
export function mayResend(init: RequestInit | undefined, error: unknown): boolean {
  return (init?.method ?? 'GET') === 'GET' || requestWasNotSent(error);
}

export interface ControlPlaneCall {
  apiUrl: string;
  operatorToken: string;
  fetchImpl: typeof fetch;
  path: string;
  signal: AbortSignal;
  body?: Record<string, unknown>;
  timeoutMs: number;
  maxBodyBytes: number;
  /** Generic text for the area, used when there is nothing more exact to say. */
  genericError: string;
  /** What to check when the outcome is unknown, as a full sentence. */
  unknownHint: string;
}

export async function callControlPlane(call: ControlPlaneCall): Promise<Record<string, unknown>> {
  const encoded = call.body === undefined ? undefined : JSON.stringify(call.body);
  if (encoded && Buffer.byteLength(encoded) > call.maxBodyBytes) throw new Error(call.genericError);
  const changes = encoded !== undefined;
  const incomplete = () =>
    changes
      ? new ControlPlaneCallError('unknown', `결과를 알 수 없습니다. 요청이 이미 실행되었을 수 있으므로 새로 등록하지 마세요. ${call.unknownHint}`)
      : new ControlPlaneCallError('failed', call.genericError);

  let response: Response;
  try {
    response = await call.fetchImpl(new URL(call.path, call.apiUrl), {
      method: changes ? 'POST' : 'GET',
      redirect: 'error',
      headers: {
        authorization: `Bearer ${call.operatorToken}`,
        ...(changes ? { 'content-type': 'application/json' } : {}),
      },
      ...(changes ? { body: encoded } : {}),
      signal: AbortSignal.any([call.signal, AbortSignal.timeout(call.timeoutMs)]),
    });
  } catch (error) {
    if (requestWasNotSent(error)) {
      throw new ControlPlaneCallError('not_sent', 'Control Plane에 연결하지 못해 요청을 보내지 못했습니다. 실행된 것은 없습니다. hivemind_status로 연결을 확인하세요.');
    }
    throw incomplete();
  }
  if (response.status >= 400 && response.status < 500) {
    const answer = (await response.json().catch(() => null)) as { error?: unknown } | null;
    const reason = typeof answer?.error === 'string' && answer.error ? answer.error : '사유 없음';
    throw new ControlPlaneCallError('rejected', `Control Plane이 요청을 거절했습니다(HTTP ${response.status}): ${reason}`, response.status);
  }
  if (!response.ok) throw incomplete();
  const parsed = (await response.json().catch(() => null)) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw incomplete();
  return parsed as Record<string, unknown>;
}

const SAFE_ERROR_META = 'hivemind/safe-error';

/** Turns a failure into a tool result. Only a ControlPlaneCallError has text that may leave the server. */
export function callErrorResult(error: unknown, genericError: string, redact: (text: string) => string): CallToolResult {
  if (!(error instanceof ControlPlaneCallError)) return { isError: true, content: [{ type: 'text', text: genericError }] };
  const message = redact(error.message).slice(0, 1_000);
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
    structuredContent: { outcome: error.failure, ...(error.httpStatus !== undefined ? { httpStatus: error.httpStatus } : {}), message },
    _meta: { [SAFE_ERROR_META]: true },
  };
}

/** The error result to send, or null when it did not come from callErrorResult and must be made generic. */
export function safeErrorResult(result: Record<string, unknown>): Record<string, unknown> | null {
  const { _meta, ...rest } = result;
  return (_meta as Record<string, unknown> | undefined)?.[SAFE_ERROR_META] === true ? rest : null;
}
