import {projectAutonomousCloudResponse,validateAutonomousCloudRequest,type AutonomousCloudProxy} from './autonomous-cloud-proxy.js';
import {handleAutonomousExternalApi,type AutonomousExternalService} from './autonomous-external-api.js';
import {createAutonomousStore} from '../../../packages/core/src/autonomous-store.js';
import {createAutonomousApiService,handleAutonomousApi} from './autonomous-api.js';
import {handleToolAuditApi} from './autonomous-tool-audit-api.js';
import {createToolAuditStore} from '../../../packages/core/src/autonomous-tool-audit-sql.ts';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import Fastify, { type FastifyRequest, type FastifyReply } from 'fastify';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { HiveStore, DomainError, equalSecret, text } from '../../../packages/core/src/store.js';
import { DeliveryStore } from '../../../packages/core/src/delivery.js';
import { ComputeStore } from '../../../packages/core/src/compute.js';
import type { ComputeRepository } from '../../../packages/core/src/compute-repository.js';
import { ProjectStore, type ProjectRepository } from '../../../packages/core/src/projects.js';
import type { DeliveryRepository } from '../../../packages/core/src/delivery-repository.js';
import {
  AgentCollabService,
  SqliteCollaborationRepository,
  type CollaborationStoragePort,
} from '../../../packages/core/src/agent-collab.js';
import type { HostAuthContext } from './auth.js';
import { registerCollabRoutes } from './collab-api.js';
import type { CollabOrchestrator } from './collab-orchestrator.js';
import { registerDeliveryRoutes } from './delivery-api.js';
import { registerComputeRoutes } from './compute-api.js';
import { collectApprovalDecisions, registerProjectRoutes } from './projects-api.js';
import { registerAgentCredentialRoutes, type AgentCredentialsApiOptions } from './agent-access-api.js';
import { registerNotificationRoutes, type NotificationGate } from './notifications-api.js';
import { registerAutonomyRoutes } from './autonomy-api.js';
import type { AutonomyDispatcher } from './autonomy-dispatcher.js';
import { AutonomyTriggerStore, type AutonomyTriggerRepository } from '../../../packages/core/src/autonomy-trigger.js';
import type { DeliveryTask } from '../../../packages/contracts/src/delivery.js';
import type { ComputeJob } from '../../../packages/contracts/src/compute.js';
import type { DeliveryOrchestrator } from './delivery-orchestrator.js';
import type { ComputeOrchestrator } from './compute-orchestrator.js';
import type { CreateTask, RunResult, RepositoryPolicy, Provider, Runtime } from '../../../packages/contracts/src/index.js';
import type { CloudControl } from '../../../packages/contracts/src/cloudflare.js';

import {projectTeamResponse,type CloudWorkflowControl} from '../../../packages/contracts/src/workflow.js';

const gzipAsync = promisify(gzip);

/**
 * Strips bulky per-file SHA-256 manifests and long historical blobs from delivery tasks inside
 * `/api/monitor/snapshot` so 1,000+ autonomous tasks transfer in sub-second time over SSM tunnels
 * while keeping every status, PR link, cost, placement, and approval record intact.
 */
function slimDeliveryTaskForMonitor(task: DeliveryTask): DeliveryTask {
  return {
    ...task,
    instructions: task.instructions.length > 600 ? `${task.instructions.slice(0, 600)}…` : task.instructions,
    acceptance: {
      baseCommit: task.acceptance.baseCommit,
      testCommand: task.acceptance.testCommand,
      digest: task.acceptance.digest,
      files: [],
    },
    delivery: {
      mode: task.delivery.mode,
      repository: task.delivery.repository,
      baseBranch: task.delivery.baseBranch,
      branchPrefix: task.delivery.branchPrefix,
      autoMerge: task.delivery.autoMerge,
    },
    latestWorkerSummary:
      task.latestWorkerSummary && task.latestWorkerSummary.length > 600
        ? `${task.latestWorkerSummary.slice(0, 600)}…`
        : task.latestWorkerSummary,
    attestations: [],
    latestAttestation: task.latestAttestation
      ? {
          ...task.latestAttestation,
          summary:
            task.latestAttestation.summary.length > 600
              ? `${task.latestAttestation.summary.slice(0, 600)}…`
              : task.latestAttestation.summary,
        }
      : null,
    publication: task.publication
      ? {
          ...task.publication,
          ...(task.publication.changeSummary
            ? {
                changeSummary: {
                  ...task.publication.changeSummary,
                  files: task.publication.changeSummary.files.slice(0, 20),
                  workerSummary:
                    task.publication.changeSummary.workerSummary.length > 600
                      ? `${task.publication.changeSummary.workerSummary.slice(0, 600)}…`
                      : task.publication.changeSummary.workerSummary,
                },
              }
            : {}),
        }
      : null,
  };
}

function slimComputeJobForMonitor(job: ComputeJob): ComputeJob {
  const { inputs, verifierInputs, ...computeRest } = job.compute;
  return {
    ...job,
    compute: {
      ...computeRest,
      ...(inputs ? { inputs: { s3Prefix: inputs.s3Prefix, digest: inputs.digest, files: [] } } : {}),
      ...(verifierInputs ? { verifierInputs: { s3Prefix: verifierInputs.s3Prefix, digest: verifierInputs.digest, files: [] } } : {}),
    },
    receipt: job.receipt ? { ...job.receipt, files: [] } : null,
    releaseAttestation: job.releaseAttestation
      ? {
          ...job.releaseAttestation,
          summary:
            job.releaseAttestation.summary.length > 800
              ? `${job.releaseAttestation.summary.slice(0, 800)}…`
              : job.releaseAttestation.summary,
        }
      : null,
    diagnostics: job.diagnostics.length > 10 ? job.diagnostics.slice(-10) : job.diagnostics,
  };
}

export interface AppOptions {
  /** Storage for ProjectStore. Default: SQLite at dbPath. */
  projectRepository?: ProjectRepository;
  /** Storage for DeliveryStore. Default: SQLite at dbPath. */
  deliveryRepository?: DeliveryRepository;
  /** Storage for ComputeStore. Default: SQLite at dbPath. */
  computeRepository?: ComputeRepository;
  autonomousCloudProxy?: AutonomousCloudProxy;
  localExternalService?: AutonomousExternalService;
  dbPath?: string;
  operatorToken?: string;
  workerToken?: string;
  /** Optional host-level legacy agent token; prefer per-project tokens issued via /api/projects/:id/tokens. */
  agentToken?: string;
  /** Optional projectId associated with the legacy agent token. */
  legacyAgentProjectId?: string;
  nativeReporterToken?: string;
  now?: () => number;
  repository?: RepositoryPolicy;
  cloudflare?: CloudControl;
  workflows?: CloudWorkflowControl;
  deliveryOrchestratorFactory?: (store: DeliveryStore) => DeliveryOrchestrator;
  computeOrchestratorFactory?: (store: ComputeStore, projects: ProjectStore) => ComputeOrchestrator;
  computeBudgetCapMicros?: number;
  /** Repositories whose delivery tasks may auto-merge at host level (projects may also declare their own). */
  deliveryAutoMergeRepositories?: string[];
  /** Hugging Face repository prefixes where releasePolicy.autoPublish is allowed at host level. */
  computeAutoPublishRepoPrefixes?: string[];
  computeWakePollMs?: number;
  collabRepo?: CollaborationStoragePort;
  collabOrchestratorFactory?: (service: AgentCollabService) => CollabOrchestrator;
  /** Scoped AWS credentials for agents. Absent: the routes are not registered. */
  agentCredentials?: Omit<AgentCredentialsApiOptions, 'operatorToken' | 'auth'>;
  /** SNS notifications. Absent: the route is not registered. */
  notifications?: NotificationGate;
  /** Periodic autonomy triggers. Storage defaults to SQLite at dbPath. */
  autonomy?: {
    repository?: AutonomyTriggerRepository;
    dispatcherFactory?: (store: AutonomyTriggerStore, delivery: DeliveryStore, orchestrator?: DeliveryOrchestrator, projects?: ProjectStore) => AutonomyDispatcher | undefined;
    tickMs?: number;
    hooks?: { onAutoMergeRefused?: (task: DeliveryTask, reason: string) => Promise<void> };
  };
}
const string = {type:'string',minLength:1,maxLength:4000};
const credentials = {workerId:{...string,maxLength:120},leaseToken:{...string,maxLength:120}};
const body = (properties: Record<string,unknown>, required = Object.keys(properties)) => ({body:{type:'object',additionalProperties:false,required,properties}});
const command = {type:'array',minItems:1,maxItems:32,items:{type:'string',minLength:1,maxLength:1000}};
const code = {type:['integer','null'],minimum:-2147483648,maximum:2147483647};
const status = {type:'string',enum:['passed','failed','timed_out','error','not_run']};
const log = {type:'string',maxLength:16000};
const processProperties = {command,status,exitCode:code,durationMs:{type:'integer',minimum:0,maximum:86400000},stdout:log,stderr:log,truncated:{type:'boolean'}};
const processEvidence = {type:'object',additionalProperties:false,required:Object.keys(processProperties),properties:processProperties};
const usageProperties = {inputTokens:{type:'integer',minimum:0,maximum:Number.MAX_SAFE_INTEGER},cachedInputTokens:{type:'integer',minimum:0,maximum:Number.MAX_SAFE_INTEGER},outputTokens:{type:'integer',minimum:0,maximum:Number.MAX_SAFE_INTEGER}};
const agentProperties = {status,exitCode:code,threadId:{type:['string','null'],minLength:1,maxLength:200},model:{type:['string','null'],minLength:1,maxLength:200},usage:{anyOf:[{type:'null'},{type:'object',additionalProperties:false,required:Object.keys(usageProperties),properties:usageProperties}]},stderr:log};
const executionProperties = {
  repositoryId:{...string,maxLength:120},baseCommit:{type:'string',pattern:'^[a-fA-F0-9]{40}$'},headCommit:{type:'string',pattern:'^[a-fA-F0-9]{40}$'},
  worktreePath:{...string,maxLength:4096},diffTruncated:{type:'boolean'},status:{type:'string',enum:['succeeded','failed']},setup:processEvidence,tests:processEvidence,
  codex:{type:'object',additionalProperties:false,required:Object.keys(agentProperties),properties:agentProperties},
  claude:{type:'object',additionalProperties:false,required:Object.keys(agentProperties),properties:agentProperties},
  agy:{type:'object',additionalProperties:false,required:Object.keys(agentProperties),properties:agentProperties},
};
const executionEvidence = {anyOf:[{type:'null'},{type:'object',additionalProperties:false,required:Object.keys(executionProperties).filter(key=>!['setup','codex','claude','agy'].includes(key)),properties:executionProperties}]};
const taskProperties = {title:{...string,maxLength:160},instructions:{...string,maxLength:12000},budgetMicros:{type:'integer',minimum:0,maximum:1000000000},provider:{type:'string',enum:['mock','codex','claude','agy']},runtime:{type:'string',enum:['local','ecs','cloudflare']},repositoryId:{...string,maxLength:120},baseCommit:{type:'string',pattern:'^[a-fA-F0-9]{40}$'},testProfile:{...string,maxLength:120}};
const taskRequired = ['title','instructions','budgetMicros','provider','runtime'];

export function buildApp(options: AppOptions = {}) {
  const operatorToken = options.operatorToken ?? 'local-development-only';
  const workerToken = options.workerToken ?? 'local-worker-only';
  if (!operatorToken.trim() || !workerToken.trim() || equalSecret(operatorToken,workerToken)) throw new Error('Operator and worker tokens must be nonempty and distinct');
  const agentToken = options.agentToken;
  if (agentToken !== undefined && (agentToken.trim().length < 24 || equalSecret(agentToken,operatorToken) || equalSecret(agentToken,workerToken))) throw new Error('Agent token must be at least 24 characters and distinct from the operator and worker tokens');
  const app = Fastify({bodyLimit:2000000,logger:false,ajv:{customOptions:{coerceTypes:false,removeAdditional:false}}});
  const store = new HiveStore(options.dbPath ?? ':memory:',options.now,options.repository);
  const projectStore = new ProjectStore(options.projectRepository ?? options.dbPath ?? ':memory:', { now: options.now });
  const auth: HostAuthContext = { operatorToken, workerToken, ...(agentToken ? { agentToken } : {}), ...(options.legacyAgentProjectId ? { legacyAgentProjectId: options.legacyAgentProjectId } : {}), projects: projectStore };
  const deliveryStore = new DeliveryStore(options.deliveryRepository ?? options.dbPath ?? ':memory:',options.now,options.deliveryAutoMergeRepositories ?? []);
  const computeStore = new ComputeStore(options.computeRepository ?? options.dbPath ?? ':memory:',{now:options.now,globalBudgetCapMicros:options.computeBudgetCapMicros,...(options.computeAutoPublishRepoPrefixes?{autoPublishRepoPrefixes:options.computeAutoPublishRepoPrefixes}:{})});
  const autonomousStore=createAutonomousStore(options.dbPath ?? ':memory:');
  const autonomousService=createAutonomousApiService(autonomousStore,options.now);
  // Worker-reported tool calls live in their own file so they never touch the task store's locks.
  const toolAuditDb=new DatabaseSync(options.dbPath&&options.dbPath!==':memory:'?options.dbPath+'.tool-audit':':memory:');
  const toolAuditStore=createToolAuditStore({exec:(query,...binds)=>toolAuditDb.prepare(query).all(...binds) as Record<string,unknown>[],transactionSync:fn=>{toolAuditDb.exec('BEGIN IMMEDIATE');try{const result=fn();toolAuditDb.exec('COMMIT');return result;}catch(error){toolAuditDb.exec('ROLLBACK');throw error;}}},createHash('sha256').update('hivemind-tool-audit-cursor\n'+operatorToken).digest('hex'));
  const deliveryOrchestrator = options.deliveryOrchestratorFactory?.(deliveryStore);
  const computeOrchestrator = options.computeOrchestratorFactory?.(computeStore, projectStore);
  const collabRepo = options.collabRepo ?? new SqliteCollaborationRepository(options.dbPath ?? ':memory:');
  const collabService = new AgentCollabService(collabRepo, { now: options.now, redactSecrets: [operatorToken, workerToken, ...(agentToken ? [agentToken] : [])] });
  const collabOrchestrator = options.collabOrchestratorFactory?.(collabService);
  const autonomyStore = new AutonomyTriggerStore(options.autonomy?.repository ?? options.dbPath ?? ':memory:', { now: options.now });
  const autonomyDispatcher = options.autonomy?.dispatcherFactory?.(autonomyStore, deliveryStore, deliveryOrchestrator, projectStore);
  if (autonomyDispatcher && options.autonomy?.hooks) {
    // An auto-merge refused because a change touched a protected path stops the trigger that sent it.
    options.autonomy.hooks.onAutoMergeRefused = async (task, reason) => {
      const stopped = await autonomyDispatcher.stopForRefusedMerge(task, reason);
      console.log(JSON.stringify({ event: 'hivemind.autonomy_trigger.stopped', taskId: task.id, stopped }));
    };
  }
  let autonomyTimer: ReturnType<typeof setInterval> | undefined;
  const autonomyTickMs = options.autonomy?.tickMs ?? 0;
  if (autonomyDispatcher && autonomyTickMs >= 1000) {
    autonomyTimer = setInterval(() => {
      void autonomyDispatcher.tick(AbortSignal.timeout(Math.max(60_000, autonomyTickMs * 4))).catch((err) => {
        console.error(JSON.stringify({ event: 'hivemind.autonomy_trigger.tick_error', message: err instanceof Error ? err.message.slice(0, 300) : String(err) }));
      });
    }, autonomyTickMs);
    autonomyTimer.unref();
  }
  let computeWakeTimer: ReturnType<typeof setInterval> | undefined;
  if (computeOrchestrator && options.computeWakePollMs && options.computeWakePollMs >= 1000) {
    let wakeInFlight = false;
    computeWakeTimer = setInterval(() => {
      if (wakeInFlight) return;
      wakeInFlight = true;
      void computeOrchestrator
        .wakeDueJobs(AbortSignal.timeout(360_000))
        .catch((err) => {
          console.error(JSON.stringify({ event: 'hivemind.compute_wake_poll.error', message: err instanceof Error ? err.message : String(err) }));
        })
        .finally(() => {
          wakeInFlight = false;
        });
    }, options.computeWakePollMs);
    computeWakeTimer.unref();
  }
  app.addHook('onClose',async()=>{if(computeWakeTimer)clearInterval(computeWakeTimer);if(autonomyTimer)clearInterval(autonomyTimer);await autonomyStore.close();await collabService.close();await deliveryStore.close();await computeStore.close();await projectStore.close();autonomousStore.close();toolAuditDb.close();});
  registerProjectRoutes(app,{auth,store:projectStore,computeStore,deliveryStore,collabService,autonomyStore});
  registerDeliveryRoutes(app,{store:deliveryStore,projects:projectStore,auth,operatorToken,workerToken,orchestrator:deliveryOrchestrator,...(agentToken?{agentToken,agentReadableScopes:async()=>(await autonomyStore.list()).map((t)=>({repository:t.repository,branchPrefix:t.branchPrefix}))}:{})});
  registerComputeRoutes(app,{auth,store:computeStore,projects:projectStore,orchestrator:computeOrchestrator});
  registerCollabRoutes(app,{service:collabService,projects:projectStore,auth,operatorToken,workerToken,orchestrator:collabOrchestrator});
  registerAutonomyRoutes(app,{store:autonomyStore,projects:projectStore,auth,...(autonomyDispatcher?{dispatcher:autonomyDispatcher}:{}),operatorToken,...(agentToken?{agentToken}:{})});
  if (options.notifications) registerNotificationRoutes(app,{gate:options.notifications,auth,operatorToken,...(agentToken?{agentToken}:{})});
  if (options.agentCredentials) registerAgentCredentialRoutes(app,{...options.agentCredentials,auth,operatorToken,...(agentToken?{agentToken}:{})});
  app.route({method:['GET','POST','PUT','DELETE','PATCH'],url:'/v1/autonomous-tasks',bodyLimit:65536,onRequest:autonomousGuard,handler:autonomous});
  app.route({method:['GET','POST','PUT','DELETE','PATCH'],url:'/v1/autonomous-tasks/*',bodyLimit:65536,onRequest:autonomousGuard,handler:autonomous});
  async function autonomousGuard(request:FastifyRequest,reply:FastifyReply){
    const path=new URL(request.url,'http://local').pathname;
    const workerAction=/^\/v1\/autonomous-tasks\/[^/]+\/(claim|native-start|heartbeat|finish|reserve|settle|worker-state|external-action)\/?$/.test(path);
    // Tool-call audit authenticates inside its own handler: operator reads, reporter writes.
    if(/^\/v1\/autonomous-tasks\/[^/]+\/tool-calls\/?$/.test(path))return;
    const reporterAction=/^\/v1\/autonomous-tasks\/[^/]+\/(native-ready|native-receipt)\/?$/.test(path);
    const reporterToken=options.nativeReporterToken;
    if(reporterAction&&(!reporterToken||/[\s\p{Cc}]/u.test(reporterToken)||equalSecret(reporterToken,operatorToken)||equalSecret(reporterToken,workerToken)))return reply.code(503).send({error:'Reporter authentication unavailable'});
    if(!equalSecret(request.headers.authorization??'',`Bearer ${reporterAction?reporterToken:workerAction?workerToken:operatorToken}`))return reply.code(401).send({error:'Unauthorized'});
  }
  async function autonomous(request:FastifyRequest,reply:FastifyReply){
    const headers=new Headers();
    for(const [key,value] of Object.entries(request.headers))if(value!==undefined)headers.set(key,Array.isArray(value)?value.join(','):value);
    // Fastify parsed the body; shared Web handler owns payload validation.
    headers.delete('content-length');
    const webRequest=new Request('http://local'+request.url,{method:request.method,headers,...(request.body===undefined?{}:{body:JSON.stringify(request.body)})});
    const external=/^\/v1\/autonomous-tasks\/[^/]+\/external-/.test(new URL(webRequest.url).pathname);
    const service={async execute(operation:Parameters<typeof autonomousService.execute>[0],input:Record<string,unknown>){
      if(operation==='cancel'||operation==='revise'){
        if(options.localExternalService){try{await options.localExternalService.beforeCoreMutation(input.id as string,operation);}catch{throw Object.assign(new Error('External bridge unavailable'),{statusCode:503});}}
        else{const task=await autonomousService.execute('get',{id:input.id}) as {spec:{externalProfiles?:string[]};actions:{tool:string;requestId:string}[]};
          const revised=input.spec as {externalProfiles?:string[]}|undefined;
          if(task.spec.externalProfiles?.length||revised?.externalProfiles?.length||task.actions.some(a=>a.tool==='mcp__hivemind__action'||a.requestId.startsWith('external:')))throw Object.assign(new Error('External bridge unavailable'),{statusCode:503});}
      }
      if(operation==='approve'){
        const task=await autonomousService.execute('get',{id:input.id}) as {spec:{externalProfiles?:string[]}};
        if(task.spec.externalProfiles?.length){
          const external=options.localExternalService;
          if(!external?.assertApproval)throw Object.assign(new Error('External bridge unavailable'),{statusCode:503});
          const hashes=input.externalProfileHashes;
          if(!hashes||typeof hashes!=='object'||Array.isArray(hashes)||Object.keys(hashes).length!==task.spec.externalProfiles.length||task.spec.externalProfiles.some(id=>!Object.hasOwn(hashes,id)))throw Object.assign(new Error('External approval conflict'),{statusCode:409});
          try{await external.assertApproval(input.id as string,input.revision as number,hashes as Record<string,string>);}catch(error){const status=(error as {statusCode?:number})?.statusCode;throw Object.assign(new Error('External approval unavailable'),{statusCode:status&&[400,403,404,409,422,503].includes(status)?status:503});}
          const approved=await autonomousService.execute(operation,input);
          try{await external.approve(input.id as string);}catch(error){const status=(error as {statusCode?:number})?.statusCode;throw Object.assign(new Error('External approval unavailable'),{statusCode:status&&[400,403,404,409,422,503].includes(status)?status:503});}
          return approved;
        }
      }
      return autonomousService.execute(operation,input);
    }};
    const toolAudit=await handleToolAuditApi(webRequest,{operatorToken,reporterToken:options.nativeReporterToken,store:toolAuditStore,authorize:lease=>autonomousService.execute('toolAuditScope',{id:lease.taskId,lease}) as Promise<{taskId:string;runId:string;iteration:number}>});
    const response=toolAudit??(external?await handleAutonomousExternalApi(webRequest,options.localExternalService?{operatorToken,workerToken,service:options.localExternalService}:undefined):await handleAutonomousApi(webRequest,{operatorToken,workerToken,reporterToken:options.nativeReporterToken,service}));
    response.headers.forEach((value,key)=>reply.header(key,value));
    return reply.code(response.status).send(await response.text());
  }
  const cloudPrefix='/api/cloudflare/autonomous-tasks';
  async function cloudOperator(request:FastifyRequest,reply:FastifyReply){
    if(!equalSecret(request.headers.authorization??'',`Bearer ${operatorToken}`))return reply.code(401).send({error:'Unauthorized'});
    try{validateAutonomousCloudRequest(new Request('http://local'+request.url,{method:request.method}));}catch(error){const status=(error as {statusCode?:number})?.statusCode;return reply.code(status===400?400:404).send({error:'Invalid autonomous cloud request'});}
  }
  async function autonomousCloud(request:FastifyRequest,reply:FastifyReply){
    if(!options.autonomousCloudProxy)return reply.code(503).send({error:'Cloudflare autonomous request unavailable'});
    try{
      const response=await options.autonomousCloudProxy.forward(new Request('http://local'+request.url,{method:request.method,...(request.body===undefined?{}:{headers:{'content-type':'application/json'},body:JSON.stringify(request.body)})}));
      const safe=await projectAutonomousCloudResponse(response,[operatorToken,workerToken,...(options.nativeReporterToken?[options.nativeReporterToken]:[])]);
      return reply.type('application/json').code(safe.status).send(await safe.text());
    }catch{return reply.code(503).send({error:'Cloudflare autonomous request unavailable'});}
  }
  for(const url of [cloudPrefix,cloudPrefix+'/*'])app.route({method:['GET','POST','PUT','DELETE','PATCH'],url,bodyLimit:65536,onRequest:cloudOperator,handler:autonomousCloud});
  if (options.cloudflare) app.addHook('onReady', async () => options.cloudflare!.start());
  app.addHook('onClose', async () => { try { await options.cloudflare?.close(); } finally { try { options.workflows?.close(); } finally { store.close(); } } });
  app.addHook('onRequest',async (request,reply) => {
    const path = new URL(request.url,'http://local').pathname;
    reply.header('cache-control', path.startsWith('/brand/') ? 'public, max-age=3600' : 'no-store');
    reply.header('x-content-type-options','nosniff');
    reply.header('content-security-policy',"default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    reply.header('connection','close');
  });
  // Compress sizable JSON/text/asset responses when the client accepts gzip (critical for SSM port-forward throughput).
  app.addHook('onSend', async (request, reply, payload) => {
    const accept = String(request.headers['accept-encoding'] ?? '');
    if (!/\bgzip\b/i.test(accept) || reply.getHeader('content-encoding')) return payload;
    const contentType = String(reply.getHeader('content-type') ?? '');
    if (!/(?:json|text|javascript|css)/i.test(contentType)) return payload;
    let raw: Buffer | null = null;
    if (typeof payload === 'string') {
      if (payload.length < 2048) return payload;
      raw = Buffer.from(payload, 'utf8');
    } else if (Buffer.isBuffer(payload)) {
      if (payload.byteLength < 2048) return payload;
      raw = payload;
    } else {
      return payload;
    }
    const compressed = await gzipAsync(raw, { level: 6 });
    reply.header('content-encoding', 'gzip');
    reply.header('vary', 'Accept-Encoding');
    reply.removeHeader('content-length');
    return compressed;
  });
  app.setErrorHandler((error,request,reply) => {
    const path=new URL(request.url,'http://local').pathname;
    if ((path==='/v1/autonomous-tasks'||path.startsWith('/v1/autonomous-tasks/')||path===cloudPrefix||path.startsWith(cloudPrefix+'/')) && error instanceof Error && 'statusCode' in error && typeof error.statusCode==='number' && error.statusCode>=400 && error.statusCode<500) {
      return reply.code(error.statusCode).send({error:error.statusCode===413?'Autonomous request too large':'Invalid autonomous request'});
    }
    if (/^\/api\/cloudflare\/workflows\/[^/]+\/team(?:\/|$)/.test(path)) return reply.code(typeof (error as {statusCode?:number}).statusCode==='number'&&(error as {statusCode:number}).statusCode<500?(error as {statusCode:number}).statusCode:503).send({error:'Invalid team request'});
    if (error instanceof DomainError) return reply.code(error.statusCode).send({error:error.message});
    if (error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number' && error.statusCode < 500) return reply.code(error.statusCode).send({error:error.message});
    request.log.error(error); return reply.code(500).send({error:'Internal server error'});
  });
  const guard = (token: string) => async (request: FastifyRequest,reply: FastifyReply) => {
    if (!equalSecret(request.headers.authorization ?? '',`Bearer ${token}`)) return reply.code(401).send({error:'Unauthorized'});
  };
  const operator = guard(operatorToken), worker = guard(workerToken);
  const healthMode = options.cloudflare ? (options.repository ? 'hybrid-workers' : 'cloudflare-bridge') : options.repository ? 'local-workers' : (options.deliveryOrchestratorFactory || options.computeOrchestratorFactory) ? 'aws-runtime' : 'mock-local';
  app.get('/health',async () => ({status:'ok',mode:healthMode}));
  app.get('/favicon.ico',async (_request,reply) => reply.code(204).send());
  const staticRoot = new URL('../../../../apps/dashboard/public/',import.meta.url);
  for (const [route,file,mime] of [['/','index.html','text/html'],['/app.js','app.js','application/javascript'],['/tool-audit.js','tool-audit.js','application/javascript'],['/charts.js','charts.js','application/javascript'],['/monitor.js','monitor.js','application/javascript'],['/styles.css','styles.css','text/css'],['/brand/hivemind-logo.png','brand/hivemind-logo.png','image/png'],['/brand/hivemind-bee.png','brand/hivemind-bee.png','image/png']] as const) {
    app.get(route,async (_request,reply) => reply.type(mime.startsWith('image/') ? mime : mime+'; charset=utf-8').send(await readFile(fileURLToPath(new URL(file,staticRoot)))));
  }
  app.get('/api/capabilities',{preHandler:operator},async () => ({providers:options.repository ? ['mock','codex','claude','agy'] : ['mock'],repository:options.repository ?? null,...(options.cloudflare ? {cloudflare:{...options.cloudflare.capabilities(),...(options.workflows?{workflows:true}:{})}} : {})}));
  app.get('/api/state',{preHandler:operator},async () => ({...store.state(),...(options.cloudflare ? {cloudflare:options.cloudflare.state()} : {})}));
  app.get('/api/monitor/snapshot',{preHandler:operator},async () => {
    const [projectList, projectEvents, deliveryTasks, deliveryEvents, computeJobs, computeEvents, collabSessions, autonomyTriggers, autonomyEvents] = await Promise.all([
      projectStore.list(),
      projectStore.events(undefined, 100),
      deliveryStore.list(),
      deliveryStore.events(),
      computeStore.list(),
      computeStore.events(),
      collabService.listSessions(),
      autonomyStore.list(),
      autonomyStore.events(50),
    ]);
    const projectBudgetCaps = Object.fromEntries(projectList.map((p) => [p.id, p.budget.computeBudgetCapMicros]));
    const computeLedger = await computeStore.ledger({ projectBudgetCaps });
    const slimDeliveryTasks = deliveryTasks.map(slimDeliveryTaskForMonitor);
    const slimComputeJobs = computeJobs.map(slimComputeJobForMonitor);
    return {
      health: { status: 'ok', mode: healthMode },
      projects: { storageBackend: projectStore.storageBackend, projects: projectList, events: projectEvents },
      delivery: { storageBackend: deliveryStore.storageBackend, tasks: slimDeliveryTasks, events: deliveryEvents },
      compute: { storageBackend: computeStore.storageBackend, jobs: slimComputeJobs, events: computeEvents, ledger: computeLedger },
      collab: { storageBackend: collabService.storageBackend, sessions: collabSessions },
      autonomy: { storageBackend: autonomyStore.storageBackend, triggers: autonomyTriggers, events: autonomyEvents },
      approvals: { decisions: collectApprovalDecisions(computeJobs, deliveryTasks, { limit: 200 }) },
    };
  });
  if (options.cloudflare) {
    const cloudflare = options.cloudflare;
    app.post<{Body:CreateTask}>('/api/cloudflare/tasks',{
      preHandler:operator,schema:body({...taskProperties,provider:{type:'string',enum:['codex','claude']},runtime:{type:'string',const:'cloudflare'}},taskRequired),
    },async (request,reply) => reply.code(201).send(cloudflare.create(request.body)));
    app.post<{Params:{id:string};Body:{decision:string;reason:string}}>('/api/cloudflare/tasks/:id/decision',{
      preHandler:operator,schema:body({decision:{type:'string',enum:['approve','reject']},reason:string}),
    },async request => cloudflare.decision(request.params.id,request.body.decision,request.body.reason));
    app.post<{Params:{id:string};Body:{reason:string}}>('/api/cloudflare/tasks/:id/cancel',{
      preHandler:operator,schema:body({reason:string}),
    },async request => cloudflare.cancel(request.params.id,request.body.reason));
  }
  if (options.workflows) {
    const workflows = options.workflows;
    const teamBase='/api/cloudflare/workflows/:id/team';
    for(const section of ['summary','tasks','events','notes'] as const)app.get<{Params:{id:string}}>(teamBase+(section==='summary'?'':'/'+section),{onRequest:operator,bodyLimit:65536},async(request,reply)=>{
      try{
        const params=new URL(request.url,'http://local').searchParams,query:Record<string,number>={};
        for(const [key,value] of params){if(!['events','notes'].includes(section)||!['after','limit'].includes(key)||Object.hasOwn(query,key)||!/^\d+$/.test(value))return reply.code(400).send({error:'Invalid team request'});query[key]=Number(value);}
        if(!workflows.teamRead)return reply.code(503).send({error:'Team operation unavailable'});
        return projectTeamResponse(await workflows.teamRead(request.params.id,section,query),section,[operatorToken,workerToken,...(options.nativeReporterToken?[options.nativeReporterToken]:[])]);
      }catch(error){const status=(error as {statusCode?:number})?.statusCode;return reply.code(status&&[400,404,409,503].includes(status)?status:503).send({error:'Team operation unavailable'});}
    });
    for(const operation of ['block','review'] as const)app.post<{Params:{id:string}}>(teamBase+'/'+operation,{onRequest:operator,bodyLimit:65536},async(request,reply)=>{
      try{
        if(new URL(request.url,'http://local').search)return reply.code(400).send({error:'Invalid team request'});
        const method=operation==='block'?workflows.teamBlock:workflows.teamReview;
        if(!method)return reply.code(503).send({error:'Team operation unavailable'});
        return projectTeamResponse(await method(request.params.id,request.body as never),operation,[operatorToken,workerToken,...(options.nativeReporterToken?[options.nativeReporterToken]:[])]);
      }catch(error){const status=(error as {statusCode?:number})?.statusCode;return reply.code(status&&[400,404,409,503].includes(status)?status:503).send({error:'Team operation unavailable'});}
    });
    app.post('/api/cloudflare/workflows',{preHandler:operator},async (request,reply) => reply.code(201).send(await workflows.draft(request.body)));
    app.get('/api/cloudflare/workflows',{preHandler:operator},async () => ({workflows:workflows.list()}));
    app.post<{Params:{id:string}}>('/api/cloudflare/workflows/:id/approve',{
      preHandler:operator,schema:body({contractHash:{type:'string',pattern:'^[a-f0-9]{64}$'}}),
    },async request => workflows.approve(request.params.id,request.body));
    app.get<{Params:{id:string}}>('/api/cloudflare/workflows/:id',{preHandler:operator},
      async request => workflows.read(request.params.id,false,false));
    app.get<{Params:{id:string};Querystring:{diff?:string}}>('/api/cloudflare/workflows/:id/result',{preHandler:operator},
      async request => workflows.read(request.params.id,true,request.query.diff==='1'));
  }
  app.post<{Body:CreateTask}>('/api/tasks',{
    preHandler:operator,
    schema:body(taskProperties,taskRequired),
  },async (request,reply) => reply.code(201).send(store.create(request.body)));
  app.get<{Params:{id:string}}>('/api/tasks/:id',{preHandler:operator},
    async request => store.taskDetail(request.params.id));
  app.post<{Params:{id:string};Body:{decision:string;reason:string}}>('/api/tasks/:id/decision',{
    preHandler:operator,schema:body({decision:{type:'string',enum:['approve','reject']},reason:string}),
  },async request => store.decision(request.params.id,request.body.decision,request.body.reason));
  app.post<{Params:{id:string};Body:{reason:string}}>('/api/tasks/:id/cancel',{
    preHandler:operator,schema:body({reason:string}),
  },async request => store.cancel(request.params.id,request.body.reason));
  app.post<{Body:{workerId:string;provider:Provider;runtime:Runtime;repositoryId?:string}}>('/api/workers/register',{
    preHandler:worker,schema:body({workerId:{...string,maxLength:120},provider:{type:'string',enum:['mock','codex','claude','agy']},runtime:{const:'local',type:'string'},repositoryId:{...string,maxLength:120}},['workerId','provider','runtime']),
  },async request => store.register(request.body.workerId,request.body.provider,request.body.runtime,request.body.repositoryId));
  app.post<{Body:{workerId:string}}>('/api/workers/claim',{
    preHandler:worker,schema:body({workerId:{...string,maxLength:120}}),
  },async (request,reply) => {
    // Fastify treats a null return as no response; send JSON null explicitly.
    const lease = store.claim(text(request.body.workerId,'workerId',120));
    return reply.type('application/json').send(lease === null ? 'null' : lease);
  });
  type Creds = {workerId:string;leaseToken:string};
  app.post<{Params:{id:string};Body:Creds}>('/api/tasks/:id/heartbeat',{
    preHandler:worker,schema:body(credentials),
  },async request => store.heartbeat(request.params.id,request.body.workerId,request.body.leaseToken));
  app.post<{Params:{id:string};Body:Creds & RunResult}>('/api/tasks/:id/result',{
    preHandler:worker,schema:body({...credentials,summary:{...string,maxLength:12000},diff:{type:'string',maxLength:200000},actualCostMicros:{type:['integer','null'],minimum:0,maximum:1000000000},execution:executionEvidence},[...Object.keys(credentials),'summary','diff','actualCostMicros']),
  },async request => store.result(request.params.id,request.body.workerId,request.body.leaseToken,request.body));
  app.post<{Params:{id:string};Body:Creds & {message:string}}>('/api/tasks/:id/fail',{
    preHandler:worker,schema:body({...credentials,message:{...string,maxLength:12000}}),
  },async request => store.fail(request.params.id,request.body.workerId,request.body.leaseToken,request.body.message));
  return app;
}
