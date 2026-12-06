import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, open, readdir, readFile, realpath, unlink } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export class AgyAuthenticationExpiredError extends Error {
  readonly code = 'AGY_AUTH_EXPIRED' as const;

  constructor(message: string) {
    super(message);
    this.name = 'AgyAuthenticationExpiredError';
  }
}

export interface AgyAuthLockHandle {
  readonly lockPath: string;
  readonly lockId: string;
  release(): Promise<void>;
}

interface LockFileRecord {
  lockId: string;
  workerId: string;
  pid: number;
  host: string;
  acquiredAt: string;
  expiresAt: string;
}

const SECRET_KEY_PATTERN = /(?:token|secret|key|auth|credential|cookie|jwt|password)/i;
const CREDENTIAL_VALUE_PATTERN =
  /(?:\bya29\.[A-Za-z0-9._-]{10,}|\bAIza[0-9A-Za-z_-]{20,}|\b1\/\/[0-9A-Za-z_-]{16,}|\beyJ[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{8,})/;
const MAX_SCAN_DEPTH = 3;
const MAX_SCAN_FILES = 64;
const MAX_FILE_BYTES = 262_144;

async function canonicalPath(targetPath: string): Promise<string> {
  const abs = resolve(targetPath);
  const tail: string[] = [];
  let cursor = abs;
  while (true) {
    try {
      const real = await realpath(cursor);
      return tail.length > 0 ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) return abs;
      tail.push(relative(parent, cursor));
      cursor = parent;
    }
  }
}

function isNestedOrEqual(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith('/'));
}

/**
 * Ensures the persistent OAuth credential home (`authHome`, e.g. `/agy-home`) and the per-task
 * ephemeral workspace root (`workRoot`, e.g. `/app/.work`) never overlap.
 */
export async function assertIsolatedAgyPaths(authHome: string, workRoot: string): Promise<void> {
  const [resolvedAuth, resolvedWork] = await Promise.all([canonicalPath(authHome), canonicalPath(workRoot)]);
  if (isNestedOrEqual(resolvedAuth, resolvedWork) || isNestedOrEqual(resolvedWork, resolvedAuth)) {
    throw new Error(
      `Persistent agy authHome (${resolvedAuth}) and task workRoot (${resolvedWork}) must not overlap`,
    );
  }
}

/**
 * Verifies `<authHome>/.gemini` directory permissions (0700) and optionally requires an existing
 * non-empty OAuth session store before running untrusted tasks on a headless AWS host.
 */
export async function hardenAgyAuthStore(
  authHome: string,
  options: { requireAuthStore?: boolean } = {},
): Promise<{ geminiDir: string; fileCount: number }> {
  const geminiDir = join(resolve(authHome), '.gemini');
  let stat: Awaited<ReturnType<typeof lstat>> | null = null;
  try {
    stat = await lstat(geminiDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || (!options.requireAuthStore && (code === 'EPERM' || code === 'EACCES'))) {
      stat = null;
    } else {
      throw error;
    }
  }

  if (!stat) {
    if (options.requireAuthStore) {
      throw new AgyAuthenticationExpiredError(
        'Authentication expired: no Antigravity OAuth session found under ~/.gemini. Run 1-time SSM OOB login (`agy acp --login`).',
      );
    }
    return { geminiDir, fileCount: 0 };
  }

  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error('Antigravity credential directory ~/.gemini must be a real directory, not a symlink');
  }

  if (process.platform !== 'win32') {
    await chmod(geminiDir, 0o700).catch(() => undefined);
  }

  let entries: string[];
  try {
    entries = await readdir(geminiDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!options.requireAuthStore && (code === 'EPERM' || code === 'EACCES')) {
      return { geminiDir, fileCount: 0 };
    }
    throw error;
  }
  if (options.requireAuthStore && entries.length === 0) {
    throw new AgyAuthenticationExpiredError(
      'Authentication expired: ~/.gemini credential directory is empty. Run 1-time SSM OOB login (`agy acp --login`).',
    );
  }

  return { geminiDir, fileCount: entries.length };
}

function extractSecretsFromJsonNode(node: unknown, out: Set<string>, parentKey = ''): void {
  if (typeof node === 'string') {
    const trimmed = node.trim();
    if (trimmed.length >= 12 && (SECRET_KEY_PATTERN.test(parentKey) || CREDENTIAL_VALUE_PATTERN.test(trimmed))) {
      out.add(trimmed);
    }
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) extractSecretsFromJsonNode(item, out, parentKey);
    return;
  }
  if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      extractSecretsFromJsonNode(v, out, k);
    }
  }
}

/**
 * Reads credential files under `<authHome>/.gemini` purely in memory so their token values can be
 * fed into output redaction and `assertPatchHasNoSecrets()`. Values are never logged or persisted.
 */
export async function collectAgyCredentialSecrets(authHome: string): Promise<string[]> {
  const geminiDir = join(resolve(authHome), '.gemini');
  const secrets = new Set<string>();
  let scannedFiles = 0;

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_SCAN_DEPTH || scannedFiles >= MAX_SCAN_FILES) return;
    let dirStat: Awaited<ReturnType<typeof lstat>>;
    try {
      dirStat = await lstat(dir);
    } catch {
      return;
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;

    const entries = await readdir(dir).catch(() => [] as string[]);
    for (const name of entries) {
      if (scannedFiles >= MAX_SCAN_FILES) break;
      const full = join(dir, name);
      const st = await lstat(full).catch(() => null);
      if (!st || st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        await walk(full, depth + 1);
        continue;
      }
      if (!st.isFile() || st.size === 0 || st.size > MAX_FILE_BYTES) continue;
      scannedFiles += 1;

      const raw = await readFile(full, 'utf8').catch(() => '');
      if (!raw) continue;
      const trimmed = raw.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          extractSecretsFromJsonNode(JSON.parse(trimmed), secrets);
          continue;
        } catch {
          // Fall through to pattern extraction.
        }
      }
      for (const match of raw.matchAll(new RegExp(CREDENTIAL_VALUE_PATTERN.source, 'g'))) {
        if (match[0]) secrets.add(match[0]);
      }
    }
  };

  await walk(geminiDir, 0);
  return [...secrets];
}

async function readLockRecord(lockPath: string): Promise<LockFileRecord | null> {
  try {
    const raw = await readFile(lockPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<LockFileRecord>;
    if (typeof parsed.lockId !== 'string' || typeof parsed.expiresAt !== 'string') return null;
    return parsed as LockFileRecord;
  } catch {
    return null;
  }
}

/**
 * Acquires a cross-process / cross-container exclusive lock on the shared EFS/local OAuth store
 * (`O_CREAT | O_EXCL`) to serialize `agy` invocations and prevent concurrent OAuth token refresh
 * write corruption. Automatically reclaims expired stale locks from crashed workers.
 */
export async function acquireAgyAuthLock(
  lockPath: string,
  options: {
    workerId: string;
    ttlMs?: number;
    waitTimeoutMs?: number;
    pollIntervalMs?: number;
    signal?: AbortSignal;
    now?: () => number;
  },
): Promise<AgyAuthLockHandle> {
  const resolvedLock = resolve(lockPath);
  const ttlMs = options.ttlMs ?? 720_000;
  const waitTimeoutMs = options.waitTimeoutMs ?? 30_000;
  const pollIntervalMs = options.pollIntervalMs ?? 150;
  const now = options.now ?? Date.now;
  const lockId = randomUUID();

  await mkdir(dirname(resolvedLock), { recursive: true, mode: 0o700 });
  const deadline = now() + waitTimeoutMs;

  while (true) {
    options.signal?.throwIfAborted();
    const currentMs = now();
    const payload: LockFileRecord = {
      lockId,
      workerId: options.workerId,
      pid: process.pid,
      host: hostname(),
      acquiredAt: new Date(currentMs).toISOString(),
      expiresAt: new Date(currentMs + ttlMs).toISOString(),
    };
    try {
      const fh = await open(resolvedLock, 'wx', 0o600);
      try {
        await fh.writeFile(JSON.stringify(payload), 'utf8');
      } finally {
        await fh.close();
      }
      return {
        lockPath: resolvedLock,
        lockId,
        async release() {
          const existing = await readLockRecord(resolvedLock);
          if (existing && existing.lockId !== lockId) return;
          await unlink(resolvedLock).catch(() => undefined);
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const existing = await readLockRecord(resolvedLock);
      const expiresMs = existing ? Date.parse(existing.expiresAt) : NaN;
      if (existing && Number.isFinite(expiresMs) && expiresMs <= currentMs) {
        // Stale lock from a crashed worker — remove and retry immediately.
        await unlink(resolvedLock).catch(() => undefined);
        continue;
      }
      if (!existing) {
        // Check file mtime in case a writer crashed mid-write or left a corrupt lock.
        const st = await lstat(resolvedLock).catch(() => null);
        if (st && currentMs - st.mtimeMs > Math.max(5000, Math.min(ttlMs, 30_000))) {
          await unlink(resolvedLock).catch(() => undefined);
          continue;
        }
      }
      if (now() >= deadline) {
        const holder = existing ? `${existing.workerId} (expires ${existing.expiresAt})` : 'another process';
        throw new Error(
          `Timed out waiting for Antigravity OAuth store lock (${resolvedLock}); currently held by ${holder}`,
        );
      }
      await delay(pollIntervalMs, undefined, { signal: options.signal });
    }
  }
}
