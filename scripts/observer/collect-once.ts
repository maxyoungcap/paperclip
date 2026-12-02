import { createHash, randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createObserverClient, validateObserverOrigin } from './client.ts';
import type { LocalObserverTransport } from './local-http-transport.ts';
import { withObserverLedger, type ObserverLedgerBinding, type ObserverLedgerIO, type ObserverAttemptIdentity } from './ledger.ts';
import { resolveOfflineProfile, bindOfflineWorkerReceipt } from './external-fleet-profile.ts';
import { observeExternalFleetPartial, type ExternalFleetPartialInput, type ObserverFileSystem } from './external-fleet-core.ts';
import { copyManagerTailAnchors, type ManagerTailAnchor } from './offline-snapshot-reader.ts';
import { inspectDarwinProcess, type DarwinProcessInput, type ProcessEvidenceRunner } from './darwin-process-evidence.ts';
import { externalObservationSchema, externalObservationBatchSchema } from '../../packages/shared/src/validators/external-observer.ts';
import type { ExternalObservation, ExternalObservationBatch } from '../../packages/shared/src/types/external-observer.ts';

interface ProcessApproval extends Omit<DarwinProcessInput, 'platform' | 'pid' | 'now' | 'receiptLaunchAt'> { externalAgentId: string; lane: string }
export interface CollectOnceConfig {
  optIn: true; ownedIsolatedInstance: true; expectedCommit: string; rootVerifiedCommit: string;
  binding: ObserverLedgerBinding; directory: string; profileJSON: string; enrollment: unknown;
  rosterLanes: Array<{ externalAgentId: string; lane: string }>; processApprovals: ProcessApproval[];
  managerTailAnchors?: ManagerTailAnchor[];
}
export interface CollectorSnapshot {
  metadata: unknown;
  receipts: Array<{ externalAgentId: string; lane: string; receipt: unknown }>;
}
export interface CollectOnceDependencies {
  auth: unknown; transport: LocalObserverTransport;
  /** Explicit trusted bounded reader, no implementation/default loader here. */
  readSnapshot?: () => Promise<CollectorSnapshot>;
  processRunner?: ProcessEvidenceRunner;
  /** Trusted caller platform fact; fixtures may supply it. No platform inference from receipts. */
  platform?: string;
  now?: () => number; newId?: () => string;
  ledgerIO?: ObserverLedgerIO; evidenceIO?: ObserverFileSystem;
}
export interface CollectOnceReceipt {
  kind: 'PREPARATION_REFUSED' | 'REFUSED' | 'OUTCOME_UNKNOWN' | 'ACKNOWLEDGED_DURABLE' | 'ACKNOWLEDGED_LOCAL_COMMIT_UNCONFIRMED' | 'CLEANUP_UNCONFIRMED';
  sourceId: string | null; sequence?: number; digest?: string; replayed?: boolean; code?: string;
  readback: 'not_attempted' | 'verified' | 'unverified'; observedCount?: number; enrolledCount?: number;
  gaps?: Array<{ externalAgentId: string; code: string }>; sendOutcome?: string; transportCleanup?: 'confirmed' | 'unconfirmed';
}
type ProfileAgent = { agentKey: string; reportsToAgentKey: string | null; externalAgentId: string; roleKind: ExternalObservation['roleKind']; providerKind: ExternalObservation['providerKind'];
  approvedAttemptPaths: Array<{ lane: string; receiptSource: 'registry-row' | 'manager-receipt'; receiptPath: string | null; workerReceiptPath?: string; logPath: string }>;
  configuredModel: string | null; reportedModels: string[]; configuredBillingRoute: ExternalObservation['configuredBillingRoute']['kind'];
  taskTools: Array<{ name: 'Read' | 'Edit' | 'Write'; filePath: string; kind: 'source_read' | 'source_write' | 'review' }>;
  assignments: ExternalObservation['assignments'] };
type Profile = { approvedRoot: string; binding: { companyId: string; sourceId: string; sourceKey: string; collectorEpoch: string }; agents: ProfileAgent[] };
function fail(code: string): never { throw Error(code); }
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const uuid = (v: unknown): v is string => externalObservationSchema.shape.externalAgentId.safeParse(v).success;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const safeCodes = new Set(['INVALID_CONFIG','PROFILE_REQUIRED','PROFILE_DIGEST_MISMATCH','AUTHORITY_REFUSED','SNAPSHOT_REQUIRED','SNAPSHOT_REFUSED',
 'SNAPSHOT_BINDING_MISMATCH','RECONCILIATION_REQUIRED','SOURCE_CAPACITY_FULL','READBACK_MISMATCH','INVALID_PROFILE','BINDING_MISMATCH','INVALID_METADATA',
 'INVALID_ATTEMPTS','ATTEMPT_ID_UNAVAILABLE','RECEIPT_BINDING_MISMATCH','INVALID_ENROLLMENT','UNSAFE_PATH','EVIDENCE_ACCESS_DENIED',
 'UNSAFE_STATE','LOCK_HELD','LOCK_LOST','LOCK_DURABILITY_FAILED','STATE_DURABILITY_FAILED','STATE_CAPACITY','INVALID_STATE','INVALID_ATTEMPT_MAP',
 'INVALID_BATCH','SESSION_CLOSED','SESSION_BUSY','PENDING_EXISTS','NO_PENDING','SEND_ALREADY_ATTEMPTED','LOCK_RELEASE_FAILED','AUTH_REFUSED',
 'TRANSPORT_CLEANUP_UNCONFIRMED','TRANSPORT_UNKNOWN','REDIRECT_REFUSED','INVALID_RESPONSE','HTTP_400','HTTP_409','HTTP_413','HTTP_429','HTTP_503']);
const safeCode = (e: unknown) => e instanceof Error && safeCodes.has(e.message) ? e.message : 'COLLECTION_REFUSED';
function statusOf(raw: unknown, binding: ObserverLedgerBinding) {
  if (!object(raw) || raw.origin !== 'external_observation' || raw.companyId !== binding.companyId || raw.sourceId !== binding.sourceId
    || raw.collectorEpoch !== binding.collectorEpoch || !(raw.lastSequence === null || (typeof raw.lastSequence === 'number' && Number.isSafeInteger(raw.lastSequence) && raw.lastSequence >= 0))
    || !object(raw.capacity) || !['available','full'].includes(String(raw.capacity.state))) fail('RECONCILIATION_REQUIRED');
  return raw as Record<string, unknown> & { lastSequence: number | null; capacity: { state: 'available' | 'full' } };
}
const exactKeys = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).length === keys.length && keys.every(k=>Object.hasOwn(value,k));
function honestEffectiveProjection(o: Record<string, unknown>, node: ExternalObservation, now: number): boolean {
  if (!externalObservationSchema.shape.state.safeParse(o.state).success || !externalObservationSchema.shape.reasonCode.safeParse(o.reasonCode).success
    || !['fresh','stale','unknown'].includes(String(o.freshness)) || typeof o.collectedAt !== 'number' || !Number.isSafeInteger(o.collectedAt)
    || typeof o.receivedAt !== 'number' || !Number.isSafeInteger(o.receivedAt)) return false;
  // A response can have retained the authored facts just before a clock boundary.
  // It still cannot invent a different activity state/reason on fresh evidence.
  if (o.state === node.state && o.reasonCode === node.reasonCode && o.freshness === 'fresh') return true;
  if (o.state !== 'unknown') return false;
  const fresh = (at: number) => now >= at && now - at <= 45000;
  const e=node.evidence;
  let reason: string | undefined, freshness: string | undefined;
  if (!fresh(o.collectedAt) || !fresh(o.receivedAt)) { reason='collector_stale';freshness='stale'; }
  else if (e.coverage !== 'complete' || e.freshness === 'unknown' || e.sourceObservedAt === null) { reason='evidence_incomplete';freshness='unknown'; }
  else if (e.freshness === 'stale' || now - e.sourceObservedAt > 45000) { reason='work_evidence_old';freshness='stale'; }
  else if (node.state === 'working' && (e.lastSuccessfulTaskToolAt === null || now - e.lastSuccessfulTaskToolAt > 120000)) { reason='work_evidence_old';freshness='fresh'; }
  return reason !== undefined && o.reasonCode === reason && o.freshness === freshness;
}
function readbackMatches(raw: unknown, batch: ExternalObservationBatch, profile: Profile, binding: ObserverLedgerBinding, now: number) {
  if (!object(raw) || !object(raw.source) || !Array.isArray(raw.agents)) fail('READBACK_MISMATCH');
  if (!exactKeys(raw,['source','agents']) || !exactKeys(raw.source,['origin','sourceId','companyId','displayName','collectorEpoch','lastSequence','collectedAt','receivedAt','freshness','coverage','retentionDays','capacity'])) fail('READBACK_MISMATCH');
  const source = statusOf(raw.source, binding);
  if (!isDeepStrictEqual(source.coverage,batch.coverage)) fail('READBACK_MISMATCH');
  if (source.lastSequence !== batch.sequence || raw.agents.length !== profile.agents.length) fail('READBACK_MISMATCH');
  const ids = new Set<string>();
  for (const a of raw.agents) {
    if (!object(a) || !uuid(a.externalAgentId) || ids.has(a.externalAgentId)) fail('READBACK_MISMATCH');
    if (!exactKeys(a,['origin','sourceId','externalAgentId','displayName','reportsToExternalAgentId','roleKind','providerKind','observation'])) fail('READBACK_MISMATCH');
    ids.add(a.externalAgentId);
    const expected = profile.agents.find(e => e.externalAgentId === a.externalAgentId);
    if (!expected || a.origin !== 'external_observation' || a.sourceId !== binding.sourceId || a.roleKind !== expected.roleKind || a.providerKind !== expected.providerKind) fail('READBACK_MISMATCH');
    const parent=expected.reportsToAgentKey===null?null:profile.agents.find(e=>e.agentKey===expected.reportsToAgentKey)?.externalAgentId;
    if(a.reportsToExternalAgentId!==parent)fail('READBACK_MISMATCH');
    const node = batch.observations.find(n => n.externalAgentId === a.externalAgentId);
    if (!node) { if (a.observation !== null) fail('READBACK_MISMATCH'); continue; }
    if (!object(a.observation) || a.reportsToExternalAgentId !== node.reportsToExternalAgentId
      || a.observation.collectedAt !== batch.collectedAt || !honestEffectiveProjection(a.observation,node,now)) fail('READBACK_MISMATCH');
    const { reportedState, freshness: _freshness, collectedAt: _collected, receivedAt: _received, ...base } = a.observation;
    if (reportedState !== node.state || !Array.isArray(base.assignments)) fail('READBACK_MISMATCH');
    base.assignments = base.assignments.map(a => {
      if (!object(a) || a.url !== `https://desk.capbpm.com/issues/${a.ticketId}`) fail('READBACK_MISMATCH');
      const { url: _url, ...tuple } = a; return tuple;
    });
    // Effective state/reason can age at read time; compare the authored safe
    // evidence/identity/tool/terminal facts with the exact accepted batch.
    base.state = node.state; base.reasonCode = node.reasonCode;
    const parsed = externalObservationSchema.safeParse(base);
    if (!parsed.success || !isDeepStrictEqual(parsed.data, node)) fail('READBACK_MISMATCH');
  }
}

/** One explicit invocation. No top-level call, executable runner, loader, network
 * adapter, credential discovery or default target. Caller-owned injections are
 * trust boundaries, not proof that arbitrary callbacks enforce physical limits.
 */
export async function collectObserverOnce(c: CollectOnceConfig, d: CollectOnceDependencies): Promise<CollectOnceReceipt> {
  let receipt: CollectOnceReceipt = { kind: 'PREPARATION_REFUSED', sourceId: null, readback: 'not_attempted' };
  try {
    if (!c || c.optIn !== true || c.ownedIsolatedInstance !== true || !/^[a-f0-9]{40}$/.test(c.expectedCommit)
      || c.expectedCommit !== c.rootVerifiedCommit || !c.binding || !uuid(c.binding.companyId) || !uuid(c.binding.sourceId)
      || typeof d?.transport !== 'function' || typeof d.transport.quiesce !== 'function') fail('INVALID_CONFIG');
    const binding = { ...c.binding };
    validateObserverOrigin(binding.origin);
    if ([3100,3110,54329,54339,13110].includes(Number(binding.origin.slice(binding.origin.lastIndexOf(':')+1)))) fail('INVALID_CONFIG');
    if (typeof c.profileJSON !== 'string' || Buffer.byteLength(c.profileJSON) > 2*1024*1024) fail('PROFILE_REQUIRED');
    if (hash(c.profileJSON) !== binding.profileDigest) fail('PROFILE_DIGEST_MISMATCH');
    let profile: Profile; try { profile = JSON.parse(c.profileJSON) as Profile; } catch { return fail('INVALID_PROFILE'); }
    const clock = d.now ?? Date.now, mint = d.newId ?? randomUUID;
    const at = clock();
    // Empty metadata validates complete private profile/enrollment without an ID
    // allocation. Exact JSON text digest is root-approved, not remote attestation.
    resolveOfflineProfile({ now: at, profile, enrollment: c.enrollment, metadata: [], processes: [], attempts: [] });
    if (!isDeepStrictEqual(profile.binding, { companyId: binding.companyId, sourceId: binding.sourceId, sourceKey: binding.sourceKey, collectorEpoch: binding.collectorEpoch })) fail('BINDING_MISMATCH');
    if (!Array.isArray(c.rosterLanes) || c.rosterLanes.length !== profile.agents.length || new Set(c.rosterLanes.map(e=>e.externalAgentId)).size !== profile.agents.length
      || c.rosterLanes.some(e=>!profile.agents.some(a=>a.externalAgentId===e.externalAgentId && a.approvedAttemptPaths.some(p=>p.lane===e.lane)))
      || !Array.isArray(c.processApprovals) || c.processApprovals.length > 100) fail('INVALID_CONFIG');
    // Optional trusted pins are copied without getters BEFORE ledger or transport.
    // Every pin must name one exact approved manager receipt path, not an unknown
    // actor, registry worker, or a second ambiguous pin for the same manager.
    const managerTailAnchors=copyManagerTailAnchors(c);
    const pinned=new Set<string>();
    for(const anchor of managerTailAnchors){
      const owner=profile.agents.find(a=>a.externalAgentId===anchor.externalAgentId);
      const paths=owner?.approvedAttemptPaths.filter(p=>p.lane===anchor.lane&&p.receiptSource==='manager-receipt'
        &&p.receiptPath===anchor.receipt.path&&p.logPath===anchor.log.path)??[];
      if(owner?.roleKind!=='manager'||paths.length!==1||anchor.launchAt>at||pinned.has(anchor.externalAgentId))fail('INVALID_CONFIG');
      pinned.add(anchor.externalAgentId);
    }
    receipt.sourceId = binding.sourceId;
    const client = createObserverClient(binding, d.auth, d.transport);
    const result = await withObserverLedger(c.directory, binding, async ledger => {
      try {
      const me = (await client.me()).body;
      if (!object(me) || !(me.source === 'local_implicit' || (me.isInstanceAdmin === true && Array.isArray(me.companyIds) && me.companyIds.includes(binding.companyId)))) fail('AUTHORITY_REFUSED');
      const status = statusOf((await client.status()).body, binding), state = ledger.snapshot();
      if (status.lastSequence !== state.committedSequence && (!state.pending || status.lastSequence !== state.pending.sequence)) fail('RECONCILIATION_REQUIRED');
      if (!state.pending) {
        if (status.capacity.state === 'full') fail('SOURCE_CAPACITY_FULL');
        if (typeof d.readSnapshot !== 'function') fail('SNAPSHOT_REQUIRED');
        let snapshot: CollectorSnapshot;
        try { snapshot = await d.readSnapshot(); } catch { return fail('SNAPSHOT_REFUSED'); }
        const profileAttempts = state.attempts.map(({ receiptRef: _ref, ...a }) => a);
        const initial = resolveOfflineProfile({ now: clock(), profile, enrollment: c.enrollment, metadata: snapshot.metadata, processes: [], attempts: profileAttempts }, mint);
        if (!Array.isArray(snapshot.receipts)) fail('SNAPSHOT_BINDING_MISMATCH');
        const processes: Array<{ pid: number; startedAt: number; identityMatched: boolean }> = [];
        const metadata = snapshot.metadata as Array<{ lane: string; pid: number | null; observedAt: number; sessionId: string | null }>;
        // Only uniquely resolved enrolled launches can even reach the inspector.
        for (const node of initial.nodes) {
          if (!node.lane || node.attemptStartedAt === null) continue;
          const owner = profile.agents.find(a=>a.externalAgentId===node.externalAgentId)!;
          const path = owner.approvedAttemptPaths.find(p=>p.lane===node.lane)!;
          if (path.receiptSource === 'registry-row') {
            const matches = snapshot.receipts.filter(r=>r.externalAgentId===node.externalAgentId && r.lane===node.lane);
            if (matches.length !== 1) fail('SNAPSHOT_BINDING_MISMATCH');
            bindOfflineWorkerReceipt({ now: clock(), profile, enrollment: c.enrollment, metadata: snapshot.metadata, processes: [], attempts: initial.nextAttempts },
              { externalAgentId: node.externalAgentId, lane: node.lane, launchAt: node.attemptStartedAt }, matches[0].receipt);
          }
          const approvals = c.processApprovals.filter(p=>p.externalAgentId===node.externalAgentId && p.lane===node.lane);
          if (approvals.length > 1) fail('INVALID_CONFIG');
          if (!approvals.length) continue;
          const approval = approvals[0];
          // Do not let a newer malformed/historical row redirect the PID check.
          // Reuse the profile's actual launch validation, not a second date parser.
          const rows = metadata.filter(r=>r.lane===node.lane).filter(row=>{
            const check=resolveOfflineProfile({now:clock(),profile,enrollment:c.enrollment,metadata:[row],processes:[],attempts:initial.nextAttempts},
              ()=>fail('SNAPSHOT_BINDING_MISMATCH')).nodes.find(n=>n.externalAgentId===node.externalAgentId)!;
            return check.lane===node.lane && check.attemptStartedAt===node.attemptStartedAt;
          }).sort((a,b)=>b.observedAt-a.observedAt || Number(b.sessionId!==null)-Number(a.sessionId!==null));
          const row = rows[0]; if (!row || row.pid === null) continue;
          if (approval.log.path !== resolve(profile.approvedRoot,path.logPath) || approval.marker.path !== dirname(approval.log.path)) fail('INVALID_CONFIG');
          const { externalAgentId: _agent, lane: _lane, ...expected } = approval;
          const evidence = await inspectDarwinProcess({ ...expected, platform: d.platform ?? process.platform, pid: row.pid, now: clock(), receiptLaunchAt: node.attemptStartedAt }, d.processRunner);
          if (evidence.pid !== null && evidence.startedAt !== null) processes.push({ pid: evidence.pid, startedAt: evidence.startedAt, identityMatched: evidence.identityMatched });
        }
        const collectedAt = clock();
        const resolved = resolveOfflineProfile({ now: collectedAt, profile, enrollment: c.enrollment, metadata: snapshot.metadata, processes, attempts: initial.nextAttempts }, mint);
        const attempts: ObserverAttemptIdentity[] = state.attempts.map(a=>({ ...a }));
        for (const a of resolved.nextAttempts) if (!attempts.some(e=>e.externalAgentId===a.externalAgentId && e.lane===a.lane && e.launchAt===a.launchAt)) attempts.push({ ...a, receiptRef: mint() });
        const enrollment = (c.enrollment as { agents: Array<{ externalAgentId: string; reportsToExternalAgentId: string | null }> }).agents;
        const roster: ExternalFleetPartialInput['enrollment'] = profile.agents.map(a=>{
          const n=resolved.nodes.find(n=>n.externalAgentId===a.externalAgentId)!, lane=n.lane ?? c.rosterLanes.find(e=>e.externalAgentId===a.externalAgentId)!.lane;
          const path=a.approvedAttemptPaths.find(p=>p.lane===lane)!, identity=n.attemptId ? attempts.find(e=>e.attemptId===n.attemptId) : undefined;
          return { externalAgentId:a.externalAgentId,attemptId:identity?.attemptId??null,receiptRef:identity?.receiptRef??null,
            reportsToExternalAgentId:enrollment.find(e=>e.externalAgentId===a.externalAgentId)!.reportsToExternalAgentId,
            lane,receiptPath:path.receiptSource==='registry-row'?path.workerReceiptPath!:path.receiptPath!,logPath:path.logPath,
            roleKind:a.roleKind,providerKind:a.providerKind,configuredModel:a.configuredModel,reportedModels:a.reportedModels,billingRoute:a.configuredBillingRoute,
            taskTools:a.taskTools,assignments:a.assignments };
        });
        const observed = await observeExternalFleetPartial({ root:profile.approvedRoot,now:collectedAt,collectedAt,companyId:binding.companyId,sourceId:binding.sourceId,
          collectorEpoch:binding.collectorEpoch,sequence:(state.committedSequence??-1)+1,enrollment:roster,processes,managerTailAnchors }, d.evidenceIO);
        const gaps: Array<{ externalAgentId: string; code: string }> = [...observed.omissions];
        const observations=observed.batch.observations.filter(n=>{
          const a=attempts.find(a=>a.attemptId===n.attemptId),e=n.evidence;
          const identity=a && a.receiptRef===e.receiptRef && a.launchAt===e.attemptStartedAt;
          const temporal=e.sourceObservedAt===null ? n.state!=='working' : [e.attemptStartedAt,e.lastSuccessfulTaskToolAt,e.terminal?.at].every(t=>t==null || t<=e.sourceObservedAt!);
          if (!identity || !temporal) gaps.push({externalAgentId:n.externalAgentId,code:identity?'SOURCE_TIME_UNQUALIFIED':'SOURCE_IDENTITY_CHANGED'});
          return identity && temporal;
        });
        const batch=externalObservationBatchSchema.parse({...observed.batch,observations,coverage:{...observed.batch.coverage,
          complete:observed.batch.coverage.complete&&observations.length===observed.batch.observations.length,observedCount:observations.length}});
        receipt={...receipt,gaps,observedCount:observations.length,enrolledCount:roster.length};
        await ledger.prepare(status,JSON.stringify(batch),attempts);
      }
      const pending = ledger.snapshot().pending!;
      const batch = externalObservationBatchSchema.parse(JSON.parse(pending.body));
      receipt={...receipt,observedCount:batch.observations.length,enrolledCount:batch.coverage.enrolledCount};
      // ONLY ledger.send may enter client.post: it rechecks exact disk bytes and
      // file+parent fsync durability on fresh AND resumed pending sends.
      const outcome=await ledger.send(status,body=>client.post(body));
      receipt={...receipt,...outcome,readback:'not_attempted'};
      if(outcome.kind==='ACKNOWLEDGED_DURABLE'||outcome.kind==='ACKNOWLEDGED_LOCAL_COMMIT_UNCONFIRMED') {
        try {readbackMatches((await client.source()).body,batch,profile,binding,clock());receipt.readback='verified';}
        catch(error){receipt.readback='unverified';receipt.code=safeCode(error);}
      }
      return receipt;
      } finally {
        // The client timeout is not physical adapter completion. Keep the ledger
        // lock until this invocation's explicit underlying cleanup has settled.
        try {
          const closed=await d.transport.quiesce();
          if(closed?.kind!=='QUIESCENT')fail('TRANSPORT_CLEANUP_UNCONFIRMED');
          receipt.transportCleanup='confirmed';
        } catch {
          receipt={...receipt,kind:'CLEANUP_UNCONFIRMED',sendOutcome:receipt.sendOutcome??receipt.kind,
            transportCleanup:'unconfirmed',code:'TRANSPORT_CLEANUP_UNCONFIRMED'};
          fail('TRANSPORT_CLEANUP_UNCONFIRMED');
        }
      }
    }, { io:d.ledgerIO });
    return result;
  } catch(error) {
    const code=safeCode(error);
    if(receipt.kind!=='PREPARATION_REFUSED')return {...receipt,kind:'CLEANUP_UNCONFIRMED',sendOutcome:receipt.sendOutcome??receipt.kind,code};
    return {...receipt,code};
  }
}
