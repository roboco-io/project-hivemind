import type { ApprovalDecisionRecord } from './approval-policy.js';

export const COMPUTE_WORKLOAD_KINDS = ['batch', 'training', 'data_build', 'evaluation', 'custom'] as const;
export type ComputeWorkloadKind = (typeof COMPUTE_WORKLOAD_KINDS)[number];

export type ComputeJobStatus =
  | 'awaiting_launch_approval'
  | 'queued'
  | 'running'
  | 'evaluating'
  | 'awaiting_release_approval'
  | 'release_approved'
  | 'released'
  | 'failed'
  | 'cancelled'
  | 'rejected';

export type ComputeWaitReason =
  | 'awaiting_launch_approval'
  | 'running_in_progress'
  | 'awaiting_cost_settlement'
  | 'awaiting_release_approval'
  | 'credential_busy'
  | 'spot_capacity_retry'
  | null;

export interface ComputeInputFile {
  path: string;
  sha256: string;
  sizeBytes: number;
}

export interface ComputeInputSpec {
  s3Prefix: string;
  files: ComputeInputFile[];
  digest: string;
}

export interface RegionComputeOverride {
  amiId?: string;
  subnetIds?: string[];
  securityGroupIds?: string[];
}

export interface ComputeSpec {
  region: string;
  candidateRegions?: string[];
  regionOverrides?: Record<string, RegionComputeOverride>;
  availabilityZoneId?: string;
  instanceType: string;
  /**
   * Other instance types to try, in order, when no candidate region has Spot capacity for `instanceType`.
   * `maxHourlyPriceUsd` and `maxTotalCostMicros` apply to every type. When omitted, the Control Plane fills
   * the same size in the other GPU families at registration; an empty list means no fallback.
   */
  fallbackInstanceTypes?: string[];
  amiId: string;
  /**
   * Public SSM parameter (under `/aws/service/`) that names the job's image in every region. A region other
   * than `region` resolves it to that region's AMI ID. `regionOverrides[region].amiId` wins over it, and it
   * wins over the Control Plane's registry default. `amiId` stays the image for `region`.
   */
  amiSsmParameter?: string;
  maxLifetimeMs: number;
  maxHourlyPriceUsd: number;
  maxTotalCostMicros: number;
  workloadClass?: string;
  subnetId?: string;
  securityGroupIds?: string[];
  instanceProfileArn?: string;
  userDataScript?: string;
  /** Root volume size in GiB. Omitted: the AMI's own size. */
  rootVolumeGb?: number;
  /**
   * Maximum automatic replacement launches after EC2 Spot interruption (0..10, default 0).
   * Cumulative `maxLifetimeMs` and `maxTotalCostMicros` ceilings apply across all attempts.
   */
  maxSpotRetries?: number;
  s3ArtifactPrefix: string;
  /** Pinned inputs readable by BOTH the training instance and the independent verifier (under inputs/). */
  inputs?: ComputeInputSpec;
  /**
   * Pinned verifier-only inputs (under verifier-inputs/).
   * Training instances are denied read access by IAM and never receive this manifest;
   * only the independent release verifier verifies SHA-256 hashes and exposes HIVEMIND_VERIFIER_INPUTS_DIR.
   */
  verifierInputs?: ComputeInputSpec;
}

/**
 * Spot Placement Score summary of one region or AZ: the feed samples in the trend window plus the live score.
 * Scores are 1 (low) to 10 (high).
 */
export interface PlacementScoreTrend {
  latest: number;
  min: number;
  avg: number;
  /** Recent half average minus earlier half average. */
  slope: number;
  samples: number;
}

export interface PlannedPlacementRegion {
  region: string;
  /** Null when the feed has no score for this region. */
  trend: PlacementScoreTrend | null;
  /** Latest regional Spot price for the feed pool, USD per hour. Null when unknown. */
  priceUsd: number | null;
  /** AZ IDs (for example `use2-az1`) in try order, most stable first. AZ IDs are the same in every account. */
  azs: { azId: string; trend: PlacementScoreTrend }[];
}

/**
 * The order in which the Control Plane tries regions and AZs, ranked by Spot Placement Score stability.
 * It only reorders the regions the job already lists; it never adds or removes one.
 */
export interface ComputePlacementPlan {
  status: 'ranked' | 'feed_unavailable' | 'feed_stale' | 'type_not_in_feed';
  /** Human-readable reason, in English, for the order. */
  note: string;
  feedUrl: string | null;
  feedGeneratedAt: string | null;
  /** Feed pool whose scores were used (for example `g6e.12xlarge` or `m.xlarge`). */
  feedPool: string | null;
  /** Instance types the feed pool covers. */
  feedPoolMembers: string[];
  /** When live EC2 GetSpotPlacementScores results were added as the newest sample. Null when none were. */
  liveScoredAt: string | null;
  trendWindowHours: number;
  regions: PlannedPlacementRegion[];
  plannedAt: string;
}

export interface ComputeArtifactFile {
  path: string;
  sha256: string;
  sizeBytes: number;
}

export interface ComputeArtifactReceipt {
  version: 1;
  jobId: string;
  s3Bucket: string;
  s3Prefix: string;
  manifestDigest: string;
  files: ComputeArtifactFile[];
  recordedAt: string;
}

/**
 * Completed checkpoint manifest written by a training script under `${HIVEMIND_CHECKPOINT_UPLOAD_PREFIX}/checkpoint-receipt.json`
 * (and promoted by the Control Plane to `checkpoints/<jobId>/attempt-<n>/checkpoint-receipt.json`).
 */
export interface ComputeCheckpointReceipt {
  version: 1;
  jobId: string;
  /** 1-based attempt number that produced this checkpoint. Bound by the Control Plane on promotion. */
  attempt?: number;
  /** EC2 instance ID that produced this checkpoint. Bound by the Control Plane on promotion. */
  instanceId?: string;
  /** Monotonically increasing checkpoint sequence number (e.g., epoch or step index, >= 1). */
  sequence: number;
  s3Bucket: string;
  s3Prefix: string;
  manifestDigest: string;
  files: ComputeArtifactFile[];
  /** Optional lightweight progress metadata (epoch, step, loss, etc.). */
  metadata?: Record<string, number | string | boolean>;
  recordedAt: string;
}

/** Control-Plane-verified checkpoint promoted to `checkpoints/<jobId>/attempt-<n>` (no presigned URLs persisted). */
export interface ComputePromotedCheckpoint {
  attempt: number;
  sourceInstanceId: string;
  sequence: number;
  s3Bucket: string;
  s3Prefix: string;
  manifestDigest: string;
  files: ComputeArtifactFile[];
  metadata?: Record<string, number | string | boolean>;
  recordedAt: string;
  promotedAt: string;
}

/** Ephemeral resume manifest written to S3 for a replacement instance (contains short-lived presigned GET URLs). */
export interface ComputeCheckpointResumeDelivery {
  version: 1;
  jobId: string;
  attempt: number;
  sourceInstanceId: string;
  sequence: number;
  s3Bucket: string;
  s3Prefix: string;
  manifestDigest: string;
  files: Array<ComputeArtifactFile & { downloadUrl?: string }>;
  metadata?: Record<string, number | string | boolean>;
  recordedAt: string;
  promotedAt: string;
  expiresAt?: string;
}

export interface ComputeReleasePolicy {
  mode: 'hf_release' | 's3_artifact_only';
  hfRepository?: string;
  hfRevision?: string;
  visibility: 'private' | 'public';
  releaseCheckCommand: string[];
  /**
   * Publish without an operator approval once the independent verifier passed the release check.
   * Allowed only for repositories under the host/project's auto-publish prefixes.
   */
  autoPublish?: true;
}

export type ComputeReleaseAttestationSource = 'independent_verifier' | 'operator_self_reported';

export interface ComputeReleaseAttestation {
  manifestDigest: string;
  releaseCheckPassed: boolean;
  metrics: Record<string, number | string | boolean>;
  summary: string;
  verifiedAt: string;
  attestationSource: ComputeReleaseAttestationSource;
  verificationDisclaimer: string | null;
}

export type SubmitComputeReleaseAttestation = Omit<
  ComputeReleaseAttestation,
  'attestationSource' | 'verificationDisclaimer'
>;

export interface ComputeReleaseDecision {
  decision: 'approve' | 'reject';
  openedRawArtifacts: boolean;
  durationMinutes: number;
  reason: string;
  decidedAt: string;
}

export interface ComputeReleasePublication {
  mode: 'hf_release' | 's3_artifact_only';
  repository?: string;
  revision?: string;
  commitSha?: string;
  url?: string;
  manifestDigest: string;
  publishedAt: string;
  /** Files whose hash Hugging Face reported back equal to the receipt after the commit. */
  verifiedFiles?: number;
  /** Who approved the release: an operator, or the auto-publish policy after the independent verifier. */
  approvedBy?: 'operator' | 'auto_publish_policy';
}

export interface ComputeCostRecord {
  reservedMicros: number;
  settledMicros: number | null;
  hourlyRateUsd: number;
  instanceSeconds: number | null;
  settledAt: string | null;
  /** Cumulative estimated cost (micros) from prior interrupted attempts before final settlement. */
  priorAttemptsCostMicros?: number;
  /** Cumulative billed seconds from prior interrupted attempts before final settlement. */
  priorAttemptsSeconds?: number;
}

export type Ec2InstanceLifecycleState =
  | 'pending'
  | 'running'
  | 'stopping'
  | 'stopped'
  | 'shutting-down'
  | 'terminated'
  | 'unknown';

export interface ComputeInstanceState {
  /** 1-based attempt number for this job (defaults to 1 for legacy records). */
  attempt?: number;
  region: string;
  availabilityZone: string | null;
  instanceId: string;
  instanceType: string;
  amiId: string;
  launchedAt: string;
  expiresAt: string;
  state: Ec2InstanceLifecycleState;
  terminatedAt: string | null;
  forcedTerminationReason: string | null;
}

export type ComputeInstanceAttemptOutcome =
  | 'completed'
  | 'spot_interrupted'
  | 'ttl_expired'
  | 'cancelled'
  | 'failed';

export interface ComputeInstanceAttempt {
  attempt: number;
  region: string;
  availabilityZone: string | null;
  instanceId: string;
  instanceType: string;
  amiId: string;
  launchedAt: string;
  expiresAt: string;
  endedAt: string;
  finalState: Ec2InstanceLifecycleState;
  stateReason: string | null;
  stateReasonCode: string | null;
  forcedTerminationReason: string | null;
  instanceSeconds: number;
  costMicros: number;
  outcome: ComputeInstanceAttemptOutcome;
  checkpointDigest: string | null;
  checkpointSequence: number | null;
}

export interface ComputeJob {
  id: string;
  projectId: string;
  title: string;
  workloadId: string;
  workloadKind: ComputeWorkloadKind;
  repository: string;
  baseCommit: string;
  status: ComputeJobStatus;
  waitReason: ComputeWaitReason;
  diagnostics: string[];
  approvalFingerprint: string;
  /** Caller-chosen key: while this job is unfinished, the same key in the same project returns it instead of a new job. */
  idempotencyKey?: string;
  /** Set on a failed job whose launch got no answer from EC2: until this time an unrecorded instance may run. */
  launchOutcomeUnknownUntil?: string;
  compute: ComputeSpec;
  releasePolicy: ComputeReleasePolicy;
  cost: ComputeCostRecord;
  instance: ComputeInstanceState | null;
  /** Number of Spot replacement retries consumed so far (0 on initial launch). */
  spotRetryCount?: number;
  /** Latest Control-Plane-verified promoted checkpoint for this job (isolated per job). */
  latestCheckpoint?: ComputePromotedCheckpoint | null;
  /** Chronological history of prior EC2 instance attempts for this job. */
  instanceHistory?: ComputeInstanceAttempt[];
  nextWakeAt: string | null;
  receipt: ComputeArtifactReceipt | null;
  releaseAttestation: ComputeReleaseAttestation | null;
  /** Last independent verifier task the Control Plane started for this job. Absent when none was started. */
  releaseVerifier?: { ecsTaskArn: string; dispatchedAt: string } | null;
  /** Last region and AZ order planned from the Spot Placement Score feed, at registration and again at launch. */
  placementPlan?: ComputePlacementPlan | null;
  releaseDecision: ComputeReleaseDecision | null;
  publication: ComputeReleasePublication | null;
  /** Chronological audit trail of approval policy evaluations and operator decisions for this job. */
  approvalDecisions?: ApprovalDecisionRecord[];
  createdAt: string;
  updatedAt: string;
  approvedAt: string | null;
  approvalReason: string | null;
  cancelReason: string | null;
  failureReason: string | null;
}

export interface CreateComputeJob {
  projectId?: string;
  /** Optional duplicate guard. Not part of the approval fingerprint. */
  idempotencyKey?: string;
  title: string;
  workloadId: string;
  workloadKind?: ComputeWorkloadKind;
  repository: string;
  baseCommit: string;
  compute: Omit<ComputeSpec, 'inputs' | 'verifierInputs'> & {
    inputs?: Omit<ComputeInputSpec, 'digest'> & { digest?: string };
    verifierInputs?: Omit<ComputeInputSpec, 'digest'> & { digest?: string };
  };
  releasePolicy: ComputeReleasePolicy;
}

export interface ComputeInstanceLogDiagnostics {
  available: boolean;
  source: 'artifact' | 'staging' | null;
  s3Key: string | null;
  checkedPaths: string[];
  sizeBytes: number | null;
  truncated: boolean;
  firstErrorLine: string | null;
  content: string | null;
  message: string;
}

export interface ComputeJobDiagnostics {
  jobId: string;
  projectId: string;
  workloadId: string;
  status: ComputeJobStatus;
  waitReason: ComputeWaitReason;
  instanceId: string | null;
  instanceState: Ec2InstanceLifecycleState | null;
  failureReason: string | null;
  diagnostics: string[];
  instanceLog: ComputeInstanceLogDiagnostics;
}

export interface ComputeLedgerEntry {
  jobId: string;
  projectId: string;
  workloadId: string;
  workloadKind: ComputeWorkloadKind;
  status: ComputeJobStatus;
  region: string;
  instanceType: string;
  reservedMicros: number;
  settledMicros: number | null;
  createdAt: string;
  settledAt: string | null;
}

export interface ProjectComputeLedgerSummary {
  projectId: string;
  budgetCapMicros: number | null;
  totalReservedMicros: number;
  totalSettledMicros: number;
  remainingBudgetMicros: number;
  activeReservations: number;
  settledJobs: number;
}

export interface ComputeLedgerSummary {
  globalBudgetCapMicros: number;
  totalReservedMicros: number;
  totalSettledMicros: number;
  remainingBudgetMicros: number;
  activeReservations: number;
  settledJobs: number;
  byProject: Record<string, ProjectComputeLedgerSummary>;
  jobs: ComputeLedgerEntry[];
}

export interface ComputeEvent {
  sequence: number;
  jobId: string;
  projectId?: string;
  type: string;
  at: string;
  data: Record<string, unknown>;
}
