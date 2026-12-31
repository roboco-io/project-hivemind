import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DeliveryTask, DraftPrPublication, VerificationAttestation } from '../../../packages/contracts/src/delivery.js';
import type { RegionPlacementDecision, RegionRoutingPolicy } from '../../../packages/contracts/src/multi-region.js';
import type { LaunchEcsWorkloadInput } from '../../../packages/adapters/src/aws-ecs-driver.js';
import type { MultiRegionLaunchInput } from '../../../packages/adapters/src/aws-multi-region-driver.js';
import type { S3ObjectPort } from '../../../packages/adapters/src/aws-s3-artifacts.js';
import type { SpotPlacementFeedPort } from '../../../packages/adapters/src/spot-placement-feed.js';
import { isMergeConflictError, publishVerifiedDraftPr, type GitHubDraftPrPort } from '../../../packages/adapters/src/draft-pr-publisher.js';
import { pathsInPatch, touchedProtectedPaths, type DeliveryStore } from '../../../packages/core/src/delivery.js';
import { selectOptimalSpotPlacement } from '../../../packages/core/src/multi-region.js';
import { DomainError } from '../../../packages/core/src/store.js';

export type AgyDispatchMode = 'spot' | 'persistent' | 'self_hosted';

export interface DeliveryOrchestratorOptions {
  /** Best-effort notification (issue #20). */
  notify?: (kind: 'auto_merge_refused' | 'auto_merge_conflict', subject: string, message: string) => Promise<void>;
  /** Called after an auto-merge was refused; the periodic trigger uses it to stop itself. */
  onAutoMergeRefused?: (task: DeliveryTask, reason: string) => Promise<void>;
  store: DeliveryStore;
  s3: S3ObjectPort;
  ecs: {
    launchWorkload(
      input: LaunchEcsWorkloadInput & Partial<Pick<MultiRegionLaunchInput, 'targetRegion' | 'targetAzId'>>,
      signal?: AbortSignal,
    ): Promise<{ taskArn: string; region?: string; azId?: string | null }>;
    stop(externalRunId: string): Promise<void>;
    /** Lifecycle state of an ECS task, or `null` when ECS no longer knows it. */
    describeTask?(taskArn: string, signal?: AbortSignal): Promise<{ lastStatus: string; stopCode: string | null; stoppedReason: string | null; exitCode: number | null } | null>;
  };
  /** Optional AWS persistent Fargate+EFS Antigravity (`agy`) worker wake driver (ADR-0015). */
  persistentAgyWorker?: {
    ensureRunning(
      taskId: string,
      signal?: AbortSignal,
    ): Promise<{ action: 'started' | 'already_running'; taskArn: string }>;
  };
  /**
   * How `agy` SW delivery tasks are dispatched:
   * - `spot`: ephemeral Fargate Spot AI worker using Secrets Manager auth (default when `persistentAgyWorker` is unset).
   * - `persistent`: wakes the dedicated Fargate+EFS persistent `agy` worker (default when `persistentAgyWorker` is set).
   * - `self_hosted`: keeps tasks queued for a self-hosted `HIVEMIND_WORKER_MODE=delivery` worker to pull/claim.
   */
  agyDispatchMode?: AgyDispatchMode;
  /**
   * How long a task may stay `running` after its ECS task stopped before reconcile fails it. A worker reports
   * its hand-off just before it exits, and the verifier is launched right after, so a short gap is normal.
   */
  orphanGraceMs?: number;
  spotFeed?: SpotPlacementFeedPort;
  defaultRoutingPolicy?: RegionRoutingPolicy;
  github?: GitHubDraftPrPort;
  githubFactory?: (context: {
    task: DeliveryTask;
    bundlePath: string;
    expectedBundleSha256: string;
    workRoot: string;
    signal: AbortSignal;
  }) => Promise<{ port: GitHubDraftPrPort; redactSecrets?: string[] }> | { port: GitHubDraftPrPort; redactSecrets?: string[] };
  workRoot?: string;
  redactSecrets?: string[];
  now?: () => number;
}

export interface DispatchResult {
  task: DeliveryTask;
  runId: string;
  ecsTaskArn: string;
  placement?: RegionPlacementDecision;
}

export class DeliveryOrchestrator {
  private readonly workRoot: string;
  private readonly now: () => number;
  readonly agyDispatchMode: AgyDispatchMode;

  constructor(private readonly options: DeliveryOrchestratorOptions) {
    if (!options.github && !options.githubFactory) {
      throw new Error('DeliveryOrchestrator requires github or githubFactory');
    }
    this.workRoot = options.workRoot ?? tmpdir();
    this.now = options.now ?? Date.now;
    this.agyDispatchMode = options.agyDispatchMode ?? (options.persistentAgyWorker ? 'persistent' : 'spot');
  }

  async evaluateSpotPlacement(
    overridePolicy?: Partial<RegionRoutingPolicy>,
    signal?: AbortSignal,
  ): Promise<RegionPlacementDecision> {
    const base = this.options.defaultRoutingPolicy ?? {
      primaryRegion: 'ap-northeast-2',
      allowedRegions: ['ap-northeast-2'],
      workloadClass: 'c.xlarge-arm',
    };
    const policy: RegionRoutingPolicy = {
      ...base,
      ...overridePolicy,
      allowedRegions: overridePolicy?.allowedRegions ?? base.allowedRegions,
      primaryRegion: overridePolicy?.primaryRegion ?? base.primaryRegion,
      workloadClass: overridePolicy?.workloadClass ?? base.workloadClass,
    };
    const snapshot = this.options.spotFeed ? await this.options.spotFeed.getSnapshot(signal) : null;
    return selectOptimalSpotPlacement(snapshot, policy, this.now());
  }

  async uploadAcceptanceSpec(task: DeliveryTask, signal?: AbortSignal): Promise<{ s3Key: string; sha256: string }> {
    const s3Key = `acceptance/${task.id}.json`;
    const uploaded = await this.options.s3.putObject(
      s3Key,
      Buffer.from(JSON.stringify(task.acceptance), 'utf8'),
      'application/json',
      signal,
    );
    return { s3Key, sha256: uploaded.sha256 };
  }

  async getTaskBundleBytes(task: DeliveryTask, signal?: AbortSignal): Promise<Uint8Array> {
    if (!task.bundle?.s3Key) {
      throw new DomainError('Delivery task bundle S3 key is missing', 404);
    }
    return this.options.s3.getObject(task.bundle.s3Key, task.bundle.bundleSha256, signal);
  }

  async getTaskCheckpointBytes(task: DeliveryTask, signal?: AbortSignal): Promise<Uint8Array | null> {
    if (!task.latestCheckpointRef) return null;
    return this.options.s3.getObject(task.latestCheckpointRef, undefined, signal);
  }

  async uploadWorkerPatch(
    taskId: string,
    runId: string,
    patch: string,
    expectedSha256: string,
    signal?: AbortSignal,
  ): Promise<{ patchS3Key: string; patchSha256: string }> {
    if (!/^[a-f0-9]{64}$/i.test(expectedSha256)) {
      throw new DomainError('Invalid worker patchSha256', 400);
    }
    const patchBytes = Buffer.from(patch, 'utf8');
    const actualSha = createHash('sha256').update(patchBytes).digest('hex');
    if (actualSha !== expectedSha256.toLowerCase()) {
      throw new DomainError('Uploaded patch SHA-256 mismatch', 400);
    }
    const patchS3Key = `patches/${taskId}/${runId}.patch`;
    const uploaded = await this.options.s3.putObject(patchS3Key, patchBytes, 'text/x-diff', signal);
    return { patchS3Key, patchSha256: uploaded.sha256 };
  }

  async uploadWorkerCheckpoint(
    taskId: string,
    runId: string,
    checkpointJson: string,
    signal?: AbortSignal,
  ): Promise<{ checkpointS3Key: string; sha256: string }> {
    const checkpointS3Key = `sessions/${taskId}/${runId}.json`;
    const uploaded = await this.options.s3.putObject(
      checkpointS3Key,
      Buffer.from(checkpointJson, 'utf8'),
      'application/json',
      signal,
    );
    return { checkpointS3Key, sha256: uploaded.sha256 };
  }

  async recordWorkerCompletion(
    taskId: string,
    runId: string,
    patchS3Key: string,
    patchSha256: string,
    signal?: AbortSignal,
  ): Promise<{ ecsTaskArn: string }> {
    const expectedKey = `patches/${taskId}/${runId}.patch`;
    if (patchS3Key !== expectedKey) {
      throw new Error('Worker patchS3Key does not match canonical run path');
    }
    if (!/^[a-f0-9]{64}$/i.test(patchSha256)) {
      throw new Error('Invalid worker patchSha256');
    }
    return this.dispatchVerifier(taskId, runId, patchS3Key, signal);
  }

  async dispatchWorker(
    taskId: string,
    signal?: AbortSignal,
    options?: { excludeRegions?: string[] },
  ): Promise<DispatchResult> {
    const current = await this.options.store.get(taskId);
    if (current.provider === 'agy' && this.agyDispatchMode !== 'spot') {
      throw new DomainError(
        'agy provider cannot be dispatched to ephemeral ECS Fargate Spot workers in non-spot mode; use the persistent or self-hosted agy worker to pull/claim this task',
        409,
      );
    }
    if (!current.bundle?.s3Key) {
      throw new Error('Delivery task requires an S3 bundle manifest before ECS dispatch');
    }

    let placement: RegionPlacementDecision | undefined;
    const routing = current.routing ?? this.options.defaultRoutingPolicy;
    if (routing && this.options.spotFeed) {
      const snapshot = await this.options.spotFeed.getSnapshot(signal);
      const mergedExcluded = [
        ...(routing.excludeRegions ?? []),
        ...(options?.excludeRegions ?? []),
      ];
      placement = selectOptimalSpotPlacement(
        snapshot,
        {
          ...routing,
          ...(mergedExcluded.length ? { excludeRegions: [...new Set(mergedExcluded)] } : {}),
        },
        this.now(),
      );
      await this.options.store.recordPlacementDecision(taskId, placement);
    }

    const runId = `run-${randomUUID()}`;
    const workerId = `ecs-spot-${placement?.selectedRegion ?? 'primary'}-${runId.slice(4, 12)}`;
    const started = await this.options.store.startIteration(taskId, workerId, runId);

    const launched = await this.options.ecs.launchWorkload(
      {
        kind: 'worker',
        taskId: started.id,
        runId,
        iteration: started.currentIteration,
        bundleS3Key: current.bundle.s3Key,
        bundleSha256: current.bundle.bundleSha256,
        acceptanceDigest: started.acceptance.digest,
        ...(started.latestCheckpointRef ? { checkpointS3Key: started.latestCheckpointRef } : {}),
        ...(placement ? { targetRegion: placement.selectedRegion, targetAzId: placement.selectedAzId } : {}),
      },
      signal,
    );
    await this.options.store.recordActiveEcsTask(started.id, runId, launched.taskArn);
    return { task: started, runId, ecsTaskArn: launched.taskArn, ...(placement ? { placement } : {}) };
  }

  /**
   * Wakes the single AWS persistent Fargate+EFS `agy` worker when a queued `agy` delivery task is ready.
   * Never dispatches `agy` to ephemeral Fargate Spot; returns `null` when only self-hosted workers are used.
   */
  async wakePersistentAgyWorker(
    taskId: string,
    signal?: AbortSignal,
  ): Promise<{ action: 'started' | 'already_running'; taskArn: string } | null> {
    if (!this.options.persistentAgyWorker) return null;
    const task = await this.options.store.get(taskId);
    if (task.provider !== 'agy' || task.status !== 'queued') return null;
    return this.options.persistentAgyWorker.ensureRunning(task.id, signal);
  }

  async dispatchVerifier(
    taskId: string,
    runId: string,
    patchS3Key: string,
    signal?: AbortSignal,
  ): Promise<{ ecsTaskArn: string }> {
    const task = await this.options.store.get(taskId);
    if (task.status !== 'running' || task.activeRunId !== runId) {
      throw new Error('Cannot dispatch verifier: task is not running for this runId');
    }
    if (!task.bundle?.s3Key) {
      throw new Error('Delivery task bundle S3 key is missing');
    }
    const launched = await this.options.ecs.launchWorkload(
      {
        kind: 'verifier',
        taskId: task.id,
        runId,
        iteration: task.currentIteration,
        bundleS3Key: task.bundle.s3Key,
        bundleSha256: task.bundle.bundleSha256,
        acceptanceDigest: task.acceptance.digest,
        patchS3Key,
        ...(task.activeRegion ? { targetRegion: task.activeRegion } : {}),
      },
      signal,
    );
    await this.options.store.recordActiveEcsTask(task.id, runId, launched.taskArn);
    return { ecsTaskArn: launched.taskArn };
  }

  async handleSpotInterruption(
    taskId: string,
    runId: string,
    checkpointS3Key: string,
    reason: string,
    signal?: AbortSignal,
  ): Promise<{ task: DeliveryTask; redispatched?: DispatchResult }> {
    const interruptedRegion = (await this.options.store.get(taskId)).activeRegion;
    const updated = await this.options.store.recordSpotInterruption(taskId, runId, checkpointS3Key, reason);
    if (updated.status === 'queued') {
      // Automatically exclude the interrupted region so multi-region failover picks the next best region.
      const redispatched = await this.dispatchWorker(taskId, signal, {
        ...(interruptedRegion ? { excludeRegions: [interruptedRegion] } : {}),
      });
      return { task: redispatched.task, redispatched };
    }
    return { task: updated };
  }

  async handleVerification(
    taskId: string,
    attestation: VerificationAttestation,
    patchS3Key: string,
    signal: AbortSignal,
  ): Promise<{
    task: DeliveryTask;
    publication?: DraftPrPublication;
    retried?: DispatchResult;
  }> {
    const updated = await this.options.store.recordVerification(taskId, attestation);

    if (updated.status === 'queued') {
      // Persistent or self-hosted agy tasks wait in `queued` to claim the next Ralph loop iteration.
      if (updated.provider === 'agy' && this.agyDispatchMode !== 'spot') {
        if (this.agyDispatchMode === 'persistent') {
          const woken = await this.wakePersistentAgyWorker(taskId, signal).catch((error) => {
            console.error(
              `Persistent agy worker wake failed on retry for ${taskId}: ${error instanceof Error ? error.message : String(error)}`,
            );
            return null;
          });
          if (woken) {
            console.log(
              JSON.stringify({
                event: 'hivemind.delivery.persistent_agy_woken',
                taskId,
                action: woken.action,
                ecsTaskArn: woken.taskArn,
              }),
            );
          }
        }
        return { task: updated };
      }
      // Failed verification within maxIterations -> automatically launch next Ralph loop iteration.
      const retried = await this.dispatchWorker(taskId, signal);
      return { task: retried.task, retried };
    }

    if (updated.status !== 'verified' || !updated.latestAttestation) {
      return { task: updated };
    }
    try {
      return await this.publishVerified(taskId, signal, patchS3Key);
    } catch (error) {
      // The verification is already stored; a failed publication leaves the task verified so it can be retried.
      return { task: await this.recordPublicationFailure(taskId, error) };
    }
  }

  /**
   * Publishes the Draft PR of a verified task (and auto-merges it when the task allows). Used right after
   * verification and to retry a publication that failed; the patch is the one the verifier checked.
   */
  async publishVerified(
    taskId: string,
    signal: AbortSignal,
    patchKey?: string,
  ): Promise<{ task: DeliveryTask; publication?: DraftPrPublication }> {
    const updated = await this.options.store.get(taskId);
    if (updated.status !== 'verified' || !updated.latestAttestation || updated.publication) {
      throw new DomainError(`Only a verified task without a Draft PR can be published (state ${updated.status})`, 409);
    }
    const verifiedAttestation = updated.latestAttestation;
    const patchS3Key = patchKey ?? `patches/${taskId}/${verifiedAttestation.runId}.patch`;

    if (!updated.bundle?.s3Key) {
      throw new Error('Cannot publish Draft PR: bundle S3 key missing');
    }

    // Download verified bundle and patch with SHA-256 checks; never execute model code here.
    const scratch = await mkdtemp(join(this.workRoot, 'hivemind-pub-'));
    try {
      const bundleBytes = await this.options.s3.getObject(
        updated.bundle.s3Key,
        updated.bundle.bundleSha256,
        signal,
      );
      const patchBytes = await this.options.s3.getObject(patchS3Key, verifiedAttestation.patchSha256, signal);
      const patchText = Buffer.from(patchBytes).toString('utf8');
      const actualPatchSha = createHash('sha256').update(patchText, 'utf8').digest('hex');
      if (actualPatchSha !== verifiedAttestation.patchSha256) {
        throw new Error('Downloaded patch SHA-256 does not match attestation');
      }

      if (!patchText.trim() || pathsInPatch(patchText).length === 0) {
        const reason = 'Verified with no file changes (completed_noop); skipped Draft PR creation.';
        const completed = await this.options.store.recordNoopCompletion(taskId, reason);
        console.log(JSON.stringify({ event: 'hivemind.delivery.completed_noop', taskId, runId: verifiedAttestation.runId }));
        return { task: completed };
      }

      const bundlePath = join(scratch, 'pinned.bundle');
      await writeFile(bundlePath, bundleBytes);

      const resolvedGithub = this.options.githubFactory
        ? await this.options.githubFactory({
            task: updated,
            bundlePath,
            expectedBundleSha256: updated.bundle.bundleSha256,
            workRoot: scratch,
            signal,
          })
        : { port: this.options.github!, redactSecrets: [] };

      let publication: DraftPrPublication;
      try {
        publication = await publishVerifiedDraftPr(
          {
            task: updated,
            attestation: verifiedAttestation,
            bundlePath,
            expectedBundleSha256: updated.bundle.bundleSha256,
            patch: patchText,
            workRoot: scratch,
            github: resolvedGithub.port,
            ...(updated.latestWorkerSummary ? { workerSummary: updated.latestWorkerSummary } : {}),
            redactSecrets: [...(this.options.redactSecrets ?? []), ...(resolvedGithub.redactSecrets ?? [])],
            now: this.now,
          },
          signal,
        );
      } catch (error) {
        // Git and GitHub errors can echo the installation token; keep it out of events and logs.
        let message = error instanceof Error ? error.message : String(error);
        for (const secret of resolvedGithub.redactSecrets ?? []) {
          if (secret) message = message.split(secret).join('[REDACTED]');
        }
        throw new Error(message);
      }

      const published = await this.options.store.recordDraftPrPublication(taskId, publication);
      if (published.delivery.autoMerge) {
        const merged = await this.autoMerge(published, patchText, resolvedGithub.port, signal);
        return { task: merged, publication };
      }
      return { task: published, publication };
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  /**
   * Auto-merge (issue #20): merges a verified Draft PR into the base branch unless the change touches a
   * protected path. A refusal is recorded, reported, and handed to `onAutoMergeRefused` (which stops the
   * periodic trigger) so a change to a safety mechanism never lands without a person.
   *
   * A merge conflict with the base branch is different: another change landed first, so the task is
   * cancelled, its PR is closed, and the trigger keeps running to try again from the new base branch.
   */
  private async autoMerge(task: DeliveryTask, patch: string, github: GitHubDraftPrPort, signal: AbortSignal): Promise<DeliveryTask> {
    const refuse = async (reason: string, touched: string[] = []) => {
      const refused = await this.options.store.recordAutoMerge(task.id, { outcome: 'refused', reason, touchedProtectedPaths: touched });
      await this.options.notify?.('auto_merge_refused', `HIVEMIND auto-merge refused: ${task.delivery.repository}`, `Task ${task.id} (${task.publication?.prUrl ?? ''}) was not merged: ${reason}${touched.length ? ` Paths: ${touched.slice(0, 20).join(', ')}` : ''}`);
      await this.options.onAutoMergeRefused?.(refused, reason);
      return refused;
    };
    if (!this.options.store.autoMergeAllowed(task)) return refuse('The repository is not allowed to auto-merge on this Control Plane.');
    const touched = touchedProtectedPaths(pathsInPatch(patch), task.delivery.protectedPaths ?? []);
    if (touched.length) return refuse('The change touches protected paths.', touched);
    if (!github.mergePullRequest || !task.publication) return refuse('This GitHub connection cannot merge pull requests.');
    try {
      const { mergeCommitSha } = await github.mergePullRequest(
        { repository: task.delivery.repository, prNumber: task.publication.prNumber, expectedHeadSha: task.publication.commitSha, title: task.title },
        signal,
      );
      return await this.options.store.recordAutoMerge(task.id, { outcome: 'merged', mergeCommitSha });
    } catch (error) {
      if (isMergeConflictError(error)) return this.cancelConflicted(task, github, signal);
      return refuse(`GitHub merge failed: ${error instanceof Error ? error.message.slice(0, 300) : String(error)}`);
    }
  }

  private async cancelConflicted(task: DeliveryTask, github: GitHubDraftPrPort, signal: AbortSignal): Promise<DeliveryTask> {
    const reason = 'The pull request conflicts with the base branch; another change landed first.';
    await this.options.store.recordAutoMerge(task.id, { outcome: 'refused', reason });
    const cancelled = await this.options.store.cancel(task.id, `${reason} The trigger runs again from the new base branch.`);
    let closeError: string | null = null;
    if (github.closePullRequest && task.publication) {
      try {
        const comment =
          `HIVEMIND auto-merge conflict: base branch \`${task.delivery.baseBranch}\` moved ahead while task \`${task.id}\` was running, so this PR could not be cleanly merged. ` +
          `Closing this stale PR and deleting branch \`${task.publication.branchName}\`. The autonomy trigger stays enabled and will retry from the latest \`${task.delivery.baseBranch}\`.`;
        await github.closePullRequest(
          { repository: task.delivery.repository, prNumber: task.publication.prNumber, branchName: task.publication.branchName, comment },
          signal,
        );
      } catch (error) {
        closeError = (error instanceof Error ? error.message : String(error)).slice(0, 200);
      }
    }
    console.log(JSON.stringify({ event: 'hivemind.delivery.auto_merge_conflict', taskId: task.id, prNumber: task.publication?.prNumber ?? null, closeError }));
    await this.options.notify?.(
      'auto_merge_conflict',
      `HIVEMIND auto-merge conflict: ${task.delivery.repository}`,
      `Task ${task.id} (${task.publication?.prUrl ?? ''}) conflicted with the base branch and was cancelled. The trigger stays enabled.${closeError ? ` The PR could not be closed: ${closeError}` : ''}`,
    );
    return cancelled;
  }

  /** Stores and logs why a publication failed, without secrets; returns the still-verified task. */
  async recordPublicationFailure(taskId: string, error: unknown): Promise<DeliveryTask> {
    let reason = error instanceof Error ? error.message : String(error);
    for (const secret of this.options.redactSecrets ?? []) {
      if (secret) reason = reason.split(secret).join('[REDACTED]');
    }
    reason = reason.slice(0, 1000);
    console.log(JSON.stringify({ event: 'hivemind.delivery.publication_failed', taskId, reason }));
    return await this.options.store.recordPublicationFailure(taskId, reason);
  }

  /**
   * Retries the auto-merge of a published task whose merge GitHub refused for a reason that may pass (an
   * outage, a draft that stayed a draft). A change that touches protected paths is never retried here.
   */
  async retryAutoMerge(taskId: string, signal: AbortSignal): Promise<DeliveryTask> {
    const task = await this.options.store.get(taskId);
    if (task.status !== 'draft_pr_published' || task.waitReason !== 'auto_merge_refused' || !task.delivery.autoMerge || !task.publication || !task.latestAttestation || !task.bundle?.s3Key) {
      throw new DomainError(`Only a published task whose auto-merge was refused can be retried (state ${task.status})`, 409);
    }
    const patchBytes = await this.options.s3.getObject(`patches/${taskId}/${task.latestAttestation.runId}.patch`, task.latestAttestation.patchSha256, signal);
    const patchText = Buffer.from(patchBytes).toString('utf8');
    if (createHash('sha256').update(patchText, 'utf8').digest('hex') !== task.latestAttestation.patchSha256) {
      throw new Error('Downloaded patch SHA-256 does not match attestation');
    }
    const touched = touchedProtectedPaths(pathsInPatch(patchText), task.delivery.protectedPaths ?? []);
    if (touched.length) {
      throw new DomainError(`The change touches protected paths and needs a person: ${touched.slice(0, 20).join(', ')}`, 409);
    }
    const scratch = await mkdtemp(join(this.workRoot, 'hivemind-merge-'));
    try {
      const bundlePath = join(scratch, 'pinned.bundle');
      await writeFile(bundlePath, await this.options.s3.getObject(task.bundle.s3Key, task.bundle.bundleSha256, signal));
      const resolvedGithub = this.options.githubFactory
        ? await this.options.githubFactory({ task, bundlePath, expectedBundleSha256: task.bundle.bundleSha256, workRoot: scratch, signal })
        : { port: this.options.github!, redactSecrets: [] };
      return await this.autoMerge(task, patchText, resolvedGithub.port, signal);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  /**
   * Finds `running` tasks whose ECS task (worker or verifier) stopped or is unknown to ECS, and fails them.
   * Without this a task whose worker was killed before it could report stays `running` forever.
   * A task without a recorded ECS task (created before the field existed) is left alone.
   */
  async reconcileRunningTasks(signal?: AbortSignal): Promise<DeliveryReconcileResult> {
    await this.options.store.expireLeases();
    const graceMs = this.options.orphanGraceMs ?? 120_000;
    const running = (await this.options.store.list()).filter((t) => t.status === 'running' && t.activeRunId);
    const result: DeliveryReconcileResult = { checked: running.length, failed: [], untouched: [] };
    const describe = this.options.ecs.describeTask?.bind(this.options.ecs);
    for (const task of running) {
      if (!task.activeEcsTaskArn) {
        result.untouched.push({ taskId: task.id, reason: 'no ECS task recorded; cancel the task if its worker is gone' });
        continue;
      }
      if (!describe) {
        result.untouched.push({ taskId: task.id, reason: 'ECS task status lookup is not configured' });
        continue;
      }
      let status: Awaited<ReturnType<typeof describe>>;
      try {
        status = await describe(task.activeEcsTaskArn, signal);
      } catch (error) {
        result.untouched.push({
          taskId: task.id,
          reason: `ECS task status lookup failed: ${(error instanceof Error ? error.message : String(error)).slice(0, 200)}`,
        });
        continue;
      }
      if (status && status.lastStatus !== 'STOPPED') {
        result.untouched.push({ taskId: task.id, reason: `ECS task is ${status.lastStatus}` });
        continue;
      }
      const idleMs = this.now() - Date.parse(task.updatedAt);
      if (idleMs < graceMs) {
        result.untouched.push({ taskId: task.id, reason: `ECS task ended ${Math.round(idleMs / 1000)}s ago; within the hand-off grace period` });
        continue;
      }
      const reason = status
        ? `ECS task stopped without reporting a result (${[status.stopCode, status.exitCode !== null ? `exit ${status.exitCode}` : null, status.stoppedReason].filter(Boolean).join('; ') || 'no stop detail'})`
        : 'ECS task is no longer known to ECS and never reported a result';
      const updated = await this.options.store.failOrphanedRun(task.id, task.activeRunId!, reason);
      if (updated.status === 'failed' && updated.failureReason === reason) {
        result.failed.push({ taskId: task.id, title: task.title, reason });
      }
    }
    return result;
  }

  /** Cancels a task and asks ECS to stop the task that executes it, so no worker keeps running. */
  async cancelTask(taskId: string, reason: string): Promise<{ task: DeliveryTask; stoppedEcsTask: boolean; stopError: string | null }> {
    const before = await this.options.store.get(taskId);
    const cancelled = await this.options.store.cancel(taskId, reason);
    let stoppedEcsTask = false;
    let stopError: string | null = null;
    if (before.status === 'running' && before.activeEcsTaskArn) {
      try {
        await this.options.ecs.stop(before.activeEcsTaskArn);
        stoppedEcsTask = true;
      } catch (error) {
        stopError = (error instanceof Error ? error.message : String(error)).slice(0, 200);
      }
    }
    return { task: cancelled, stoppedEcsTask, stopError };
  }
}

export interface DeliveryReconcileResult {
  checked: number;
  failed: { taskId: string; title: string; reason: string }[];
  untouched: { taskId: string; reason: string }[];
}
