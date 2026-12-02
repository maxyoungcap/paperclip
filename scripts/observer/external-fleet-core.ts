import { constants } from 'node:fs';
import type { Stats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { resolve, join, isAbsolute } from 'node:path';
import { readPinnedManagerWindow, copyManagerTailAnchors, type ManagerTailAnchor } from './offline-snapshot-reader.ts';
import { externalObservationBatchSchema, externalObservationSchema } from '../../packages/shared/src/validators/external-observer.ts';
import type { ExternalAssignment, ExternalObservation, ExternalObservationBatch } from '../../packages/shared/src/types/external-observer.ts';

/** Private deployment enrollment; never serialized into the observation DTO. */
export interface ExternalFleetEnrollment {
  externalAgentId: string; attemptId: string; reportsToExternalAgentId: string | null;
  lane: string; roleKind: ExternalObservation['roleKind']; providerKind: ExternalObservation['providerKind'];
  configuredModel: string | null; reportedModels: string[];
  billingRoute: ExternalObservation['configuredBillingRoute']['kind'];
  receiptRef: string; receiptPath: string; logPath: string;
  taskTools: Array<{ name: 'Read' | 'Edit' | 'Write'; filePath: string; kind: 'source_read' | 'source_write' | 'review' }>;
  assignments: ExternalAssignment[];
}
export interface ExternalFleetInput {
  root: string; now: number; collectedAt: number; companyId: string; sourceId: string;
  collectorEpoch: string; sequence: number; enrollment: ExternalFleetEnrollment[];
  /** Caller-owned process evidence, collected read-only; PID alone is insufficient. */
  processes: Array<{ pid: number; startedAt: number; identityMatched: boolean }>;
  managerTailAnchors?: ManagerTailAnchor[];
}
/** Full server roster; unresolved launches are omitted, never assigned fake UUIDs. */
export interface ExternalFleetPartialInput extends Omit<ExternalFleetInput, 'enrollment'> {
  enrollment: Array<Omit<ExternalFleetEnrollment, 'attemptId' | 'receiptRef'> & { attemptId: string | null; receiptRef: string | null }>;
}
export interface ExternalFleetPartialResult {
  batch: ExternalObservationBatch;
  /** Private diagnostics, not extra public protocol fields or raw filesystem errors. */
  omissions: Array<{ externalAgentId: string; code: 'ATTEMPT_UNRESOLVED' | 'EVIDENCE_UNAVAILABLE' | 'EVIDENCE_LIMIT' | 'EVIDENCE_CHANGED' | 'EVIDENCE_INVALID' }>;
}
/** Narrow file-I/O dependency: deployment may restrict this further; never sourced from observation data. */
export interface ObserverFileSystem {
  lstat(path: string): Promise<Stats>;
  realpath(path: string): Promise<string>;
  open(path: string, flags: number): Promise<{
    stat(): Promise<Stats>;
    read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
    close(): Promise<void>;
  }>;
}
const fileSystem: ObserverFileSystem = { lstat, realpath, open };
const MAX_FILE = 8 * 1024 * 1024;
const MAX_LINE = 256 * 1024;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fail = (code: string): never => { throw new Error(code); };
const object = (value: unknown): Record<string, any> | null => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : null;
const date = (value: unknown, ceiling: number): number | null => {
  if (typeof value !== 'string') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= ceiling ? parsed : null;
};
const canonicalErrorFlag = (value: Record<string, any>) => !Object.hasOwn(value, 'is_error') || typeof value.is_error === 'boolean';

async function readAllowed(root: string, rootIdentity: Stats, relative: string, io: ObserverFileSystem, partial = false): Promise<{ text: string; mtime: number }> {
  if (typeof relative !== 'string' || isAbsolute(relative) || relative.includes('\\')
    || relative.split('/').some(part => !part || part === '.' || part === '..')) fail('UNSAFE_PATH');
  const parts = relative.split('/'); let path = root; let checked;
  const chain: Array<{ path: string; identity: Stats; directory: boolean }> = [{ path: root, identity: rootIdentity, directory: true }];
  const verifyChain = async () => {
    for (const entry of chain) {
      const current = await io.lstat(entry.path);
      if (current.isSymbolicLink() || current.dev !== entry.identity.dev || current.ino !== entry.identity.ino
        || (entry.directory ? !current.isDirectory() : !current.isFile())) fail('UNSAFE_PATH');
    }
    if (await io.realpath(path) !== path) fail('UNSAFE_PATH');
  };
  try {
    for (const [index, part] of parts.entries()) {
      path = join(path, part); checked = await io.lstat(path);
      const directory = index !== parts.length - 1;
      if (checked.isSymbolicLink() || (directory ? !checked.isDirectory() : !checked.isFile())) fail('UNSAFE_PATH');
      chain.push({ path, identity: checked, directory });
    }
    const expected = checked;
    if (!expected) return fail('UNSAFE_PATH');
    if (!expected.isFile() || expected.size > MAX_FILE) fail('EVIDENCE_LIMIT');
    await verifyChain();
    const handle = await io.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.dev !== expected.dev || stat.ino !== expected.ino || stat.size > MAX_FILE) fail('UNSAFE_PATH');
      // Node does not expose a portable openat capability. Revalidate the approved root,
      // each ancestor, resolved path and opened regular-file identity BEFORE reading.
      // This detects these swaps; it is not a hermetic proof against adversarial repeated
      // swaps between separate syscalls. Enrollment must remain in a trusted owned tree.
      await verifyChain();
      // Bounded read, even if a concurrent writer grows the file after fstat.
      const buffer = Buffer.alloc(MAX_FILE + 1);
      let total = 0;
      while (total < buffer.length) {
        const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
        if (bytesRead === 0) break;
        total += bytesRead;
      }
      if (total > MAX_FILE) fail('EVIDENCE_LIMIT');
      const after = await handle.stat();
      if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) fail('EVIDENCE_CHANGED');
      return { text: buffer.subarray(0, total).toString('utf8'), mtime: stat.mtimeMs };
    } finally { await handle.close(); }
  } catch (error) {
    if (error instanceof Error && ['UNSAFE_PATH', 'EVIDENCE_LIMIT', 'EVIDENCE_CHANGED'].includes(error.message)) throw error;
    if (partial) {
      const code = error !== null && typeof error === 'object' && 'code' in error ? error.code : undefined;
      if (code === 'EACCES' || code === 'EPERM') fail('EVIDENCE_ACCESS_DENIED');
      if (code === 'ENOENT') fail('EVIDENCE_UNAVAILABLE');
      // Unexpected/injected programming faults must not masquerade as coverage.
      throw error;
    }
    return fail('EVIDENCE_UNAVAILABLE'); // Strict entrypoint retains original semantics.
  }
}

function validateEnrollment(input: ExternalFleetInput | ExternalFleetPartialInput, allowUnresolved = false) {
  if (!Array.isArray(input.enrollment) || input.enrollment.length > 100 || !Array.isArray(input.processes)
    || !Number.isSafeInteger(input.now) || !Number.isSafeInteger(input.collectedAt) || input.collectedAt > input.now) fail('INVALID_ENROLLMENT');
  const ids = new Set<string>(), attempts = new Set<string>(), lanes = new Set<string>();
  for (const e of input.enrollment) {
    if (!e || !uuid.test(e.externalAgentId) || (!(allowUnresolved && e.attemptId === null) && !uuid.test(e.attemptId!))
      || (!(allowUnresolved && e.attemptId === null && e.receiptRef === null) && !uuid.test(e.receiptRef!))
      || ids.has(e.externalAgentId) || (e.attemptId !== null && attempts.has(e.attemptId)) || lanes.has(e.lane)
      || typeof e.lane !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(e.lane)
      || !Array.isArray(e.assignments) || !Array.isArray(e.reportedModels) || e.reportedModels.length > 20
      || !Array.isArray(e.taskTools) || e.taskTools.length > 100
      || e.taskTools.some(t => !['Read', 'Edit', 'Write'].includes(t.name) || !isAbsolute(t.filePath)
        || resolve(t.filePath) !== t.filePath || !['source_read', 'source_write', 'review'].includes(t.kind))) fail('INVALID_ENROLLMENT');
    ids.add(e.externalAgentId); if (e.attemptId !== null) attempts.add(e.attemptId); lanes.add(e.lane);
  }
  const parent = new Map(input.enrollment.map(e => [e.externalAgentId, e.reportsToExternalAgentId]));
  for (const e of input.enrollment) {
    if (e.reportsToExternalAgentId && !ids.has(e.reportsToExternalAgentId)) fail('INVALID_ENROLLMENT');
    const seen = new Set<string>(); let id: string | null | undefined = e.externalAgentId;
    while (id) { if (seen.has(id)) fail('INVALID_ENROLLMENT'); seen.add(id); id = parent.get(id); }
  }
}

/** Bounded single-snapshot parser. No daemon, transport, process command, execution or provider SDK. */
export async function observeExternalFleet(input: ExternalFleetInput, io: ObserverFileSystem = fileSystem): Promise<ExternalObservationBatch> {
  validateEnrollment(input);
  let root: string;
  try { root = await io.realpath(input.root); } catch { fail('EVIDENCE_UNAVAILABLE'); }
  let rootIdentity: Stats;
  try { rootIdentity = await io.lstat(root!); } catch { return fail('EVIDENCE_UNAVAILABLE'); }
  if (!rootIdentity!.isDirectory() || rootIdentity!.isSymbolicLink()) fail('UNSAFE_PATH');
  const observations: ExternalObservation[] = [];
  for (const e of input.enrollment) {
    observations.push(await extractObservation(input, e, root!, rootIdentity!, io));
  }
  return assembleBatch(input, observations);
}

async function extractObservation(input: ExternalFleetInput | ExternalFleetPartialInput, e: ExternalFleetEnrollment,
  root: string, rootIdentity: Stats, io: ObserverFileSystem, partial = false): Promise<ExternalObservation> {
  const anchors=copyManagerTailAnchors(input);
  const selected=anchors.filter(a=>a.externalAgentId===e.externalAgentId&&a.lane===e.lane);
  if(selected.length>1)fail('INVALID_TAIL_ANCHOR');
  let window:Awaited<ReturnType<typeof readPinnedManagerWindow>>|undefined;
  if(selected.length){
    if(e.roleKind!=='manager'||selected[0].receipt.path!==e.receiptPath||selected[0].log.path!==e.logPath)fail('INVALID_TAIL_ANCHOR');
    window=await readPinnedManagerWindow({root,now:input.collectedAt,anchor:selected[0]},io);
  }
  const receiptFile=window?{text:window.receiptText}:await readAllowed(root,rootIdentity,e.receiptPath,io,partial);
  const log=window?{text:window.text,mtime:window.sourceObservedAt}:await readAllowed(root,rootIdentity,e.logPath,io,partial);
  let receipt: Record<string, any>;
  try { receipt = object(JSON.parse(receiptFile.text)) ?? fail('EVIDENCE_INVALID'); } catch { fail('EVIDENCE_INVALID'); }
  const originalStartedAt = date(receipt!.startedUTC, input.collectedAt);
  const hasResume = Object.hasOwn(receipt!, 'resumedUTC') || Object.hasOwn(receipt!, 'resumed_session');
  const resumedAt = hasResume ? date(receipt!.resumedUTC, input.collectedAt) : null;
  const resumedSession = typeof receipt!.resumed_session === 'string' && uuid.test(receipt!.resumed_session) ? receipt!.resumed_session : null;
  const launchValid = originalStartedAt !== null && (!hasResume || (resumedAt !== null && resumedAt >= originalStartedAt && resumedSession !== null));
  const startedAt = launchValid ? (hasResume ? resumedAt : originalStartedAt) : null;
  const matchingProcesses = input.processes.filter(p => Number.isSafeInteger(p.pid) && p.pid === receipt!.pid);
  const processMatched = matchingProcesses.length === 1 && matchingProcesses[0].identityMatched === true
    && startedAt !== null && Number.isFinite(matchingProcesses[0].startedAt)
    && Math.abs(matchingProcesses[0].startedAt - startedAt) <= 2000;
  let session: string | null = null, reportedModel: string | null = null, complete = launchValid;
  let lastTool: number | null = null, toolKind: ExternalObservation['evidence']['lastSuccessfulTaskToolKind'] = null;
  let terminal: ExternalObservation['evidence']['terminal'] = null;
  const tools = new Map<string, { kind: 'source_read' | 'source_write' | 'review' }>();
  const seenCalls = new Set<string>();
  const completed = new Set<string>();
  const lines = log.text.split('\n');
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]; if (!line.trim()) continue;
    if (Buffer.byteLength(line) > MAX_LINE) { complete = false; continue; }
    let x: Record<string, any> | null;
    try { x = object(JSON.parse(line)); } catch { complete = false; continue; }
    if (!x) { complete = false; continue; }
    if (x.type === 'system' && x.subtype === 'init') {
      session = typeof x.session_id === 'string' && uuid.test(x.session_id) ? x.session_id : null;
      reportedModel = typeof x.model === 'string' && e.reportedModels.includes(x.model) ? x.model : null;
      tools.clear(); seenCalls.clear(); completed.clear(); lastTool = null; toolKind = null; terminal = null;
      // Appended historical attempts do not contaminate the latest init. Invalid
      // evidence AFTER this boundary still makes this attempt incomplete.
      complete = launchValid;
      continue;
    }
    if (!session || x.session_id !== session) continue;
    const boundToAttempt = launchValid && (!hasResume || session === resumedSession);
    if (x.type === 'result') {
      if (!canonicalErrorFlag(x)) { complete = false; continue; }
      const at = date(x.timestamp, input.collectedAt);
      if (!boundToAttempt || startedAt === null || at === null || at < startedAt) { complete = false; continue; }
      if (terminal) continue;
      const kind = x.subtype === 'success' && x.is_error !== true ? 'success'
        : x.subtype === 'error_max_turns' ? 'max_turns'
        : x.subtype === 'error_rate_limit' || x.subtype === 'error_quota' ? 'limit'
        : x.is_error === true ? 'error' : 'other';
      terminal = { kind, at }; continue;
    }
    if (terminal) continue; // Terminal wins by event order until a new init, irrespective of timestamps.
    const message = object(x.message);
    for (const raw of Array.isArray(message?.content) ? message.content : []) {
      const block = object(raw); if (!block) continue;
      if (x.type === 'assistant' && block.type === 'tool_use' && typeof block.id === 'string') {
        if (seenCalls.has(block.id)) { complete = false; continue; }
        seenCalls.add(block.id);
        const args = object(block.input);
        const rule = e.taskTools.find(t => t.name === block.name && t.filePath === args?.file_path);
        if (rule) tools.set(block.id, { kind: rule.kind });
      }
      if (x.type === 'user' && block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
        if (!canonicalErrorFlag(block)) { complete = false; continue; }
        const tool = tools.get(block.tool_use_id); if (!tool || completed.has(block.tool_use_id)) continue;
        completed.add(block.tool_use_id);
        const at = date(x.timestamp, input.collectedAt);
        if (boundToAttempt && block.is_error !== true && at !== null && startedAt !== null && at >= startedAt && e.assignments.length) {
          lastTool = at; toolKind = tool.kind;
        }
      }
    }
  }
  if(window?.prefixOmitted)complete=false;
  const sessionBound = launchValid && session !== null && (!hasResume || session === resumedSession);
  if (!sessionBound) complete = false;
  const freshness = input.now - input.collectedAt <= 45_000 ? 'fresh' : 'stale';
  let state: ExternalObservation['state'] = 'unknown', reason: ExternalObservation['reasonCode'] = 'no_task_evidence';
  if (freshness !== 'fresh') reason = 'collector_stale';
  else if (!complete) reason = 'evidence_incomplete';
  else if (terminal) {
    state = terminal.kind === 'success' ? 'returned' : terminal.kind === 'limit' ? 'limited' : 'stopped';
    reason = terminal.kind === 'success' ? 'attempt_returned' : terminal.kind === 'max_turns' ? 'turn_limit'
      : terminal.kind === 'limit' ? 'limit_reported' : 'attempt_error';
  } else if (!processMatched) reason = 'process_unverified';
  else if (lastTool !== null && input.now - lastTool <= 120_000) { state = 'working'; reason = 'task_tool_verified'; }
  else if (lastTool !== null) reason = 'work_evidence_old';
  return { externalAgentId: e.externalAgentId, attemptId: e.attemptId, externalSessionId: session,
    reportsToExternalAgentId: e.reportsToExternalAgentId, roleKind: e.roleKind, providerKind: e.providerKind,
    configuredModel: e.configuredModel, reportedModel, state, reasonCode: reason,
    configuredBillingRoute: { kind: e.billingRoute, basis: 'configured_route' },
    recordedBilling: { kind: 'unknown', basis: 'unavailable' },
    allowance: { state: 'unknown', remainingLabel: null, remainingPercent: null, resetsAt: null,
      observedAt: null, shared: null, reason: 'no_authorized_passive_observation' },
    assignments: e.assignments.map(a => ({ sourceKey: a.sourceKey, projectKey: a.projectKey, ticketId: a.ticketId, state: a.state })),
    evidence: { receiptRef: e.receiptRef, parserVersion: 1, processIdentityMatched: processMatched,
      attemptStartedAt: startedAt, sessionBound,
      lastSuccessfulTaskToolAt: lastTool, lastSuccessfulTaskToolKind: toolKind, terminal,
      sourceObservedAt: log.mtime!==null&&log.mtime <= input.collectedAt ? Math.floor(log.mtime) : null,
      freshness, coverage: complete ? 'complete' : 'incomplete' },
  };
}

function assembleBatch(input: ExternalFleetInput | ExternalFleetPartialInput, observations: ExternalObservation[]): ExternalObservationBatch {
  const batch = { schemaVersion: 1, companyId: input.companyId, sourceId: input.sourceId,
    collectorEpoch: input.collectorEpoch, sequence: input.sequence, collectedAt: input.collectedAt,
    coverage: { complete: observations.length === input.enrollment.length && observations.every(o => o.evidence.coverage === 'complete'), enrolledCount: input.enrollment.length, observedCount: observations.length }, observations };
  const parsed = externalObservationBatchSchema.safeParse(batch);
  if (!parsed.success) fail('INVALID_OBSERVATION');
  return parsed.data!;
}

/** Separate partial composition. Full roster/parent validation precedes all I/O.
 * Unknown/omitted parents remain real server UUIDs; no synthetic source facts.
 */
export async function observeExternalFleetPartial(input: ExternalFleetPartialInput, io: ObserverFileSystem = fileSystem): Promise<ExternalFleetPartialResult> {
  validateEnrollment(input, true);
  for (const e of input.enrollment) {
    for (const path of [e.receiptPath, e.logPath]) {
      if (typeof path !== 'string' || isAbsolute(path) || path.includes('\\')
        || path.split('/').some(part => !part || part === '.' || part === '..')) fail('UNSAFE_PATH');
    }
    if (!externalObservationSchema.shape.roleKind.safeParse(e.roleKind).success
      || !externalObservationSchema.shape.providerKind.safeParse(e.providerKind).success
      || !externalObservationSchema.shape.configuredModel.safeParse(e.configuredModel).success
      || !externalObservationSchema.shape.configuredBillingRoute.shape.kind.safeParse(e.billingRoute).success
      || !externalObservationSchema.shape.assignments.safeParse(e.assignments).success) fail('INVALID_ENROLLMENT');
  }
  let root: string, rootIdentity: Stats;
  try { root = await io.realpath(input.root); rootIdentity = await io.lstat(root); }
  catch (error) {
    const code = error !== null && typeof error === 'object' && 'code' in error ? error.code : undefined;
    if (code === 'EACCES' || code === 'EPERM') fail('EVIDENCE_ACCESS_DENIED');
    if (code === 'ENOENT') fail('EVIDENCE_UNAVAILABLE');
    throw error;
  }
  if (!rootIdentity.isDirectory() || rootIdentity.isSymbolicLink()) fail('UNSAFE_PATH');
  const observations: ExternalObservation[] = [], omissions: ExternalFleetPartialResult['omissions'] = [];
  const omittable = new Set(['EVIDENCE_UNAVAILABLE', 'EVIDENCE_LIMIT', 'EVIDENCE_CHANGED', 'EVIDENCE_INVALID']);
  for (const e of input.enrollment) {
    if (e.attemptId === null) { omissions.push({ externalAgentId: e.externalAgentId, code: 'ATTEMPT_UNRESOLVED' }); continue; }
    // Full admission above requires a UUID reference for every resolved node.
    if (e.receiptRef === null) return fail('INVALID_ENROLLMENT');
    try { observations.push(await extractObservation(input, { ...e, attemptId: e.attemptId, receiptRef: e.receiptRef }, root, rootIdentity, io, true)); }
    catch (error) {
      if (!(error instanceof Error) || !omittable.has(error.message)) throw error;
      omissions.push({ externalAgentId: e.externalAgentId, code: error.message as ExternalFleetPartialResult['omissions'][number]['code'] });
    }
  }
  return { batch: assembleBatch(input, observations), omissions };
}
