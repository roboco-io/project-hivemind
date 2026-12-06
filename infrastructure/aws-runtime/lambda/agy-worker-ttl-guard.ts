import type { AwsEcsCredentials } from '../../../packages/adapters/src/aws-ecs-driver.ts';
import { sweepExpiredAgyWorkerTasks } from '../../../packages/adapters/src/aws-persistent-agy-driver.ts';

/**
 * Persistent Antigravity (`agy`) Worker TTL Guard Lambda (EventBridge, every 5 minutes).
 * Stops any `agy-worker` ECS Fargate task whose runtime exceeds HIVEMIND_AGY_MAX_LIFETIME_MS,
 * guaranteeing bounded compute cost even if the Control Plane is stopped or an SSM login session hangs.
 */
function lambdaCredentials(): AwsEcsCredentials {
  const accessKeyId = process.env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;
  if (!accessKeyId || !secretAccessKey) throw new Error('Lambda execution role credentials are missing');
  return {
    accessKeyId,
    secretAccessKey,
    ...(process.env.AWS_SESSION_TOKEN ? { sessionToken: process.env.AWS_SESSION_TOKEN } : {}),
  };
}

export async function handler(): Promise<{ ok: boolean; summary: unknown }> {
  const region = process.env.HIVEMIND_AWS_REGION?.trim() || 'ap-northeast-2';
  const clusterArn = process.env.HIVEMIND_ECS_CLUSTER_ARN?.trim();
  const taskFamily = process.env.HIVEMIND_AGY_WORKER_TASK_FAMILY?.trim();
  const maxLifetimeMs = Number(process.env.HIVEMIND_AGY_MAX_LIFETIME_MS ?? '7200000');
  if (!clusterArn || !taskFamily) {
    throw new Error('HIVEMIND_ECS_CLUSTER_ARN and HIVEMIND_AGY_WORKER_TASK_FAMILY are required');
  }
  const summary = await sweepExpiredAgyWorkerTasks({
    region,
    allowedRegions: [region],
    clusterArn,
    taskFamily,
    maxLifetimeMs,
    credentials: lambdaCredentials,
  });
  const ok = summary.errors.length === 0;
  console.log(JSON.stringify({ event: 'hivemind.agy_worker_ttl_guard.sweep', ok, summary }));
  return { ok, summary };
}
