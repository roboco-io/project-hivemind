export interface AgySsmLoginOptions {
  profile: string;
  region: string;
  stackName: string;
  cluster?: string;
  taskDefinition?: string;
  taskFamily?: string;
  subnets?: string[];
  securityGroup?: string;
  containerName: string;
  loginCommand: string;
  loginTimeoutSec: number;
  readyTimeoutMs: number;
  pollIntervalMs: number;
  keepRunning: boolean;
  dryRun: boolean;
}

export interface AgySsmLoginSystem {
  awsJson(args: string[]): unknown;
  runInteractiveAws(args: string[]): number;
  sleep(ms: number): Promise<void>;
  now(): number;
  log(line: string): void;
}

export interface AgySsmLoginResult {
  dryRun: boolean;
  cluster: string;
  taskDefinition: string;
  taskFamily: string;
  taskArn: string | null;
  startedTemporaryTask: boolean;
  stoppedTemporaryTask: boolean;
  exitCode: number;
}

export function parseAgySsmLoginArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): AgySsmLoginOptions & { help?: boolean } {
  const opts: AgySsmLoginOptions & { help?: boolean } = {
    profile: env.AWS_PROFILE?.trim() || 'roboco',
    region: env.HIVEMIND_AWS_REGION?.trim() || 'ap-northeast-2',
    stackName: env.HIVEMIND_AWS_STACK_NAME?.trim() || 'HivemindAwsRuntimeStack',
    ...(env.HIVEMIND_ECS_CLUSTER?.trim() ? { cluster: env.HIVEMIND_ECS_CLUSTER.trim() } : {}),
    ...(env.HIVEMIND_AGY_WORKER_TASK_DEF?.trim() ? { taskDefinition: env.HIVEMIND_AGY_WORKER_TASK_DEF.trim() } : {}),
    ...(env.HIVEMIND_AGY_WORKER_TASK_FAMILY?.trim() ? { taskFamily: env.HIVEMIND_AGY_WORKER_TASK_FAMILY.trim() } : {}),
    ...(env.HIVEMIND_WORKER_SUBNETS?.trim()
      ? { subnets: env.HIVEMIND_WORKER_SUBNETS.split(',').map((s) => s.trim()).filter(Boolean) }
      : {}),
    ...(env.HIVEMIND_AGY_WORKER_SECURITY_GROUPS?.trim()
      ? { securityGroup: env.HIVEMIND_AGY_WORKER_SECURITY_GROUPS.split(',')[0]!.trim() }
      : {}),
    containerName: 'agy-worker',
    loginCommand: 'agy acp --login',
    loginTimeoutSec: 1800,
    readyTimeoutMs: 180_000,
    pollIntervalMs: 3_000,
    keepRunning: false,
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const next = () => {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error(`Option ${arg} requires a value`);
      i += 1;
      return value;
    };
    switch (arg) {
      case '-h':
      case '--help':
        opts.help = true;
        break;
      case '--profile':
        opts.profile = next();
        break;
      case '--region':
        opts.region = next();
        break;
      case '--stack-name':
        opts.stackName = next();
        break;
      case '--cluster':
        opts.cluster = next();
        break;
      case '--task-def':
        opts.taskDefinition = next();
        break;
      case '--task-family':
        opts.taskFamily = next();
        break;
      case '--subnets':
        opts.subnets = next().split(',').map((s) => s.trim()).filter(Boolean);
        break;
      case '--security-group':
        opts.securityGroup = next();
        break;
      case '--login-timeout-sec': {
        const sec = Number(next());
        if (!Number.isSafeInteger(sec) || sec < 60 || sec > 7200) {
          throw new Error('--login-timeout-sec must be an integer between 60 and 7200');
        }
        opts.loginTimeoutSec = sec;
        break;
      }
      case '--keep-running':
        opts.keepRunning = true;
        break;
      case '--dry-run':
        opts.dryRun = true;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  return opts;
}

function resolveFromStackOutputs(
  options: AgySsmLoginOptions,
  system: AgySsmLoginSystem,
): {
  cluster: string;
  taskDefinition: string;
  taskFamily: string;
  subnets: string[];
  securityGroup: string;
} {
  const needsStack =
    !options.cluster ||
    !options.taskDefinition ||
    !options.taskFamily ||
    !options.subnets?.length ||
    !options.securityGroup;

  let outputs: Record<string, string> = {};
  if (needsStack) {
    const raw = system.awsJson([
      'cloudformation',
      'describe-stacks',
      '--stack-name',
      options.stackName,
      '--query',
      'Stacks[0].Outputs',
    ]) as Array<{ OutputKey?: string; OutputValue?: string }> | null;
    if (Array.isArray(raw)) {
      outputs = Object.fromEntries(
        raw
          .filter((entry): entry is { OutputKey: string; OutputValue: string } =>
            typeof entry.OutputKey === 'string' && typeof entry.OutputValue === 'string',
          )
          .map((entry) => [entry.OutputKey, entry.OutputValue]),
      );
    }
  }

  const cluster = options.cluster || outputs.ClusterName;
  const taskDefinition = options.taskDefinition || outputs.AgyWorkerTaskDefArn;
  const taskFamily = options.taskFamily || outputs.AgyWorkerTaskFamily;
  const subnets = options.subnets?.length
    ? options.subnets
    : (outputs.PublicSubnetIds ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const securityGroup = options.securityGroup || outputs.AgyWorkerSecurityGroupId;

  if (!cluster || !taskDefinition || !taskFamily || subnets.length === 0 || !securityGroup) {
    throw new Error(
      `Missing persistent agy worker stack outputs from ${options.stackName}. Deploy HivemindAwsRuntimeStack first or pass --cluster/--task-def/--task-family/--subnets/--security-group.`,
    );
  }
  return { cluster, taskDefinition, taskFamily, subnets, securityGroup };
}

function isExecuteCommandReady(described: unknown, containerName: string): { running: boolean; stoppedReason?: string } {
  const data = described as {
    tasks?: Array<{
      lastStatus?: string;
      stoppedReason?: string;
      containers?: Array<{
        name?: string;
        lastStatus?: string;
        managedAgents?: Array<{ name?: string; lastStatus?: string }>;
      }>;
    }>;
  };
  const task = data.tasks?.[0];
  if (!task) return { running: false };
  if (task.lastStatus === 'STOPPED' || task.lastStatus === 'DEPROVISIONING') {
    return { running: false, stoppedReason: task.stoppedReason || 'Task stopped before ECS Exec became ready' };
  }
  const container = task.containers?.find((c) => c.name === containerName);
  const execAgent = container?.managedAgents?.find((a) => a.name === 'ExecuteCommandAgent');
  return {
    running: task.lastStatus === 'RUNNING' && container?.lastStatus === 'RUNNING' && execAgent?.lastStatus === 'RUNNING',
  };
}

/**
 * Orchestrates 1-time AWS SSM (ECS Exec) out-of-band OAuth login (`agy acp --login`) on the
 * persistent Fargate + KMS EFS Antigravity worker without opening any public inbound ports.
 */
export async function runAgySsmOobLogin(
  options: AgySsmLoginOptions,
  system: AgySsmLoginSystem,
): Promise<AgySsmLoginResult> {
  const resolved = resolveFromStackOutputs(options, system);

  const listed = system.awsJson([
    'ecs',
    'list-tasks',
    '--cluster',
    resolved.cluster,
    '--family',
    resolved.taskFamily,
    '--desired-status',
    'RUNNING',
  ]) as { taskArns?: string[] };
  const existingTaskArn = listed.taskArns?.[0] ?? null;

  if (options.dryRun) {
    system.log(`[dry-run] Cluster: ${resolved.cluster}, TaskFamily: ${resolved.taskFamily}`);
    if (existingTaskArn) {
      system.log(`[dry-run] Would attach to running task ${existingTaskArn} via aws ecs execute-command.`);
    } else {
      system.log(
        `[dry-run] Would start temporary Fargate task (${resolved.taskDefinition}) with --enable-execute-command, run "${options.loginCommand}", and stop the temporary task on exit.`,
      );
    }
    return {
      dryRun: true,
      cluster: resolved.cluster,
      taskDefinition: resolved.taskDefinition,
      taskFamily: resolved.taskFamily,
      taskArn: existingTaskArn,
      startedTemporaryTask: false,
      stoppedTemporaryTask: false,
      exitCode: 0,
    };
  }

  let taskArn = existingTaskArn;
  let startedTemporaryTask = false;
  let stoppedTemporaryTask = false;

  if (!taskArn) {
    system.log(`Starting temporary Fargate task (${resolved.taskFamily}) for 1-time SSM OOB login...`);
    const networkConfig = JSON.stringify({
      awsvpcConfiguration: {
        subnets: resolved.subnets,
        securityGroups: [resolved.securityGroup],
        assignPublicIp: 'ENABLED',
      },
    });
    const overrides = JSON.stringify({
      containerOverrides: [
        {
          name: options.containerName,
          command: ['sh', '-c', `sleep ${options.loginTimeoutSec}`],
        },
      ],
    });
    const started = system.awsJson([
      'ecs',
      'run-task',
      '--cluster',
      resolved.cluster,
      '--task-definition',
      resolved.taskDefinition,
      '--launch-type',
      'FARGATE',
      '--enable-execute-command',
      '--started-by',
      'hivemind-agy-ssm-login',
      '--network-configuration',
      networkConfig,
      '--overrides',
      overrides,
      '--tags',
      'key=hivemind:kind,value=persistent-agy-ssm-login',
    ]) as { tasks?: Array<{ taskArn?: string }> };
    taskArn = started.tasks?.[0]?.taskArn ?? null;
    if (!taskArn) {
      throw new Error('AWS ECS run-task did not return a taskArn for the persistent agy login session');
    }
    startedTemporaryTask = true;
  } else {
    system.log(`Attaching to already-running persistent agy worker task: ${taskArn}`);
  }

  let exitCode = 1;
  try {
    const deadline = system.now() + options.readyTimeoutMs;
    while (true) {
      const described = system.awsJson([
        'ecs',
        'describe-tasks',
        '--cluster',
        resolved.cluster,
        '--tasks',
        taskArn,
      ]);
      const state = isExecuteCommandReady(described, options.containerName);
      if (state.stoppedReason) {
        throw new Error(`Persistent agy login task stopped unexpectedly: ${state.stoppedReason}`);
      }
      if (state.running) break;
      if (system.now() >= deadline) {
        throw new Error(`Timed out waiting for ECS Exec agent on ${taskArn} to become RUNNING`);
      }
      await system.sleep(options.pollIntervalMs);
    }

    system.log('');
    system.log('Starting interactive AWS SSM (ECS Exec) OOB login session (no port forwarding required):');
    system.log('1. Copy the Google OAuth URL printed by `agy acp --login` and open it in your local browser.');
    system.log('2. Complete sign-in, copy the out-of-band authorization code, and paste it back into this terminal.');
    system.log('3. OAuth credentials are saved directly to KMS-encrypted EFS (/agy-home/.gemini, mode 0700).');
    system.log('');

    exitCode = system.runInteractiveAws([
      'ecs',
      'execute-command',
      '--cluster',
      resolved.cluster,
      '--task',
      taskArn,
      '--container',
      options.containerName,
      '--interactive',
      '--command',
      options.loginCommand,
    ]);
  } finally {
    if (startedTemporaryTask && !options.keepRunning && taskArn) {
      system.log(`Stopping temporary login task ${taskArn} to return idle compute to $0/hr...`);
      try {
        system.awsJson([
          'ecs',
          'stop-task',
          '--cluster',
          resolved.cluster,
          '--task',
          taskArn,
          '--reason',
          'Completed 1-time SSM OOB login',
        ]);
        stoppedTemporaryTask = true;
      } catch (error) {
        system.log(
          `Warning: failed to stop temporary login task ${taskArn}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  return {
    dryRun: false,
    cluster: resolved.cluster,
    taskDefinition: resolved.taskDefinition,
    taskFamily: resolved.taskFamily,
    taskArn,
    startedTemporaryTask,
    stoppedTemporaryTask,
    exitCode,
  };
}
