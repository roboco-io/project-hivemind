import { createHash } from 'node:crypto';
import type {
  ComputeArtifactReceipt,
  ComputeCheckpointResumeDelivery,
  ComputeInputSpec,
  ComputeJob,
  ComputeJobDiagnostics,
  ComputePlacementPlan,
  ComputePromotedCheckpoint,
  ComputeReleaseAttestation,
  ComputeReleaseDecision,
  ComputeReleasePublication,
} from '../../../packages/contracts/src/compute.js';
import {
  Ec2LaunchOutcomeUnknownError,
  isSpotInterruptionTermination,
  type Ec2SpotTrainerPort,
  type ExpiredSpotSweepResult,
  type LaunchedSpotInstance,
} from '../../../packages/adapters/src/aws-ec2-spot-trainer.js';
import type { S3ObjectPort } from '../../../packages/adapters/src/aws-s3-artifacts.js';
import {
  PUBLIC_AMI_SSM_PARAMETER_PATTERN,
  type PublicAmiResolverPort,
} from '../../../packages/adapters/src/aws-ssm-public-ami.js';
import type { SpotPlacementFeedPort } from '../../../packages/adapters/src/spot-placement-feed.js';
import {
  computeCheckpointPrefix,
  computeRemainingSpotBudgets,
  validateComputeCheckpointReceipt,
  type ComputeApprovalBudgetContext,
  type ComputeStore,
} from '../../../packages/core/src/compute.js';
import {
  calculateActualCostMicros,
  calculateSingleInstanceCostMicros,
  MIN_REPLACEMENT_LIFETIME_MS,
} from '../../../packages/core/src/compute-guard-settlement.js';
import {
  computeCandidateRegions,
  type LivePlacementScores,
  orderSubnetsByPlannedAzs,
  planComputePlacement,
} from '../../../packages/core/src/compute-placement.js';
import { DEFAULT_PROJECT_ID, type ProjectStore } from '../../../packages/core/src/projects.js';
import { DomainError } from '../../../packages/core/src/store.js';

export interface TrustedHfReleasePublisherPort {
  publish(input: {
    job: ComputeJob;
    receipt: ComputeArtifactReceipt;
    attestation: ComputeReleaseAttestation;
    signal?: AbortSignal;
  }): Promise<ComputeReleasePublication>;
  ensureRepository?(repository: string, visibility: 'private' | 'public', signal?: AbortSignal): Promise<'exists' | 'created'>;
}

export interface RegionNetworkDefaults {
  subnetIds?: string[];
  securityGroupIds?: string[];
  amiId?: string;
  amiSsmParameter?: string;
}

const REGISTRY_REGION_PATTERN = /^[a-z]{2}(-gov)?-[a-z]+-\d$/;
const REGISTRY_SUBNET_PATTERN = /^subnet-[0-9a-f]{8,17}$/;
const REGISTRY_SG_PATTERN = /^sg-[0-9a-f]{8,17}$/;
const REGISTRY_AMI_PATTERN = /^ami-[0-9a-f]{8,17}$/;

function registryIdList(value: unknown, pattern: RegExp, label: string, max: number): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.length > max) {
    throw new Error(`${label} must contain 1..${max} entries`);
  }
  return value.map((item) => {
    if (typeof item !== 'string' || !pattern.test(item)) throw new Error(`Invalid ${label} entry`);
    return item;
  });
}

export function parseRegionNetworkRegistry(
  raw: string | undefined,
  allowedRegions: string[],
): Record<string, RegionNetworkDefaults> | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('HIVEMIND_MF_REGION_NETWORKS_JSON is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('HIVEMIND_MF_REGION_NETWORKS_JSON must be an object keyed by region');
  }
  const allowed = new Set(allowedRegions);
  const registry: Record<string, RegionNetworkDefaults> = {};
  for (const [region, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!REGISTRY_REGION_PATTERN.test(region) || !allowed.has(region)) {
      throw new Error(`Region network registry names a region outside the allowlist: ${region}`);
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`Region network registry entry for ${region} must be an object`);
    }
    const entry = value as Record<string, unknown>;
    for (const key of Object.keys(entry)) {
      if (!['subnetIds', 'securityGroupIds', 'amiId', 'amiSsmParameter'].includes(key)) {
        throw new Error(`Region network registry entry for ${region} has unknown field: ${key}`);
      }
    }
    const subnetIds = registryIdList(entry.subnetIds, REGISTRY_SUBNET_PATTERN, `${region}.subnetIds`, 8);
    const securityGroupIds = registryIdList(entry.securityGroupIds, REGISTRY_SG_PATTERN, `${region}.securityGroupIds`, 5);
    if (entry.amiId !== undefined && (typeof entry.amiId !== 'string' || !REGISTRY_AMI_PATTERN.test(entry.amiId))) {
      throw new Error(`Invalid ${region}.amiId`);
    }
    if (
      entry.amiSsmParameter !== undefined &&
      (typeof entry.amiSsmParameter !== 'string' ||
        !PUBLIC_AMI_SSM_PARAMETER_PATTERN.test(entry.amiSsmParameter) ||
        entry.amiSsmParameter.includes('..'))
    ) {
      throw new Error(`Invalid ${region}.amiSsmParameter (must be under /aws/service/)`);
    }
    registry[region] = {
      ...(subnetIds ? { subnetIds } : {}),
      ...(securityGroupIds ? { securityGroupIds } : {}),
      ...(entry.amiId !== undefined ? { amiId: entry.amiId as string } : {}),
      ...(entry.amiSsmParameter !== undefined ? { amiSsmParameter: entry.amiSsmParameter as string } : {}),
    };
  }
  return registry;
}

export interface PlacementAttemptRecord {
  jobId: string;
  region: string;
  subnetId?: string;
  amiId?: string;
  outcome: 'launched' | 'capacity_failover' | 'quota_exceeded' | 'ami_lookup_failed' | 'ami_not_in_region' | 'fatal';
  detail?: string;
}

export interface ComputeOrchestratorOptions {
  store: ComputeStore;
  projects?: ProjectStore;
  ec2: Ec2SpotTrainerPort;
  s3: S3ObjectPort;
  artifactsBucket?: string;
  artifactsRegion?: string;
  defaultInstanceProfileArn?: string;
  allowedInstanceProfileArns?: string[];
  hfPublisher?: TrustedHfReleasePublisherPort;
  spotFeed?: SpotPlacementFeedPort;
  verifierLauncher?: {
    launchModelReleaseVerifier(
      input: { jobId: string; specBase64?: string; specS3Key?: string; specSha256?: string },
      signal?: AbortSignal,
    ): Promise<{ taskArn: string }>;
  };
  regionNetworks?: Record<string, RegionNetworkDefaults>;
  amiResolver?: PublicAmiResolverPort;
  onPlacementAttempt?: (attempt: PlacementAttemptRecord) => void;
  wakeIntervalMs?: number;
  /** Maximum duration for promoting staged S3 artifacts to the approved job prefix (default: 300_000ms). */
  stagingPromotionTimeoutMs?: number;
  /** Bounded parallel S3 CopyObject concurrency during staging promotion (default: 4, range 1..8). */
  stagingCopyConcurrency?: number;
  /** Short-lived TTL in seconds for presigned S3 GET URLs delivered to Spot replacement instances (default: 900, range 60..3600). */
  checkpointUrlTtlSeconds?: number;
  now?: () => number;
  trainingRoleId?: string;
  notify?: (kind: 'release_published' | 'release_failed' | 'budget_exhausted', subject: string, message: string) => Promise<void>;
}

const MAX_INLINE_INPUT_VERIFY_BYTES = 5 * 1024 * 1024;
const DEFAULT_STAGING_PROMOTION_TIMEOUT_MS = 300_000;
const DEFAULT_STAGING_COPY_CONCURRENCY = 4;
const DEFAULT_CHECKPOINT_URL_TTL_SECONDS = 900;
const MAX_INLINE_CHECKPOINT_MANIFEST_B64_CHARS = 4_096;
const EC2_USER_DATA_MAX_BYTES = 16_384;
const MAX_STAGING_PROMOTION_DEFERS = 5;
const STAGING_DEFER_RETRY_MS = 15_000;
const STAGING_ROLE_ID = /^AROA[A-Z0-9]{12,124}$/;

type S3ReceiptLoadResult =
  | { status: 'loaded'; receipt: ComputeArtifactReceipt }
  | { status: 'absent' }
  | { status: 'deferred'; reason: string };

type S3CheckpointPromoteResult =
  | { status: 'promoted'; checkpoint: ComputePromotedCheckpoint }
  | { status: 'absent' }
  | { status: 'deferred'; reason: string };

export interface ComposeCheckpointUserDataInput {
  promoted: ComputePromotedCheckpoint;
  manifestS3Key?: string;
  manifestSha256?: string;
  manifestUrl?: string;
}

function isAbortOrTransientS3Error(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) return true;
  const msg = error instanceof Error ? error.message : String(error);
  return /\b(?:AbortError|TimeoutError|timed out|aborted|ECONNRESET|ETIMEDOUT|HTTP 5\d\d|HTTP 429|ServiceUnavailable|SlowDown|InternalError)\b/i.test(msg);
}

async function runWithConcurrency<T>(items: readonly T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
  if (items.length === 0) return;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let index = 0;
  let firstError: unknown = null;
  const runners = Array.from({ length: limit }, async () => {
    while (index < items.length && firstError === null) {
      const current = index++;
      try {
        await worker(items[current]!);
      } catch (error) {
        if (firstError === null) firstError = error;
        return;
      }
    }
  });
  await Promise.all(runners);
  if (firstError !== null) throw firstError;
}

export function stagingPrefixBase(roleId: string): string {
  return `staging/${roleId}:`;
}

function shellSingleQuote(value: string): string {
  if (/[\r\n\0]/.test(value)) throw new Error('Unsafe control character in bootstrap environment value');
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function sanitizeDiagnosticsLog(raw: string): string {
  return raw
    .replace(/\u0000/g, '')
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
    .replace(/\b(hmproj|hf|ghp|ghs|gho|ghu|ghr|github_pat|xox[baprs])_[A-Za-z0-9_-]{8,}\b/g, '$1_[REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9_-]{12,})\b/g, '[REDACTED]')
    .replace(/\b(A(?:KIA|SIA)[0-9A-Z]{16})\b/g, '[REDACTED]')
    .replace(/(AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|HIVEMIND_(?:OPERATOR|AGENT|WORKER)_TOKEN)\s*[:=]\s*[^\s'"\r\n]+/gi, '$1=[REDACTED]')
    .replace(/([?&](?:X-Amz-Security-Token|X-Amz-Signature|X-Amz-Credential)=)[^&\s'"\r\n]+/gi, '$1[REDACTED]');
}

function extractFirstErrorLine(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/(accessdenied|traceback|exception|fatal|error:|failed|command not found|no such file|permission denied|killed|oom|exit code [1-9])/i.test(trimmed)) {
      return trimmed.slice(0, 300);
    }
  }
  return null;
}

function renderUserDataWithHeader(script: string, lines: readonly string[]): string {
  const header = ['# --- HIVEMIND pinned job metadata (injected by Control Plane) ---', ...lines, '# --- end HIVEMIND metadata ---'].join('\n');
  if (script.startsWith('#!')) {
    const nl = script.indexOf('\n');
    return nl === -1 ? `${script}\n${header}\n` : `${script.slice(0, nl + 1)}${header}\n${script.slice(nl + 1)}`;
  }
  return `#!/bin/bash\n${header}\n${script}`;
}

export function composeComputeUserData(
  job: ComputeJob,
  envMeta: {
    artifactsBucket?: string;
    artifactsRegion?: string;
    stagingRoleId?: string;
    attempt?: number;
    checkpoint?: ComposeCheckpointUserDataInput;
  },
): string | undefined {
  if (job.compute.userDataScript === undefined) return undefined;
  const attempt = envMeta.attempt ?? job.instance?.attempt ?? (job.instanceHistory?.length ?? 0) + 1;
  const lines = [
    `export HIVEMIND_JOB_ID=${shellSingleQuote(job.id)}`,
    `export HIVEMIND_PROJECT_ID=${shellSingleQuote(job.projectId)}`,
    `export HIVEMIND_WORKLOAD_ID=${shellSingleQuote(job.workloadId)}`,
    `export HIVEMIND_WORKLOAD_KIND=${shellSingleQuote(job.workloadKind)}`,
    // Kept for training scripts migrated from Model Factory
    `export HIVEMIND_MODEL_ID=${shellSingleQuote(job.workloadId)}`,
    `export HIVEMIND_SPOT_ATTEMPT=${shellSingleQuote(String(attempt))}`,
  ];
  if (envMeta.stagingRoleId) {
    if (!STAGING_ROLE_ID.test(envMeta.stagingRoleId)) throw new Error('Invalid compute instance role ID');
    lines.push(
      `export HIVEMIND_JOB_ARTIFACT_PREFIX=${shellSingleQuote(job.compute.s3ArtifactPrefix)}`,
      `HIVEMIND_IMDS_TOKEN=$(curl -sS -m 5 -X PUT -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' http://169.254.169.254/latest/api/token)`,
      `HIVEMIND_INSTANCE_ID=$(curl -sS -m 5 -H "X-aws-ec2-metadata-token: $HIVEMIND_IMDS_TOKEN" http://169.254.169.254/latest/meta-data/instance-id)`,
      'unset HIVEMIND_IMDS_TOKEN',
      `case "$HIVEMIND_INSTANCE_ID" in i-[0-9a-f]*) ;; *) echo 'hivemind: instance id unavailable; stopping' >&2; shutdown -h now; exit 1 ;; esac`,
      `export HIVEMIND_ARTIFACT_PREFIX="${stagingPrefixBase(envMeta.stagingRoleId)}$HIVEMIND_INSTANCE_ID"`,
    );
  } else {
    lines.push(`export HIVEMIND_ARTIFACT_PREFIX=${shellSingleQuote(job.compute.s3ArtifactPrefix)}`);
  }
  lines.push('export HIVEMIND_CHECKPOINT_UPLOAD_PREFIX="${HIVEMIND_ARTIFACT_PREFIX}/checkpoints"');
  if (envMeta.artifactsBucket) {
    lines.push(`export HIVEMIND_ARTIFACTS_BUCKET=${shellSingleQuote(envMeta.artifactsBucket)}`);
  }
  if (envMeta.artifactsRegion) {
    lines.push(`export HIVEMIND_ARTIFACTS_REGION=${shellSingleQuote(envMeta.artifactsRegion)}`);
  }
  if (job.compute.inputs) {
    const manifestB64 = Buffer.from(JSON.stringify(job.compute.inputs), 'utf8').toString('base64');
    lines.push(`export HIVEMIND_INPUTS_PREFIX=${shellSingleQuote(job.compute.inputs.s3Prefix)}`);
    lines.push(`export HIVEMIND_INPUTS_DIGEST=${shellSingleQuote(job.compute.inputs.digest)}`);
    lines.push(`export HIVEMIND_INPUTS_MANIFEST_B64=${shellSingleQuote(manifestB64)}`);
  }
  const script = job.compute.userDataScript;
  if (envMeta.checkpoint) {
    const cp = envMeta.checkpoint;
    const expectedJobPrefix = `checkpoints/${job.id}/`;
    if (!cp.promoted.s3Prefix.startsWith(expectedJobPrefix)) {
      throw new Error(`Checkpoint prefix does not belong to job ${job.id}`);
    }
    lines.push(
      `export HIVEMIND_CHECKPOINT_RESUME='1'`,
      `export HIVEMIND_CHECKPOINT_ATTEMPT=${shellSingleQuote(String(cp.promoted.attempt))}`,
      `export HIVEMIND_CHECKPOINT_SEQUENCE=${shellSingleQuote(String(cp.promoted.sequence))}`,
      `export HIVEMIND_CHECKPOINT_PREFIX=${shellSingleQuote(cp.promoted.s3Prefix)}`,
      `export HIVEMIND_CHECKPOINT_DIGEST=${shellSingleQuote(cp.promoted.manifestDigest)}`,
    );
    if (cp.manifestS3Key) {
      lines.push(`export HIVEMIND_CHECKPOINT_MANIFEST_S3_KEY=${shellSingleQuote(cp.manifestS3Key)}`);
    }
    if (cp.manifestSha256) {
      lines.push(`export HIVEMIND_CHECKPOINT_MANIFEST_SHA256=${shellSingleQuote(cp.manifestSha256)}`);
    }
    if (cp.manifestUrl) {
      lines.push(`export HIVEMIND_CHECKPOINT_MANIFEST_URL=${shellSingleQuote(cp.manifestUrl)}`);
    }
    const inlineManifest = {
      version: 1 as const,
      jobId: job.id,
      attempt: cp.promoted.attempt,
      sourceInstanceId: cp.promoted.sourceInstanceId,
      sequence: cp.promoted.sequence,
      s3Bucket: cp.promoted.s3Bucket,
      s3Prefix: cp.promoted.s3Prefix,
      manifestDigest: cp.promoted.manifestDigest,
      files: cp.promoted.files,
      ...(cp.promoted.metadata ? { metadata: cp.promoted.metadata } : {}),
      recordedAt: cp.promoted.recordedAt,
      promotedAt: cp.promoted.promotedAt,
    };
    const inlineB64 = Buffer.from(JSON.stringify(inlineManifest), 'utf8').toString('base64');
    const inlineLine = `export HIVEMIND_CHECKPOINT_MANIFEST_B64=${shellSingleQuote(inlineB64)}`;
    const hasOffloadPointer = Boolean(cp.manifestUrl || cp.manifestS3Key);
    const candidateWithInline = renderUserDataWithHeader(script, [...lines, inlineLine]);
    if (
      inlineB64.length <= MAX_INLINE_CHECKPOINT_MANIFEST_B64_CHARS &&
      Buffer.byteLength(candidateWithInline, 'utf8') <= EC2_USER_DATA_MAX_BYTES
    ) {
      lines.push(inlineLine);
    } else if (!hasOffloadPointer) {
      throw new Error('Composed userDataScript with HIVEMIND metadata exceeds EC2 16384-byte limit');
    }
  }
  const combined = renderUserDataWithHeader(script, lines);
  if (Buffer.byteLength(combined, 'utf8') > EC2_USER_DATA_MAX_BYTES) {
    throw new Error('Composed userDataScript with HIVEMIND metadata exceeds EC2 16384-byte limit');
  }
  return combined;
}

const PUBLISH_TIMEOUT_MS = 30 * 60_000;

export class ComputeOrchestrator {
  private readonly publishing = new Set<string>();
  private readonly inFlightLaunches = new Set<string>();
  private readonly wakeIntervalMs: number;
  private readonly stagingPromotionTimeoutMs: number;
  private readonly stagingCopyConcurrency: number;
  private readonly checkpointUrlTtlSeconds: number;
  private readonly now: () => number;

  constructor(private readonly options: ComputeOrchestratorOptions) {
    this.wakeIntervalMs = options.wakeIntervalMs ?? 300_000;
    this.stagingPromotionTimeoutMs = Math.max(1_000, options.stagingPromotionTimeoutMs ?? DEFAULT_STAGING_PROMOTION_TIMEOUT_MS);
    this.stagingCopyConcurrency = Math.max(1, Math.min(8, Math.trunc(options.stagingCopyConcurrency ?? DEFAULT_STAGING_COPY_CONCURRENCY)));
    this.checkpointUrlTtlSeconds = Math.max(
      60,
      Math.min(3_600, Math.trunc(options.checkpointUrlTtlSeconds ?? DEFAULT_CHECKPOINT_URL_TTL_SECONDS)),
    );
    this.now = options.now ?? Date.now;
  }

  private resolveApprovedInstanceProfileArn(requested?: string): string | undefined {
    const allowed = new Set<string>([
      ...(this.options.allowedInstanceProfileArns ?? []),
      ...(this.options.defaultInstanceProfileArn ? [this.options.defaultInstanceProfileArn] : []),
    ]);
    if (requested) {
      if (allowed.size === 0 || !allowed.has(requested)) {
        throw new Error(`Requested instanceProfileArn is not in Control Plane allowlist: ${requested}`);
      }
      return requested;
    }
    return this.options.defaultInstanceProfileArn;
  }

  private reportPlacementAttempt(attempt: PlacementAttemptRecord): void {
    if (!this.options.onPlacementAttempt) return;
    try {
      this.options.onPlacementAttempt({
        ...attempt,
        ...(attempt.detail !== undefined ? { detail: attempt.detail.slice(0, 600) } : {}),
      });
    } catch {
      // Audit sink failure never changes launch result.
    }
  }

  private async verifyInputManifestInS3(
    manifest: ComputeInputSpec,
    label: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const { s3Prefix, files } = manifest;
    for (const file of files) {
      const key = `${s3Prefix}/${file.path}`;
      if (file.sizeBytes <= MAX_INLINE_INPUT_VERIFY_BYTES) {
        const bytes = await this.options.s3.getObject(key, file.sha256, signal);
        if (bytes.byteLength !== file.sizeBytes) {
          throw new Error(`Pinned ${label} size mismatch for ${key}: expected ${file.sizeBytes}, got ${bytes.byteLength}`);
        }
      } else if (this.options.s3.headObject) {
        const head = await this.options.s3.headObject(key, signal);
        if (head.contentLength !== file.sizeBytes) {
          throw new Error(`Pinned ${label} size mismatch for ${key}: expected ${file.sizeBytes}, got ${head.contentLength}`);
        }
      }
    }
  }

  private async verifyPinnedInputsInS3(job: ComputeJob, signal?: AbortSignal): Promise<void> {
    if (job.compute.inputs) {
      await this.verifyInputManifestInS3(job.compute.inputs, 'input', signal);
    }
    if (job.compute.verifierInputs) {
      await this.verifyInputManifestInS3(job.compute.verifierInputs, 'verifier input', signal);
    }
  }

  /** Regions the registry can launch in (it has subnets there). Used when a job names no candidate regions. */
  defaultCandidateRegions(): string[] {
    return Object.entries(this.options.regionNetworks ?? {})
      .filter(([, defaults]) => (defaults.subnetIds?.length ?? 0) > 0)
      .map(([region]) => region);
  }

  async planPlacement(job: ComputeJob, signal?: AbortSignal): Promise<ComputePlacementPlan> {
    const feed = this.options.spotFeed;
    const [snapshot, live] = await Promise.all([
      feed ? feed.getSnapshot(signal).catch(() => null) : Promise.resolve(null),
      this.liveScores(job, signal),
    ]);
    return planComputePlacement(snapshot, job.compute, this.now(), feed?.feedUrl ?? null, live);
  }

  private async liveScores(job: ComputeJob, signal?: AbortSignal): Promise<LivePlacementScores | null> {
    const ec2 = this.options.ec2;
    if (!ec2.getSpotPlacementScores) return null;
    const query = {
      endpointRegion: job.compute.region,
      instanceType: job.compute.instanceType,
      regions: computeCandidateRegions(job.compute).slice(0, 10),
    };
    const at = new Date(this.now()).toISOString();
    const [regional, perAz] = await Promise.all([
      ec2.getSpotPlacementScores({ ...query, singleAvailabilityZone: false }, signal).catch(() => []),
      ec2.getSpotPlacementScores({ ...query, singleAvailabilityZone: true }, signal).catch(() => []),
    ]);
    const scores = [...regional, ...perAz];
    return scores.length ? { at, scores } : null;
  }

  async planAtRegistration(job: ComputeJob, signal?: AbortSignal): Promise<ComputeJob> {
    try {
      return await this.options.store.recordPlacementPlan(job.id, await this.planPlacement(job, signal));
    } catch {
      return job;
    }
  }

  private async resolveProjectBudget(jobId: string): Promise<ComputeApprovalBudgetContext> {
    if (!this.options.projects) return {};
    const job = await this.options.store.get(jobId);
    if (!job.projectId || job.projectId === DEFAULT_PROJECT_ID) return {};
    const project = await this.options.projects.find(job.projectId);
    if (!project) return {};
    return {
      projectBudgetCapMicros: project.budget.computeBudgetCapMicros,
      maxSingleJobCostMicros: project.budget.maxSingleJobCostMicros,
    };
  }

  private async resolveAutoPublishPrefixes(job: ComputeJob): Promise<string[] | undefined> {
    if (!this.options.projects || job.projectId === DEFAULT_PROJECT_ID) return undefined;
    return this.options.projects.autoPublishPrefixesFor(job.projectId);
  }

  async approveAndLaunch(
    jobId: string,
    approvalFingerprint: string,
    reason: string,
    signal?: AbortSignal,
    budgetContext?: ComputeApprovalBudgetContext,
  ): Promise<ComputeJob> {
    const effectiveBudget = budgetContext ?? (await this.resolveProjectBudget(jobId));
    let approved: ComputeJob;
    try {
      const approval = await this.options.store.approveLaunchOnce(jobId, approvalFingerprint, reason, effectiveBudget);
      // The first caller launches. A repeated or concurrent approval only reads the job's current state.
      if (approval.alreadyApproved) return approval.job;
      approved = approval.job;
    } catch (error) {
      if (error instanceof Error && /cost cap exceeded|budget cap exceeded/i.test(error.message)) {
        await this.options.notify?.(
          'budget_exhausted',
          'HIVEMIND Compute budget cap reached',
          `Launch approval for ${jobId} was refused: ${error.message.slice(0, 500)}`,
        );
      }
      throw error;
    }

    return await this.launchJobInstance(approved, {
      attempt: 1,
      lifetimeMs: approved.compute.maxLifetimeMs,
      signal,
    });
  }

  private async prepareCheckpointDelivery(
    job: ComputeJob,
    checkpoint: ComputePromotedCheckpoint,
    nextAttempt: number,
    signal?: AbortSignal,
  ): Promise<ComposeCheckpointUserDataInput> {
    const expectedJobPrefix = `checkpoints/${job.id}/`;
    if (!checkpoint.s3Prefix.startsWith(expectedJobPrefix)) {
      throw new Error(`Refusing to deliver checkpoint outside job scope (${job.id})`);
    }
    let earliestExpiresAt: string | undefined;
    const filesWithUrls: ComputeCheckpointResumeDelivery['files'] = await Promise.all(
      checkpoint.files.map(async (file) => {
        if (!this.options.s3.presignGetObject) return { ...file };
        const signed = await this.options.s3.presignGetObject(
          `${checkpoint.s3Prefix}/${file.path}`,
          this.checkpointUrlTtlSeconds,
        );
        if (!earliestExpiresAt || signed.expiresAt < earliestExpiresAt) {
          earliestExpiresAt = signed.expiresAt;
        }
        return { ...file, downloadUrl: signed.url };
      }),
    );
    const delivery: ComputeCheckpointResumeDelivery = {
      version: 1,
      jobId: job.id,
      attempt: checkpoint.attempt,
      sourceInstanceId: checkpoint.sourceInstanceId,
      sequence: checkpoint.sequence,
      s3Bucket: checkpoint.s3Bucket,
      s3Prefix: checkpoint.s3Prefix,
      manifestDigest: checkpoint.manifestDigest,
      files: filesWithUrls,
      ...(checkpoint.metadata ? { metadata: checkpoint.metadata } : {}),
      recordedAt: checkpoint.recordedAt,
      promotedAt: checkpoint.promotedAt,
      ...(earliestExpiresAt ? { expiresAt: earliestExpiresAt } : {}),
    };
    const manifestBytes = new TextEncoder().encode(JSON.stringify(delivery, null, 2));
    const manifestSha256 = createHash('sha256').update(manifestBytes).digest('hex');
    const manifestS3Key = `checkpoints/${job.id}/resume-attempt-${nextAttempt}.json`;
    await this.options.s3.putObject(manifestS3Key, manifestBytes, 'application/json', signal);
    const signedManifest = this.options.s3.presignGetObject
      ? await this.options.s3.presignGetObject(manifestS3Key, this.checkpointUrlTtlSeconds)
      : undefined;
    return {
      promoted: checkpoint,
      manifestS3Key,
      manifestSha256,
      ...(signedManifest ? { manifestUrl: signedManifest.url } : {}),
    };
  }

  private async relaunchReplacementInstance(
    job: ComputeJob,
    options: { attempt: number; remainingLifetimeMs: number; signal?: AbortSignal },
  ): Promise<ComputeJob> {
    if (this.inFlightLaunches.has(job.id)) {
      return job;
    }
    this.inFlightLaunches.add(job.id);
    try {
      let checkpointDelivery: ComposeCheckpointUserDataInput | undefined;
      if (job.latestCheckpoint) {
        try {
          checkpointDelivery = await this.prepareCheckpointDelivery(
            job,
            job.latestCheckpoint,
            options.attempt,
            options.signal,
          );
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          return await this.options.store.fail(job.id, `Checkpoint resume delivery preparation failed: ${msg}`);
        }
      }
      return await this.launchJobInstance(job, {
        attempt: options.attempt,
        lifetimeMs: options.remainingLifetimeMs,
        ...(checkpointDelivery ? { checkpoint: checkpointDelivery } : {}),
        signal: options.signal,
      });
    } finally {
      this.inFlightLaunches.delete(job.id);
    }
  }

  private async launchJobInstance(
    approved: ComputeJob,
    options: {
      attempt: number;
      lifetimeMs: number;
      checkpoint?: ComposeCheckpointUserDataInput;
      signal?: AbortSignal;
    },
  ): Promise<ComputeJob> {
    const { attempt, lifetimeMs, checkpoint, signal } = options;
    let plan = await this.planPlacement(approved, signal);
    if (plan.status !== 'ranked' && approved.placementPlan?.status === 'ranked') {
      plan = approved.placementPlan;
    } else {
      try {
        await this.options.store.recordPlacementPlan(approved.id, plan);
      } catch {
        // Audit only.
      }
    }
    const targetsOf = (ranked: ComputePlacementPlan): { region: string; azIds: string[] }[] =>
      ranked.regions.map((entry) => ({
        region: entry.region,
        azIds:
          entry.region === approved.compute.region && approved.compute.availabilityZoneId
            ? [approved.compute.availabilityZoneId]
            : entry.azs.map((az) => az.azId),
      }));
    const instanceTypes = [approved.compute.instanceType, ...(approved.compute.fallbackInstanceTypes ?? [])];

    const nowMs = this.now();
    const expiresAtIso = new Date(nowMs + lifetimeMs).toISOString();
    const nextWakeAt = new Date(nowMs + Math.min(this.wakeIntervalMs, lifetimeMs)).toISOString();

    try {
      const instanceProfileArn = this.resolveApprovedInstanceProfileArn(approved.compute.instanceProfileArn);
      await this.verifyPinnedInputsInS3(approved, signal);
      const userDataScript = composeComputeUserData(approved, {
        artifactsBucket: this.options.artifactsBucket,
        artifactsRegion: this.options.artifactsRegion,
        ...(this.options.trainingRoleId ? { stagingRoleId: this.options.trainingRoleId } : {}),
        attempt,
        ...(checkpoint ? { checkpoint } : {}),
      });

      const extraTags: Record<string, string> = {
        'hivemind:artifact-prefix': approved.compute.s3ArtifactPrefix,
        'hivemind:workload-kind': approved.workloadKind,
        'hivemind:spot-attempt': String(attempt),
        ...(checkpoint ? { 'hivemind:checkpoint-digest': checkpoint.promoted.manifestDigest } : {}),
        ...(this.options.artifactsBucket ? { 'hivemind:artifact-bucket': this.options.artifactsBucket } : {}),
        ...(this.options.artifactsRegion ? { 'hivemind:artifact-region': this.options.artifactsRegion } : {}),
        ...(approved.compute.inputs
          ? {
              'hivemind:inputs-prefix': approved.compute.inputs.s3Prefix,
              'hivemind:inputs-digest': approved.compute.inputs.digest,
            }
          : {}),
      };

      const attemptErrors: string[] = [];
      const quotaRegions = new Set<string>();
      for (const instanceType of instanceTypes) {
        // Each fallback type gets its own ranking; its scores differ from the first type's.
        const typePlan =
          instanceType === approved.compute.instanceType
            ? plan
            : await this.planPlacement({ ...approved, compute: { ...approved.compute, instanceType } }, signal).catch(() => plan);
        const typeLabel = instanceTypes.length > 1 ? `${instanceType} ` : '';
        for (const target of targetsOf(typePlan)) {
          const override = approved.compute.regionOverrides?.[target.region];
          const defaults = this.options.regionNetworks?.[target.region];
          const isPrimaryRegion = target.region === approved.compute.region;
          // The job owns its image: its per-region AMI, then its own AMI in its own region, then its SSM
          // parameter resolved in this region. The registry default is used only when the job names none.
          const jobAmiParameter = approved.compute.amiSsmParameter;
          let amiId = override?.amiId ?? (isPrimaryRegion ? approved.compute.amiId : undefined);
          const jobNamedAmi = amiId !== undefined || jobAmiParameter !== undefined;
          if (!jobNamedAmi) amiId = defaults?.amiId;
          const lookupParameter = amiId ? undefined : jobAmiParameter ?? defaults?.amiSsmParameter;
          if (!amiId && jobAmiParameter && !this.options.amiResolver) {
            attemptErrors.push(`${typeLabel}${target.region}: AMI lookup failed: no AMI resolver is configured`);
            continue;
          }
          if (!amiId && lookupParameter && this.options.amiResolver) {
            try {
              amiId = await this.options.amiResolver.resolveAmiId(target.region, lookupParameter, signal);
            } catch (resolveError) {
              const msg = resolveError instanceof Error ? resolveError.message : String(resolveError);
              attemptErrors.push(`${typeLabel}${target.region}: AMI lookup failed: ${msg}`);
              this.reportPlacementAttempt({
                jobId: approved.id,
                region: target.region,
                outcome: 'ami_lookup_failed',
                detail: msg,
              });
              continue;
            }
          }
          amiId ??= approved.compute.amiId;
          const securityGroupIds =
            override?.securityGroupIds ??
            (isPrimaryRegion ? approved.compute.securityGroupIds : undefined) ??
            defaults?.securityGroupIds ??
            approved.compute.securityGroupIds;
          const candidateSubnets: (string | undefined)[] =
            override?.subnetIds?.length
              ? override.subnetIds
              : isPrimaryRegion && approved.compute.subnetId
                ? [approved.compute.subnetId]
                : defaults?.subnetIds?.length
                  ? defaults.subnetIds
                  : approved.compute.subnetId
                    ? [approved.compute.subnetId]
                    : [undefined];

          let orderedSubnets = candidateSubnets;
          const listedSubnets = candidateSubnets.filter((id): id is string => id !== undefined);
          if (listedSubnets.length > 1 && target.azIds.length > 0 && this.options.ec2.describeSubnetAzIds) {
            try {
              const subnetAzIds = await this.options.ec2.describeSubnetAzIds(target.region, listedSubnets, signal);
              orderedSubnets = orderSubnetsByPlannedAzs(listedSubnets, subnetAzIds, target.azIds);
            } catch {
              // Keep listed order.
            }
          }

          let registryAmiTried = false;
          for (let subnetIndex = 0; subnetIndex < orderedSubnets.length; subnetIndex += 1) {
            const subnetId = orderedSubnets[subnetIndex];
            // The deadline is checked between launch requests, never during one: a launch request that is cut
            // off may still have started an instance.
            if (signal?.aborted) {
              throw new Error(`launch deadline reached after ${attemptErrors.length} placement attempt(s), no instance was started: ${attemptErrors.join(' | ')}`);
            }
            let launched: LaunchedSpotInstance;
            try {
              launched = await this.options.ec2.launchSpotInstance(
                {
                  jobId: approved.id,
                  projectId: approved.projectId,
                  workloadId: approved.workloadId,
                  modelId: approved.workloadId,
                  region: target.region,
                  ...(!subnetId && target.azIds[0] ? { availabilityZoneId: target.azIds[0] } : {}),
                  instanceType,
                  amiId,
                  maxHourlyPriceUsd: approved.compute.maxHourlyPriceUsd,
                  expiresAtIso,
                  ...(subnetId ? { subnetId } : {}),
                  ...(securityGroupIds ? { securityGroupIds } : {}),
                  ...(instanceProfileArn ? { instanceProfileArn } : {}),
                  ...(userDataScript !== undefined ? { userDataScript } : {}),
                  ...(approved.compute.rootVolumeGb !== undefined ? { rootVolumeGb: approved.compute.rootVolumeGb } : {}),
                  extraTags,
                },
                signal,
              );

              this.reportPlacementAttempt({
                jobId: approved.id,
                region: launched.region,
                ...(subnetId ? { subnetId } : {}),
                amiId: launched.amiId,
                outcome: 'launched',
              });
            } catch (attemptError) {
              const msg = attemptError instanceof Error ? attemptError.message : String(attemptError);
              const code = /\(([A-Za-z.]+)\)/.exec(msg)?.[1] ?? msg.slice(0, 80);
              attemptErrors.push(`${typeLabel}${target.region}${subnetId ? `/${subnetId}` : ''}: ${code}`);
              if (/InvalidAMIID/i.test(msg)) {
                // An AMI ID belongs to one region. A job that names another region's AMI gets the registry's
                // AMI for this region; without one, this region is skipped and the next one is tried.
                this.reportPlacementAttempt({
                  jobId: approved.id,
                  region: target.region,
                  ...(subnetId ? { subnetId } : {}),
                  amiId,
                  outcome: 'ami_not_in_region',
                  detail: msg,
                });
                let registryAmi: string | undefined;
                // A job that named this region's image itself does not get the registry image in its place.
                const jobNamedHere = override?.amiId !== undefined || (!isPrimaryRegion && jobAmiParameter !== undefined);
                if (!registryAmiTried && !jobNamedHere) {
                  registryAmiTried = true;
                  registryAmi = defaults?.amiId;
                  if (!registryAmi && defaults?.amiSsmParameter && this.options.amiResolver) {
                    registryAmi = await this.options.amiResolver.resolveAmiId(target.region, defaults.amiSsmParameter, signal).catch(() => undefined);
                  }
                }
                if (registryAmi && registryAmi !== amiId) {
                  amiId = registryAmi;
                  subnetIndex -= 1;
                  continue;
                }
                break;
              }
              const quotaExceeded = /MaxSpotInstanceCountExceeded/i.test(msg);
              const failover = quotaExceeded || /InsufficientInstanceCapacity|SpotMaxPriceTooLow|Unsupported/i.test(msg);
              this.reportPlacementAttempt({
                jobId: approved.id,
                region: target.region,
                ...(subnetId ? { subnetId } : {}),
                amiId,
                outcome: quotaExceeded ? 'quota_exceeded' : failover ? 'capacity_failover' : 'fatal',
                detail: msg,
              });
              if (!failover) {
                throw attemptError;
              }
              if (quotaExceeded) {
                // The Spot vCPU quota covers the whole region, so its other subnets would be refused too.
                quotaRegions.add(target.region);
                break;
              }
              continue;
            }
            return await this.recordLaunchedOrTerminate(approved.id, launched, { attempt, expiresAt: expiresAtIso, nextWakeAt });
          }
        }
      }
      const quotaNote = [...quotaRegions].join(', ');
      if (quotaRegions.size > 0 && attemptErrors.every((entry) => /MaxSpotInstanceCountExceeded/i.test(entry))) {
        throw new Error(`Spot vCPU quota exceeded for ${instanceTypes.join(', ')} in ${quotaNote}: ${attemptErrors.join(' | ')}`);
      }
      throw new Error(`No Spot capacity for ${instanceTypes.join(', ')}${quotaNote ? ` (Spot vCPU quota exceeded in ${quotaNote})` : ''} in ${attemptErrors.length} placement attempt(s): ${attemptErrors.join(' | ')}`);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const latest = await this.options.store.get(approved.id);
      // Cancelled meanwhile, or launched by another Control Plane during a deployment: keep that state.
      if (latest.status !== 'queued') return latest;
      return await this.options.store.fail(
        approved.id,
        `EC2 Spot launch failed: ${msg}`,
        undefined,
        error instanceof Ec2LaunchOutcomeUnknownError ? expiresAtIso : undefined,
      );
    }
  }

  /** Terminates an instance no job will follow. When that fails, the job names the instance for the operator. */
  private async terminateUnowned(jobId: string, region: string, instanceId: string): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await this.options.ec2.terminateInstance(region, instanceId, AbortSignal.timeout(5_000));
        return;
      } catch (error) {
        if (attempt < 3) {
          await new Promise((resolve) => { setTimeout(resolve, 200 * attempt); });
          continue;
        }
        const detail = error instanceof Error ? error.message : String(error);
        const message = `Instance ${instanceId} in ${region} may still be running: it could not be terminated (${detail.slice(0, 300)})`;
        console.error(JSON.stringify({ event: 'hivemind.compute.unowned_instance', jobId, region, instanceId, message }));
        await this.options.store.recordDiagnostic(jobId, message).catch(() => undefined);
        throw new DomainError(message, 502);
      }
    }
  }

  /** An instance the job cannot own (for example, the job was cancelled during the launch) must not keep running. */
  private async recordLaunchedOrTerminate(
    jobId: string,
    launched: LaunchedSpotInstance,
    details: { attempt: number; expiresAt: string; nextWakeAt: string },
  ): Promise<ComputeJob> {
    const { region, availabilityZone, instanceId, instanceType, amiId } = launched;
    try {
      return await this.options.store.recordInstanceLaunched(jobId, {
        region,
        availabilityZone,
        instanceId,
        instanceType,
        amiId,
        ...details,
      });
    } catch (recordError) {
      // The record may have been saved although its answer was lost.
      const latest = await this.options.store.get(jobId).catch(() => null);
      if (latest?.instance?.instanceId === instanceId) return latest;
      const reason = recordError instanceof Error ? recordError.message : String(recordError);
      await this.terminateUnowned(jobId, region, instanceId);
      throw new Error(`instance ${instanceId} in ${region} was started but not recorded, so it was terminated: ${reason}`);
    }
  }

  private async readReceiptAt(prefix: string, signal?: AbortSignal): Promise<S3ReceiptLoadResult> {
    try {
      const raw = await this.options.s3.getObject(`${prefix}/receipt.json`, undefined, signal);
      const parsed = JSON.parse(Buffer.from(raw).toString('utf8')) as ComputeArtifactReceipt;
      if (this.options.s3.headObject && Array.isArray(parsed.files)) {
        await runWithConcurrency(parsed.files, this.stagingCopyConcurrency, async (file) => {
          const objKey = `${prefix}/${file.path}`;
          const head = await this.options.s3.headObject!(objKey, signal);
          if (head.contentLength !== file.sizeBytes) {
            throw new Error(`Artifact size mismatch for ${objKey}: expected ${file.sizeBytes}, got ${head.contentLength}`);
          }
        });
      }
      return { status: 'loaded', receipt: parsed };
    } catch (error) {
      if (isAbortOrTransientS3Error(error, signal)) {
        const message = error instanceof Error ? error.message : String(error);
        return { status: 'deferred', reason: `S3 receipt check interrupted at ${prefix}: ${message}` };
      }
      return { status: 'absent' };
    }
  }

  /**
   * Loads an artifact receipt from the approved job prefix or promotes a verified receipt from the
   * instance staging folder (`staging/<roleId>:<instanceId>`).
   *
   * Distinguishes `absent` (no valid receipt exists) from `deferred` (a valid staged receipt exists or
   * S3 lookup was aborted/timed out transiently) so multi-GB CopyObject timeouts never falsely fail a
   * completed job as "without S3 artifact receipt" (#26). Already-copied files of matching size are skipped
   * on retry, and copies run with bounded parallelism (`stagingCopyConcurrency`).
   */
  private async tryLoadS3Receipt(job: ComputeJob, signal?: AbortSignal): Promise<S3ReceiptLoadResult> {
    const direct = await this.readReceiptAt(job.compute.s3ArtifactPrefix, signal);
    if (direct.status === 'loaded' || direct.status === 'deferred') return direct;
    const roleId = this.options.trainingRoleId;
    if (!roleId || !job.instance || !this.options.s3.copyObject) return { status: 'absent' };
    const staging = `${stagingPrefixBase(roleId)}${job.instance.instanceId}`;
    const stagedResult = await this.readReceiptAt(staging, signal);
    if (stagedResult.status !== 'loaded') return stagedResult;
    const staged = stagedResult.receipt;
    if (staged.s3Prefix !== staging || staged.jobId !== job.id || !Array.isArray(staged.files)) {
      return { status: 'absent' };
    }
    const promotionTimeout = AbortSignal.timeout(this.stagingPromotionTimeoutMs);
    const copySignal = signal ? AbortSignal.any([signal, promotionTimeout]) : promotionTimeout;
    try {
      await runWithConcurrency(staged.files, this.stagingCopyConcurrency, async (file) => {
        const dst = `${job.compute.s3ArtifactPrefix}/${file.path}`;
        if (this.options.s3.headObject) {
          try {
            const existing = await this.options.s3.headObject(dst, copySignal);
            if (existing.contentLength === file.sizeBytes) {
              return;
            }
          } catch (headError) {
            if (isAbortOrTransientS3Error(headError, copySignal)) throw headError;
            // Destination object does not exist yet; proceed to copy.
          }
        }
        await this.options.s3.copyObject!(`${staging}/${file.path}`, dst, copySignal);
      });
      const promoted: ComputeArtifactReceipt = { ...staged, s3Prefix: job.compute.s3ArtifactPrefix };
      await this.options.s3.putObject(
        `${job.compute.s3ArtifactPrefix}/receipt.json`,
        new TextEncoder().encode(JSON.stringify(promoted, null, 2)),
        'application/json',
        copySignal,
      );
      return { status: 'loaded', receipt: promoted };
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 300);
      console.error(JSON.stringify({
        event: 'hivemind.compute_staging_copy.error',
        jobId: job.id,
        stagedFiles: staged.files.length,
        aborted: copySignal.aborted,
        message,
      }));
      return { status: 'deferred', reason: message };
    }
  }

  /**
   * Verifies and promotes a completed Spot checkpoint from the interrupted instance's staging
   * checkpoint folder (`staging/<roleId>:<instanceId>/checkpoints`) into the Control-Plane-owned
   * per-job prefix (`checkpoints/<jobId>/attempt-<n>`).
   */
  private async tryPromoteS3Checkpoint(job: ComputeJob, signal?: AbortSignal): Promise<S3CheckpointPromoteResult> {
    if (!job.instance) return { status: 'absent' };
    const currentAttempt = job.instance.attempt ?? (job.instanceHistory?.length ?? 0) + 1;
    const sourcePrefix = this.options.trainingRoleId
      ? `${stagingPrefixBase(this.options.trainingRoleId)}${job.instance.instanceId}/checkpoints`
      : `${job.compute.s3ArtifactPrefix}/checkpoints`;

    let receipt: ReturnType<typeof validateComputeCheckpointReceipt>;
    try {
      const raw = await this.options.s3.getObject(`${sourcePrefix}/checkpoint-receipt.json`, undefined, signal);
      const parsed: unknown = JSON.parse(Buffer.from(raw).toString('utf8'));
      receipt = validateComputeCheckpointReceipt(parsed, job.id, sourcePrefix);
      if (job.latestCheckpoint && receipt.sequence <= job.latestCheckpoint.sequence) {
        return { status: 'absent' };
      }
      if (this.options.s3.headObject) {
        await runWithConcurrency(receipt.files, this.stagingCopyConcurrency, async (file) => {
          const objKey = `${sourcePrefix}/${file.path}`;
          const head = await this.options.s3.headObject!(objKey, signal);
          if (head.contentLength !== file.sizeBytes) {
            throw new Error(`Checkpoint size mismatch for ${objKey}: expected ${file.sizeBytes}, got ${head.contentLength}`);
          }
        });
      }
    } catch (error) {
      if (isAbortOrTransientS3Error(error, signal)) {
        const message = error instanceof Error ? error.message : String(error);
        return { status: 'deferred', reason: `S3 checkpoint lookup interrupted at ${sourcePrefix}: ${message}` };
      }
      return { status: 'absent' };
    }

    const targetPrefix = computeCheckpointPrefix(job.id, currentAttempt);
    const promotionTimeout = AbortSignal.timeout(this.stagingPromotionTimeoutMs);
    const copySignal = signal ? AbortSignal.any([signal, promotionTimeout]) : promotionTimeout;
    try {
      await runWithConcurrency(receipt.files, this.stagingCopyConcurrency, async (file) => {
        const src = `${sourcePrefix}/${file.path}`;
        const dst = `${targetPrefix}/${file.path}`;
        if (this.options.s3.headObject) {
          try {
            const existing = await this.options.s3.headObject(dst, copySignal);
            if (existing.contentLength === file.sizeBytes) {
              return;
            }
          } catch (headError) {
            if (isAbortOrTransientS3Error(headError, copySignal)) throw headError;
          }
        }
        if (this.options.s3.copyObject) {
          await this.options.s3.copyObject(src, dst, copySignal);
        } else {
          const bytes = await this.options.s3.getObject(src, file.sha256, copySignal);
          if (bytes.byteLength !== file.sizeBytes) {
            throw new Error(`Checkpoint size mismatch for ${src}: expected ${file.sizeBytes}, got ${bytes.byteLength}`);
          }
          await this.options.s3.putObject(dst, bytes, 'application/octet-stream', copySignal);
        }
      });

      const promotedAt = new Date(this.now()).toISOString();
      const promotedReceipt = {
        ...receipt,
        attempt: currentAttempt,
        instanceId: job.instance.instanceId,
        s3Prefix: targetPrefix,
      };
      await this.options.s3.putObject(
        `${targetPrefix}/checkpoint-receipt.json`,
        new TextEncoder().encode(JSON.stringify(promotedReceipt, null, 2)),
        'application/json',
        copySignal,
      );
      return {
        status: 'promoted',
        checkpoint: {
          attempt: currentAttempt,
          sourceInstanceId: job.instance.instanceId,
          sequence: receipt.sequence,
          s3Bucket: receipt.s3Bucket,
          s3Prefix: targetPrefix,
          manifestDigest: receipt.manifestDigest,
          files: receipt.files,
          ...(receipt.metadata ? { metadata: receipt.metadata } : {}),
          recordedAt: receipt.recordedAt,
          promotedAt,
        },
      };
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 300);
      console.error(JSON.stringify({
        event: 'hivemind.compute_checkpoint_promote.error',
        jobId: job.id,
        attempt: currentAttempt,
        checkpointFiles: receipt.files.length,
        aborted: copySignal.aborted,
        message,
      }));
      return { status: 'deferred', reason: message };
    }
  }

  async wakeJob(jobId: string, signal?: AbortSignal): Promise<ComputeJob> {
    let job = await this.options.store.get(jobId);
    if (job.status === 'queued' && (job.spotRetryCount ?? 0) > 0 && !job.instance) {
      const budgets = computeRemainingSpotBudgets(job);
      if (budgets.remainingLifetimeMs < MIN_REPLACEMENT_LIFETIME_MS) {
        return await this.options.store.fail(
          job.id,
          `EC2 Spot replacement skipped: remaining maxLifetimeMs (${budgets.remainingLifetimeMs}ms) is below minimum (${MIN_REPLACEMENT_LIFETIME_MS}ms)`,
        );
      }
      if (budgets.remainingCostMicros < budgets.minReplacementCostMicros) {
        return await this.options.store.fail(
          job.id,
          `EC2 Spot replacement skipped: remaining budget (${budgets.remainingCostMicros} micros) is below minimum replacement cost (${budgets.minReplacementCostMicros} micros)`,
        );
      }
      return await this.relaunchReplacementInstance(job, {
        attempt: (job.instanceHistory?.length ?? 0) + 1,
        remainingLifetimeMs: budgets.remainingLifetimeMs,
        signal,
      });
    }
    const needsWake = job.status === 'running';
    const needsSettlementWake = Boolean(job.instance && job.cost.settledMicros === null);
    if (!job.instance || (!needsWake && !needsSettlementWake)) {
      return job;
    }

    const nowMs = this.now();
    const expiresAtMs = Date.parse(job.instance.expiresAt);
    let described: Awaited<ReturnType<Ec2SpotTrainerPort['describeInstance']>>;
    let vanished = false;
    try {
      described = await this.options.ec2.describeInstance(job.instance.region, job.instance.instanceId, signal);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/not found|InvalidInstanceID\.NotFound/i.test(message)) throw error;
      vanished = true;
      described = {
        region: job.instance.region,
        instanceId: job.instance.instanceId,
        state: 'terminated',
        availabilityZone: job.instance.availabilityZone ?? null,
        launchTime: null,
        stateReason: 'EC2 no longer lists the instance',
        tags: {},
      };
    }

    let effectiveState = described.state;
    let forcedReason: string | undefined;

    if (nowMs >= expiresAtMs && (effectiveState === 'pending' || effectiveState === 'running' || effectiveState === 'stopping' || effectiveState === 'stopped')) {
      forcedReason = `TTL Guard forced termination: exceeded maxLifetimeMs (${job.instance.expiresAt})`;
      const terminated = await this.options.ec2.terminateInstance(job.instance.region, job.instance.instanceId, signal);
      effectiveState = terminated.state;
    }

    const isEnded = effectiveState === 'terminated' || effectiveState === 'shutting-down' || effectiveState === 'stopped';
    const nextWakeAt = isEnded ? null : new Date(Math.min(nowMs + this.wakeIntervalMs, expiresAtMs)).toISOString();

    const launchedMs = Date.parse(job.instance.launchedAt);
    const reportedMs = described.stateTransitionTime ? Date.parse(described.stateTransitionTime) : Number.NaN;
    const knownEndMs = isEnded && !forcedReason && !vanished && reportedMs >= launchedMs && reportedMs <= nowMs ? reportedMs : null;

    job = await this.options.store.recordWakeUpdate(job.id, {
      state: effectiveState,
      nextWakeAt,
      ...(knownEndMs !== null ? { endedAt: new Date(knownEndMs).toISOString() } : {}),
      ...(forcedReason ? { forcedTerminationReason: forcedReason, diagnostic: forcedReason } : {}),
    });

    let receiptResult: S3ReceiptLoadResult = { status: 'absent' };
    if (!job.receipt) {
      receiptResult = await this.tryLoadS3Receipt(job, signal);
      if (receiptResult.status === 'loaded') {
        job = await this.options.store.recordArtifactReceipt(job.id, receiptResult.receipt);
      }
    }

    const eligibleSpotInterruption =
      isEnded &&
      !job.receipt &&
      job.status === 'running' &&
      job.cost.settledMicros === null &&
      !forcedReason &&
      !job.instance?.forcedTerminationReason &&
      receiptResult.status === 'absent' &&
      isSpotInterruptionTermination(described) &&
      (job.compute.maxSpotRetries ?? 0) > 0;

    if (eligibleSpotInterruption) {
      const cpResult = await this.tryPromoteS3Checkpoint(job, signal);
      if (cpResult.status === 'deferred') {
        const priorDefers = job.diagnostics.filter((d) => d.startsWith('Spot checkpoint promotion deferred')).length;
        if (priorDefers < MAX_STAGING_PROMOTION_DEFERS) {
          const retryAt = new Date(nowMs + Math.min(this.wakeIntervalMs, STAGING_DEFER_RETRY_MS)).toISOString();
          return await this.options.store.recordWakeUpdate(job.id, {
            state: effectiveState,
            nextWakeAt: retryAt,
            diagnostic: `Spot checkpoint promotion deferred (attempt ${priorDefers + 1}/${MAX_STAGING_PROMOTION_DEFERS}, will retry): ${cpResult.reason.slice(0, 300)}`,
          });
        }
        const endedMs = vanished ? Math.min(nowMs, expiresAtMs) : (knownEndMs ?? nowMs);
        const settlement = calculateActualCostMicros(job, endedMs);
        job = await this.options.store.settleCost(job.id, settlement);
        return await this.options.store.fail(
          job.id,
          `Spot checkpoint promotion failed after ${MAX_STAGING_PROMOTION_DEFERS} attempts: ${cpResult.reason.slice(0, 300)}`,
        );
      }

      const endedMs = vanished ? Math.min(nowMs, expiresAtMs) : (knownEndMs ?? nowMs);
      const singleSettlement = calculateSingleInstanceCostMicros(job, endedMs);
      const retryDecision = await this.options.store.recordSpotInterruptionForRetry(job.id, {
        instanceId: job.instance!.instanceId,
        finalState: effectiveState,
        endedAt: new Date(endedMs).toISOString(),
        stateReason: described.stateReason,
        stateReasonCode: described.stateReasonCode ?? null,
        attemptSeconds: singleSettlement.instanceSeconds,
        attemptCostMicros: singleSettlement.actualCostMicros,
        promotedCheckpoint: cpResult.status === 'promoted' ? cpResult.checkpoint : null,
      });
      if (!retryDecision.shouldRelaunch) {
        return retryDecision.job;
      }
      return await this.relaunchReplacementInstance(retryDecision.job, {
        attempt: retryDecision.nextAttempt,
        remainingLifetimeMs: retryDecision.remainingLifetimeMs,
        signal,
      });
    }

    if (isEnded && job.cost.settledMicros === null) {
      const endedMs = vanished ? Math.min(nowMs, expiresAtMs) : (knownEndMs ?? nowMs);
      const settlement = calculateActualCostMicros(job, endedMs);
      job = await this.options.store.settleCost(job.id, {
        ...settlement,
        ...(forcedReason
          ? { diagnostic: 'Settled after TTL Guard forced termination' }
          : vanished
            ? { diagnostic: 'Settled for an instance EC2 no longer lists; run time is bounded by the expiry time' }
            : {}),
      });
    }

    if (isEnded && !job.receipt && job.status === 'running') {
      if (receiptResult.status === 'deferred') {
        const priorDefers = job.diagnostics.filter((d) => d.startsWith('Staging artifact promotion deferred')).length;
        if (priorDefers < MAX_STAGING_PROMOTION_DEFERS) {
          const retryAt = new Date(nowMs + Math.min(this.wakeIntervalMs, STAGING_DEFER_RETRY_MS)).toISOString();
          job = await this.options.store.recordWakeUpdate(job.id, {
            state: effectiveState,
            nextWakeAt: retryAt,
            diagnostic: `Staging artifact promotion deferred (attempt ${priorDefers + 1}/${MAX_STAGING_PROMOTION_DEFERS}, will retry): ${receiptResult.reason.slice(0, 300)}`,
          });
        } else {
          job = await this.options.store.fail(
            job.id,
            `Staging artifact promotion failed after ${MAX_STAGING_PROMOTION_DEFERS} attempts: ${receiptResult.reason.slice(0, 300)}`,
          );
        }
      } else {
        const reason =
          forcedReason ??
          `EC2 Spot instance ${job.instance!.instanceId} ended (${effectiveState}) without S3 artifact receipt${described.stateReason ? `: ${described.stateReason}` : ''}`;
        job = await this.options.store.fail(job.id, reason);
      }
    }

    return job;
  }

  async wakeDueJobs(signal?: AbortSignal): Promise<{ woken: ComputeJob[]; sweeps: ExpiredSpotSweepResult[] }> {
    const due = await this.options.store.listDueWakeJobs(this.now());
    const woken: ComputeJob[] = [];
    const activeRegions = new Set<string>();
    for (const job of due) {
      if (job.instance?.region) activeRegions.add(job.instance.region);
      woken.push(await this.wakeJob(job.id, signal));
    }
    for (const job of await this.options.store.list()) {
      const projectPrefixes = await this.resolveAutoPublishPrefixes(job);
      if (this.options.store.isAutoPublishEligible(job, projectPrefixes)) {
        await this.autoReleaseIfEligible(job.id, signal).catch(() => undefined);
      } else if (
        job.status === 'release_approved' &&
        !job.publication &&
        job.publication === null &&
        job.releasePolicy.autoPublish &&
        !this.publishing.has(job.id) &&
        job.diagnostics.filter((d) => d.startsWith('Release publication failed')).length < 3
      ) {
        await this.startPublishRelease(job.id).catch(() => undefined);
      }
    }
    const sweeps: ExpiredSpotSweepResult[] = [];
    for (const region of activeRegions) {
      sweeps.push(await this.options.ec2.sweepExpiredSpotInstances(region, this.now(), signal));
    }
    return { woken, sweeps };
  }

  async sweepExpired(region: string, signal?: AbortSignal): Promise<ExpiredSpotSweepResult> {
    return this.options.ec2.sweepExpiredSpotInstances(region, this.now(), signal);
  }

  async cancelJob(jobId: string, reason: string, signal?: AbortSignal): Promise<ComputeJob> {
    const current = await this.options.store.get(jobId);
    if (current.instance && current.instance.state !== 'terminated') {
      await this.options.ec2.terminateInstance(current.instance.region, current.instance.instanceId, signal);
    }
    let cancelled = await this.options.store.cancel(jobId, reason);
    if (cancelled.instance && cancelled.instance.instanceId !== current.instance?.instanceId) {
      // The launch was recorded after `current` was read.
      await this.terminateUnowned(jobId, cancelled.instance.region, cancelled.instance.instanceId);
    }
    if (cancelled.instance && cancelled.cost.settledMicros === null) {
      const settlement = calculateActualCostMicros(cancelled, this.now());
      cancelled = await this.options.store.settleCost(jobId, {
        ...settlement,
        diagnostic: 'Settled on operator cancellation',
      });
    }
    return cancelled;
  }

  async getJobDiagnostics(
    jobId: string,
    options: { maxBytes?: number; signal?: AbortSignal } = {},
  ): Promise<ComputeJobDiagnostics> {
    const job = await this.options.store.get(jobId);
    const maxBytes = Math.min(65_536, Math.max(1_024, Math.trunc(options.maxBytes ?? 32_768)));
    const candidates: Array<{ source: 'artifact' | 'staging'; key: string }> = [
      { source: 'artifact', key: `${job.compute.s3ArtifactPrefix}/diagnostics/instance.log` },
    ];
    if (this.options.trainingRoleId && job.instance?.instanceId) {
      candidates.push({
        source: 'staging',
        key: `${stagingPrefixBase(this.options.trainingRoleId)}${job.instance.instanceId}/diagnostics/instance.log`,
      });
    }
    const checkedPaths = candidates.map((c) => c.key);
    let found: { source: 'artifact' | 'staging'; key: string; bytes: Uint8Array } | null = null;
    for (const candidate of candidates) {
      try {
        const bytes = await this.options.s3.getObject(candidate.key, undefined, options.signal);
        found = { source: candidate.source, key: candidate.key, bytes };
        break;
      } catch {
        // Object not present at this prefix; try next candidate.
      }
    }

    if (!found) {
      return {
        jobId: job.id,
        projectId: job.projectId,
        workloadId: job.workloadId,
        status: job.status,
        waitReason: job.waitReason,
        instanceId: job.instance?.instanceId ?? null,
        instanceState: job.instance?.state ?? null,
        failureReason: job.failureReason,
        diagnostics: [...job.diagnostics],
        instanceLog: {
          available: false,
          source: null,
          s3Key: null,
          checkedPaths,
          sizeBytes: null,
          truncated: false,
          firstErrorLine: null,
          content: null,
          message: 'No diagnostics/instance.log object was found at the artifact or instance staging prefix.',
        },
      };
    }

    const rawText = Buffer.from(found.bytes).toString('utf8');
    const redacted = sanitizeDiagnosticsLog(rawText);
    const firstErrorLine = extractFirstErrorLine(redacted);
    const redactedBytes = Buffer.byteLength(redacted, 'utf8');
    let content = redacted;
    let truncated = false;
    if (redactedBytes > maxBytes) {
      truncated = true;
      const headBudget = Math.max(256, Math.floor(maxBytes * 0.3));
      const tailBudget = Math.max(512, maxBytes - headBudget - 96);
      const head = Buffer.from(redacted, 'utf8').subarray(0, headBudget).toString('utf8');
      const tail = Buffer.from(redacted, 'utf8').subarray(redactedBytes - tailBudget).toString('utf8');
      content = `${head}\n... [truncated ${redactedBytes - headBudget - tailBudget} bytes] ...\n${tail}`;
    }

    return {
      jobId: job.id,
      projectId: job.projectId,
      workloadId: job.workloadId,
      status: job.status,
      waitReason: job.waitReason,
      instanceId: job.instance?.instanceId ?? null,
      instanceState: job.instance?.state ?? null,
      failureReason: job.failureReason,
      diagnostics: [...job.diagnostics],
      instanceLog: {
        available: true,
        source: found.source,
        s3Key: found.key,
        checkedPaths,
        sizeBytes: found.bytes.byteLength,
        truncated,
        firstErrorLine,
        content,
        message: `Loaded sanitized diagnostics/instance.log from ${found.source} prefix (${found.bytes.byteLength} bytes).`,
      },
    };
  }

  async dispatchReleaseVerifier(jobId: string, signal?: AbortSignal): Promise<ComputeJob> {
    if (!this.options.verifierLauncher) {
      throw new DomainError('Independent release verifier is not configured', 503);
    }
    const job = await this.options.store.get(jobId);
    if (job.status !== 'evaluating' || !job.receipt) {
      throw new DomainError(`Cannot dispatch a release verifier without a verified artifact receipt (state: ${job.status})`, 409);
    }
    const spec = {
      jobId: job.id,
      artifactPrefix: job.compute.s3ArtifactPrefix,
      expectedManifestDigest: job.receipt.manifestDigest,
      releaseCheckCommand: job.releasePolicy.releaseCheckCommand,
      ...(job.compute.inputs ? { inputs: { s3Prefix: job.compute.inputs.s3Prefix, files: job.compute.inputs.files } } : {}),
      ...(job.compute.verifierInputs
        ? { verifierInputs: { s3Prefix: job.compute.verifierInputs.s3Prefix, files: job.compute.verifierInputs.files } }
        : {}),
    };
    const specJson = JSON.stringify(spec);
    const specBase64 = Buffer.from(specJson, 'utf8').toString('base64');
    // ECS containerOverrides have an 8,192-byte total limit; offload specs >6,000 base64 chars to S3.
    let launchInput: { jobId: string; specBase64?: string; specS3Key?: string; specSha256?: string };
    if (specBase64.length > 6_000) {
      const specBytes = Buffer.from(specJson, 'utf8');
      const specSha256 = createHash('sha256').update(specBytes).digest('hex');
      const specS3Key = `acceptance/compute-verify-${job.id}.json`;
      await this.options.s3.putObject(specS3Key, specBytes, 'application/json', signal);
      launchInput = { jobId: job.id, specS3Key, specSha256 };
    } else {
      launchInput = { jobId: job.id, specBase64 };
    }
    const launched = await this.options.verifierLauncher.launchModelReleaseVerifier(launchInput, signal);
    return this.options.store.recordVerifierDispatched(job.id, launched.taskArn);
  }

  async approveAndPublishRelease(
    jobId: string,
    decision: Omit<ComputeReleaseDecision, 'decidedAt'>,
    signal?: AbortSignal,
  ): Promise<ComputeJob> {
    const decided = await this.options.store.recordReleaseDecision(jobId, decision);
    if (decided.status !== 'release_approved') {
      return decided;
    }
    return await this.publishApproved(decided, signal);
  }

  async approveAndStartPublishRelease(jobId: string, decision: Omit<ComputeReleaseDecision, 'decidedAt'>): Promise<ComputeJob> {
    const decided = await this.options.store.recordReleaseDecision(jobId, decision);
    if (decided.status !== 'release_approved') return decided;
    if (decided.releasePolicy.mode === 's3_artifact_only' || !this.options.hfPublisher) {
      return await this.publishApproved(decided);
    }
    return await this.startBackgroundPublish(decided);
  }

  async startPublishRelease(jobId: string): Promise<ComputeJob> {
    const job = await this.options.store.get(jobId);
    if (job.status !== 'release_approved' || job.publication) {
      throw new DomainError(`Only an approved, unpublished release can be published (state: ${job.status})`, 409);
    }
    if (job.releasePolicy.mode === 's3_artifact_only' || !this.options.hfPublisher) {
      return await this.publishApproved(job);
    }
    return await this.startBackgroundPublish(job);
  }

  async autoReleaseIfEligible(jobId: string, signal?: AbortSignal): Promise<ComputeJob | null> {
    const job = await this.options.store.get(jobId);
    const projectPrefixes = await this.resolveAutoPublishPrefixes(job);
    if (!this.options.store.isAutoPublishEligible(job, projectPrefixes)) return null;
    if (job.releasePolicy.mode === 'hf_release') {
      const publisher = this.options.hfPublisher;
      if (!publisher) return null;
      if (publisher.ensureRepository) {
        try {
          const outcome = await publisher.ensureRepository(job.releasePolicy.hfRepository!, job.releasePolicy.visibility, signal);
          console.log(JSON.stringify({ event: 'hivemind.compute_auto_publish.repository', jobId, projectId: job.projectId, repository: job.releasePolicy.hfRepository, outcome }));
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          await this.options.notify?.('release_failed', `HIVEMIND release failed [${job.projectId}]: ${job.workloadId}`, `Repository ${job.releasePolicy.hfRepository} could not be prepared for job ${job.id}: ${reason.slice(0, 300)}`);
          throw error;
        }
      }
    }
    const approved = await this.options.store.recordAutoReleaseDecision(jobId, projectPrefixes);
    if (approved.releasePolicy.mode === 's3_artifact_only') return this.publishApproved(approved);
    return this.startBackgroundPublish(approved);
  }

  isPublishing(jobId: string): boolean {
    return this.publishing.has(jobId);
  }

  private async startBackgroundPublish(job: ComputeJob): Promise<ComputeJob> {
    if (this.publishing.has(job.id)) {
      throw new DomainError('A publication for this job is already running', 409);
    }
    await this.options.store.recordPublicationStarted(job.id);
    this.publishing.add(job.id);
    void this.publishApproved(job, AbortSignal.timeout(PUBLISH_TIMEOUT_MS), true)
      .catch(() => undefined)
      .finally(() => this.publishing.delete(job.id));
    return job;
  }

  private async publishApproved(decided: ComputeJob, signal?: AbortSignal, alreadyMarked = false): Promise<ComputeJob> {
    if (decided.releasePolicy.mode === 's3_artifact_only') {
      return await this.options.store.recordReleasePublication(decided.id, {
        mode: 's3_artifact_only',
        manifestDigest: decided.receipt!.manifestDigest,
        publishedAt: new Date(this.now()).toISOString(),
      });
    }

    if (!this.options.hfPublisher) {
      return await this.options.store.fail(
        decided.id,
        'Trusted Hugging Face release publisher is not configured on Control Plane (never silently skipped)',
      );
    }

    if (!alreadyMarked) await this.options.store.recordPublicationStarted(decided.id);
    let publication: ComputeReleasePublication;
    try {
      publication = await this.options.hfPublisher.publish({
        job: decided,
        receipt: decided.receipt!,
        attestation: decided.releaseAttestation!,
        signal,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.error(JSON.stringify({ event: 'hivemind.compute_release_publish.error', jobId: decided.id, projectId: decided.projectId, message: reason.slice(0, 500) }));
      await this.options.store.recordPublicationFailure(decided.id, reason);
      await this.options.notify?.('release_failed', `HIVEMIND release failed [${decided.projectId}]: ${decided.workloadId}`, `Job ${decided.id} (${decided.releasePolicy.hfRepository ?? 's3'}) could not be published: ${reason.slice(0, 500)}`);
      throw new DomainError(`Release publication failed: ${reason.slice(0, 300)}`, 502);
    }
    const approvedBy = decided.releaseDecision?.reason.startsWith('Auto-publish policy') ? 'auto_publish_policy' : 'operator';
    const released = await this.options.store.recordReleasePublication(decided.id, { ...publication, approvedBy });
    await this.options.notify?.(
      'release_published',
      `HIVEMIND released [${decided.projectId}] ${decided.workloadId}`,
      `Job ${decided.id} was published to ${publication.url ?? publication.repository ?? 'S3'} (manifest ${publication.manifestDigest.slice(0, 12)}).`,
    );
    return released;
  }
}
