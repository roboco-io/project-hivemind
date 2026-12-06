import { setTimeout as delay } from 'node:timers/promises';
import { runOnce } from './worker.js';
import { runDeliveryLoop } from './delivery-worker.js';
import { loadWorkerSettings } from './config.js';
import { getAdapter } from '../../../packages/adapters/src/index.js';

const controller = new AbortController();
process.once('SIGINT', () => controller.abort());
process.once('SIGTERM', () => controller.abort());

const settings = loadWorkerSettings(process.env);
const once = process.argv.includes('--once');

if (settings.workerMode === 'delivery') {
  if (settings.provider === 'mock' || !settings.delivery) {
    throw new Error('Delivery worker mode requires a configured non-mock provider');
  }
  const deliveryConfig = {
    apiUrl: settings.apiUrl,
    workerId: settings.workerId,
    workerToken: settings.workerToken,
    provider: settings.provider,
    cliCommand: settings.delivery.cliCommand,
    model: settings.delivery.model,
    mode: settings.delivery.mode,
    outputFormat: settings.delivery.outputFormat,
    sandbox: settings.delivery.sandbox,
    requireSandbox: settings.delivery.requireSandbox,
    requireAuthStore: settings.delivery.requireAuthStore,
    strictAuthEnv: settings.delivery.strictAuthEnv,
    authHome: settings.delivery.authHome,
    authLockFile: settings.delivery.authLockFile,
    timeoutMs: settings.delivery.timeoutMs,
    leaseMs: settings.delivery.leaseMs,
    heartbeatMs: settings.delivery.heartbeatMs,
    workRoot: settings.delivery.workRoot,
  };
  try {
    await runDeliveryLoop(deliveryConfig, {
      once,
      pollMs: settings.delivery.pollMs,
      idleTimeoutMs: settings.delivery.idleTimeoutMs,
      maxLifetimeMs: settings.delivery.maxLifetimeMs,
      exitOnAuthExpired: settings.delivery.exitOnAuthExpired,
      signal: controller.signal,
      onLog: (msg) => console.log(msg),
      onError: (msg) => console.error(msg),
    });
  } catch (error) {
    if (!controller.signal.aborted) {
      console.error(error instanceof Error ? error.message : 'Delivery worker execution failed.');
      process.exitCode = 1;
    }
  }
} else {
  const config = { ...settings, adapter: getAdapter(settings.provider, settings.codex ?? settings.claude ?? settings.agy) };
  do {
    try {
      const processed = await runOnce(config, controller.signal);
      console.log(processed ? `${settings.provider} task result submitted to control plane.` : 'No approved task available.');
    } catch (error) {
      if (controller.signal.aborted) break;
      console.error(error instanceof Error ? error.message : 'Worker execution failed.');
      if (once) process.exitCode = 1;
    }
    if (once || controller.signal.aborted) break;
    await delay(2000, undefined, { signal: controller.signal }).catch(() => undefined);
  } while (!controller.signal.aborted);
}
