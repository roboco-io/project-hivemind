import type { ApprovalDecisionRecord } from './approval-policy.js';
import type { RegionPlacementDecision, RegionRoutingPolicy } from './multi-region.js';

export type DeliveryProvider = 'codex' | 'claude' | 'agy';

export interface AcceptanceTestFile {
  path: string;
  sha256: string;
}

export interface AcceptanceTestSpec {
  baseCommit: string;
  files: AcceptanceTestFile[];
  testCommand: string[];
  digest: string;
}

export interface DeliveryPolicy {
  mode: 'draft_pr';
  repository: string;
  baseBranch: string;
  branchPrefix: string;
  /**
   * true: once the verifier passed and the Draft PR is open, the Control Plane merges it into baseBranch
   * unless the change touches `protectedPaths` (issue #20). Allowed only for operator-listed repositories.
   */
  autoMerge: boolean;
  /** Paths an auto-merged change may not touch: `dir/` prefixes, exact files, or one `*` per segment. */
  protectedPaths?: string[];
}

export interface BundleManifest {
  baseCommit: string;
  bundleSha256: string;
  sizeBytes: number;
  fileCount: number;
  s3Key?: string;
}

export interface SpotInterruptionPolicy {
  maxSpotRetries: number;
  checkpointFlushTimeoutMs: number;
}

export type VerificationKind = 'code' | 'document_format';

export interface WorkerExecutionPolicy {
  /**
   * Gives the model the Control Plane URL and the Model Factory agent token (HIVEMIND_API_URL,
   * HIVEMIND_AGENT_TOKEN), so it can create training jobs and ask for scoped AWS credentials (issue #20).
   * Allowed only for operator-listed repositories.
   */
  hivemindAgentAccess?: boolean;
  /** Explicit allowlist of read-only web hosts the research/coding worker may fetch (e.g. huggingface.co, arxiv.org). */
  allowedWebHosts?: string[];
  /** Allows the primary worker session to invoke subagents (e.g. Claude Agent tool with a secondary model). */
  allowSubagents?: boolean;
  /** Maximum duration for a single worker iteration in milliseconds (60_000..7_200_000; default 600_000). */
  maxIterationDurationMs?: number;
  /** Preserves workspace edits across retries and Spot interruptions via S3 checkpoint patches. */
  preserveWorkspaceOnRetry?: boolean;
  /** Declares whether independent verification tests executable code or document structure/format only. */
  verificationKind?: VerificationKind;
}

/**
 * Model usage of one worker run (issue #20 follow-up: cost per stage). Recorded for completed, failed,
 * timed-out and interrupted runs. Token counts are null when the provider did not report them.
 * outputTokens already includes reasoningOutputTokens (codex reports total = input + output); the
 * reasoning count is kept separately and must not be added again. cachedInputTokens is part of inputTokens.
 */
export interface DeliveryModelUsage {
  runId: string;
  iteration: number;
  provider: DeliveryProvider;
  outcome: 'completed' | 'failed' | 'timed_out' | 'aborted';
  inputTokens: number | null;
  cachedInputTokens: number | null;
  cacheWriteInputTokens: number | null;
  outputTokens: number | null;
  reasoningOutputTokens: number | null;
  /** Where the counts came from: codex session log, agy JSON output, or nothing (provider without a usage report). */
  source: 'codex_session_log' | 'agy_json' | 'unavailable';
  durationMs: number;
  recordedAt: string;
}

export interface DeliveryPreflightReport {
  runId: string;
  ok: boolean;
  cliVersion: string | null;
  authReady: boolean;
  gitReady: boolean;
  allowedWebHosts: string[];
  allowSubagents: boolean;
  reason: string | null;
  checkedAt: string;
}

export interface CreateDeliveryTask {
  projectId?: string;
  title: string;
  instructions: string;
  provider: DeliveryProvider;
  maxIterations: number;
  budgetMicros: number;
  acceptance: AcceptanceTestSpec;
  delivery: DeliveryPolicy;
  bundle?: BundleManifest;
  spot?: SpotInterruptionPolicy;
  routing?: RegionRoutingPolicy;
  executionPolicy?: WorkerExecutionPolicy;
}

export interface VerificationAttestation {
  runId: string;
  iteration: number;
  baseCommit: string;
  acceptanceTestDigest: string;
  verifiedTreeHash: string;
  patchSha256: string;
  checksPassed: boolean;
  acceptancePathsUnmodified: boolean;
  durationMs: number;
  exitCode: number | null;
  summary: string;
  verifiedAt: string;
}

export interface ChangedFileStat {
  path: string;
  insertions: number | null;
  deletions: number | null;
  binary: boolean;
}

export interface DeliveryChangeSummary {
  files: ChangedFileStat[];
  totalFiles: number;
  totalInsertions: number;
  totalDeletions: number;
  workerSummary: string;
}

export interface DraftPrPublication {
  branchName: string;
  commitSha: string;
  prTreeHash: string;
  prNumber: number;
  prUrl: string;
  verifiedTreeHash: string;
  acceptanceTestDigest: string;
  patchSha256: string;
  changeSummary?: DeliveryChangeSummary;
  publishedAt: string;
}

export interface HumanDeliveryDecision {
  decision: 'approve' | 'reject';
  openedDiff: boolean;
  durationMinutes: number;
  reason: string;
  missingEvidence?: string;
  decidedAt: string;
}

export interface SpotInterruptionRecord {
  runId: string;
  iteration: number;
  checkpointRef: string;
  reason: string;
  at: string;
}

export type DeliveryTaskStatus =
  | 'awaiting_approval'
  | 'queued'
  | 'running'
  | 'verified'
  | 'draft_pr_published'
  | 'approved'
  | 'rejected'
  | 'failed'
  | 'cancelled';

export interface DeliveryTask {
  id: string;
  projectId?: string;
  title: string;
  instructions: string;
  provider: DeliveryProvider;
  status: DeliveryTaskStatus;
  approvalFingerprint: string;
  maxIterations: number;
  currentIteration: number;
  budgetMicros: number;
  acceptance: AcceptanceTestSpec;
  delivery: DeliveryPolicy;
  bundle?: BundleManifest;
  spot: SpotInterruptionPolicy;
  routing?: RegionRoutingPolicy;
  executionPolicy: WorkerExecutionPolicy;
  activeRegion: string | null;
  lastPlacement: RegionPlacementDecision | null;
  waitReason: string | null;
  lastPreflight: DeliveryPreflightReport | null;
  /** Model usage per worker run, oldest first (at most 100). Absent on tasks created before it existed. */
  modelUsage?: DeliveryModelUsage[];
  spotRetriesUsed: number;
  activeRunId: string | null;
  activeWorkerId: string | null;
  /** Expiration epoch ms for a self-hosted worker pull/claim lease, when claimed over HTTP/SSM. */
  activeLeaseExpiresAt?: number | null;
  /** ECS task (worker or verifier) currently executing `activeRunId`. Absent on tasks created before this field. */
  activeEcsTaskArn?: string | null;
  latestCheckpointRef: string | null;
  /** Last conversation/session ID reported by a self-hosted worker (e.g. `agy --conversation`) for same-host resume. */
  latestConversationId?: string | null;
  /** Worker ID that produced `latestConversationId`, ensuring `--conversation` only resumes on the originating host. */
  latestConversationWorkerId?: string | null;
  latestWorkerSummary: string | null;
  spotInterruptions: SpotInterruptionRecord[];
  attestations: VerificationAttestation[];
  latestAttestation: VerificationAttestation | null;
  publication: DraftPrPublication | null;
  humanDecision: HumanDeliveryDecision | null;
  /** Outcome of the auto-merge policy, when the policy asked for it (or completed with no diff). */
  autoMerge?: { outcome: 'merged' | 'refused' | 'noop'; reason: string; mergeCommitSha?: string; touchedProtectedPaths?: string[]; at: string } | null;
  /** Chronological audit trail of approval policy evaluations and operator decisions for this task. */
  approvalDecisions?: ApprovalDecisionRecord[];
  createdAt: string;
  updatedAt: string;
  approvedAt: string | null;
  approvalReason: string | null;
  cancelReason: string | null;
  failureReason: string | null;
}

export interface DeliveryEvent {
  sequence: number;
  taskId: string;
  type: string;
  at: string;
  data: Record<string, unknown>;
}

export interface DeliveryLease {
  task: DeliveryTask;
  runId: string;
  leaseToken: string;
  leaseExpiresAt: number;
}
