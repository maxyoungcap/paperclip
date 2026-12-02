import { randomUUID } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import { externalAssignmentSchema, externalObservationSchema } from '../../packages/shared/src/validators/external-observer.ts';
import type { ExternalAssignment, ExternalObservation } from '../../packages/shared/src/types/external-observer.ts';

// Private offline input, NOT a server API or an authentication decision. The
// caller supplies an authorized normalized enrollment snapshot (enroll response
// crosswalk + admin source projection + approved project tuple). No I/O occurs.
type Assignment = ExternalAssignment;
type Role = ExternalObservation['roleKind'];
type Provider = ExternalObservation['providerKind'];
interface Binding { companyId: string; sourceId: string; sourceKey: string; collectorEpoch: string }
interface AttemptPath { lane: string; receiptSource: 'registry-row' | 'manager-receipt'; receiptPath: string | null; logPath: string; workerReceiptPath?: string }
interface Profile {
  profileVersion: 1; adapter: 'managed-pool-claude-jsonl-v1'; binding: Binding;
  approvedRoot: string; registryPath: 'control/workers.json';
  agents: Array<{ agentKey: string; externalAgentId: string; reportsToAgentKey: string | null;
    roleKind: Role; providerKind: Provider; approvedLaneAliases: string[]; approvedAttemptPaths: AttemptPath[];
    configuredModel: string | null; reportedModels: string[]; configuredBillingRoute: 'subscription_lane' | 'api_lane' | 'unknown';
    taskTools: Array<{ name: 'Read' | 'Edit' | 'Write'; filePath: string; kind: 'source_read' | 'source_write' | 'review' }>;
    assignments: Assignment[] }>;
}
interface Enrollment extends Binding {
  projects: Array<{ sourceKey: 'redmine'; projectKey: 'buildme' }>;
  agents: Array<{ agentKey: string; externalAgentId: string; reportsToExternalAgentId: string | null; roleKind: Role; providerKind: Provider }>;
}
interface Metadata extends AttemptPath {
  pid: number | null; startedUTC: string; resumedUTC?: string; resumed_session?: string;
  sessionId: string | null; observedAt: number; fileBytes: number; latestInitWindowBytes: number | null;
  toolNames: Array<'Read' | 'Edit' | 'Write' | 'Bash' | 'other'>;
  terminal: { kind: 'success' | 'max_turns' | 'error' | 'limit' | 'other'; at: number | null } | null;
}
interface Attempt { externalAgentId: string; lane: string; launchAt: number; attemptId: string }
interface Input { now: number; profile: Profile; enrollment: Enrollment; metadata: Metadata[];
  processes: Array<{ pid: number; startedAt: number; identityMatched: boolean }>; attempts: Attempt[] }
// A small, strict JSON-shape boundary. No coercion, strip-on-parse, custom object
// prototypes or accessor execution; existing shared validators own shared fields.
type Check = (value: unknown) => boolean;
const plain = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object'
  && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null)
  && Reflect.ownKeys(v).every(k => {
    const d = Object.getOwnPropertyDescriptor(v, k)!;
    return typeof k === 'string' && d.enumerable === true && Object.hasOwn(d, 'value');
  });
const shape = (fields: Record<string, Check>): Check => v => plain(v)
  && Reflect.ownKeys(v).every(k => typeof k === 'string' && Object.hasOwn(fields, k))
  && Object.entries(fields).every(([k, check]) => check(Object.hasOwn(v, k) ? v[k] : undefined));
const array = (check: Check, max: number, min = 0): Check => v => Array.isArray(v)
  && Object.getPrototypeOf(v) === Array.prototype && v.length >= min && v.length <= max
  && Reflect.ownKeys(v).length === v.length + 1
  && Reflect.ownKeys(v).every(k => {
    const d = Object.getOwnPropertyDescriptor(v, k)!;
    return Object.hasOwn(d, 'value') && (k === 'length' || (typeof k === 'string'
      && /^(0|[1-9][0-9]*)$/.test(k) && Number(k) < v.length && d.enumerable === true));
  }) && v.every(check);
const nullable = (check: Check): Check => v => v === null || check(v);
const optional = (check: Check): Check => v => v === undefined || check(v);
const exact = (...values: unknown[]): Check => v => values.includes(v);
const text = (max: number): Check => v => typeof v === 'string' && v.length <= max;
const token: Check = v => typeof v === 'string' && /^[a-z][a-z0-9_-]{0,99}$/.test(v);
const time: Check = v => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 8_640_000_000_000_000;
const count: Check = v => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const pid: Check = v => typeof v === 'number' && Number.isInteger(v) && v >= 2 && v <= 2_147_483_647;
const uuid: Check = v => externalObservationSchema.shape.externalAgentId.safeParse(v).success;
const role: Check = v => externalObservationSchema.shape.roleKind.safeParse(v).success;
const provider: Check = v => externalObservationSchema.shape.providerKind.safeParse(v).success;
const model: Check = v => externalObservationSchema.shape.configuredModel.safeParse(v).success;
const relative: Check = v => typeof v === 'string' && v.length <= 2048 && !isAbsolute(v) && !v.includes('\\') && !v.includes('\0')
  && v.split('/').every(p => !!p && p !== '.' && p !== '..');
const absolute: Check = v => typeof v === 'string' && v.length <= 2048 && !v.includes('\0') && isAbsolute(v) && resolve(v) === v;
const bindingFields = { companyId: uuid, sourceId: uuid, sourceKey: token, collectorEpoch: uuid };
const pathFields = { lane: token, receiptSource: exact('registry-row', 'manager-receipt'), receiptPath: nullable(relative), logPath: relative, workerReceiptPath: optional(relative) };
const profileCheck = shape({ profileVersion: exact(1), adapter: exact('managed-pool-claude-jsonl-v1'), binding: shape(bindingFields),
  approvedRoot: absolute, registryPath: exact('control/workers.json'), agents: array(shape({ agentKey: token, externalAgentId: uuid,
    reportsToAgentKey: nullable(token), roleKind: role, providerKind: provider, approvedLaneAliases: array(token, 32, 1),
    approvedAttemptPaths: array(shape(pathFields), 32, 1), configuredModel: model, reportedModels: array(v => typeof v === 'string' && model(v), 20),
    configuredBillingRoute: exact('subscription_lane', 'api_lane', 'unknown'),
    taskTools: array(shape({ name: exact('Read', 'Edit', 'Write'), filePath: absolute, kind: exact('source_read', 'source_write', 'review') }), 100),
    assignments: array(v => plain(v) && externalAssignmentSchema.safeParse(v).success, 32),
  }), 100, 1),
});
const enrollmentCheck = shape({ ...bindingFields, projects: array(shape({ sourceKey: exact('redmine'), projectKey: exact('buildme') }), 20),
  agents: array(shape({ agentKey: token, externalAgentId: uuid, reportsToExternalAgentId: nullable(uuid), roleKind: role, providerKind: provider }), 100, 1) });
const metadataCheck = array(shape({ ...pathFields, pid: nullable(pid), startedUTC: text(128), resumedUTC: optional(text(128)), resumed_session: optional(text(128)),
  sessionId: nullable(uuid), observedAt: time, fileBytes: count, latestInitWindowBytes: nullable(count),
  toolNames: array(exact('Read', 'Edit', 'Write', 'Bash', 'other'), 100),
  terminal: nullable(shape({ kind: exact('success', 'max_turns', 'error', 'limit', 'other'), at: nullable(time) })),
}), 500);
const attemptsCheck = array(shape({ externalAgentId: uuid, lane: token, launchAt: time, attemptId: uuid }), 4096);
function validateInput(raw: unknown): Input {
  if (!shape({ now: time, profile: () => true, enrollment: () => true, metadata: () => true, processes: () => true, attempts: () => true })(raw)) fail('INVALID_PROFILE');
  const v = raw as Record<string, unknown>;
  if (!profileCheck(v.profile)) fail('INVALID_PROFILE');
  if (!enrollmentCheck(v.enrollment)) fail('BINDING_MISMATCH');
  if (!metadataCheck(v.metadata)) fail('INVALID_METADATA');
  if (!attemptsCheck(v.attempts)) fail('INVALID_ATTEMPTS');
  if (!array(shape({ pid, startedAt: time, identityMatched: v => typeof v === 'boolean' }), 500)(v.processes)) fail('INVALID_PROFILE');
  return raw as Input;
}
type Diagnostic = 'NO_RECEIPT_METADATA' | 'UNENROLLED_LANE' | 'AMBIGUOUS_ATTEMPT' | 'LAUNCH_UNVERIFIED'
  | 'PROCESS_UNVERIFIED' | 'SESSION_UNBOUND' | 'STALE_METADATA' | 'FUTURE_METADATA' | 'STREAM_LIMIT'
  | 'INIT_WINDOW_UNKNOWN' | 'UNCLASSIFIED_TOOLS' | 'NO_CLASSIFIED_TASK_RULES' | 'TERMINAL_TIME_UNAVAILABLE'
  | 'TERMINAL_NOT_CURRENT' | 'ATTEMPT_STATE_CAPACITY';
export interface OfflineProfileResolution {
  kind: 'offline_profile_resolution'; activationEligible: false;
  diagnostics: Array<'FILESYSTEM_TRUST_NOT_EVALUATED' | 'PROCESS_FACTS_CALLER_SUPPLIED' | 'UNENROLLED_LANE'>;
  nodes: Array<{ agentKey: string; externalAgentId: string; reportsToExternalAgentId: string | null;
    lane: string | null; attemptId: string | null; attemptStartedAt: number | null; sessionId: string | null;
    processIdentityMatched: boolean; activity: 'not_evaluated'; assignments: Assignment[]; diagnostics: Diagnostic[] }>;
  nextAttempts: Attempt[];
}
const fail = (code: string): never => { throw new Error(code); };
const key = (id: string, lane: string, launch: number) => JSON.stringify([id, lane, launch]);
const parseTime = (value: string | undefined, now: number): number | null => {
  if (value === undefined || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const n = Date.parse(value); return Number.isFinite(n) && n >= 0 && n <= now ? n : null;
};
function launch(row: Metadata, now: number): number | null {
  const original = parseTime(row.startedUTC, now);
  if (original === null) return null;
  if (!Object.hasOwn(row, 'resumedUTC') && !Object.hasOwn(row, 'resumed_session')) return original;
  const resume = parseTime(row.resumedUTC, now);
  return resume !== null && resume >= original && uuid(row.resumed_session) ? resume : null;
}
function approvedPath(path: AttemptPath) {
  if (path.receiptSource === 'registry-row') return path.receiptPath === null && path.logPath === `workers/${path.lane}/worker.jsonl`
    && path.workerReceiptPath === `workers/${path.lane}/receipt.json`;
  const match = /^managers\/(ui|blueprints|runtime|models)\/receipt\.json$/.exec(path.receiptPath ?? '');
  return !!match && path.logPath === `managers/${match[1]}/manager.jsonl` && path.workerReceiptPath === undefined;
}
function validateBindings(profile: Profile, snapshot: Enrollment) {
  for (const field of ['companyId', 'sourceId', 'sourceKey', 'collectorEpoch'] as const) {
    if (profile.binding[field] !== snapshot[field]) fail('BINDING_MISMATCH');
  }
  const agents = new Map(snapshot.agents.map(a => [a.agentKey, a]));
  const ids = new Set(snapshot.agents.map(a => a.externalAgentId));
  if (agents.size !== snapshot.agents.length || ids.size !== agents.size || profile.agents.length !== agents.size) fail('BINDING_MISMATCH');
  const keys = new Set<string>(), aliases = new Map<string, Profile['agents'][number]>();
  for (const a of profile.agents) {
    const server = agents.get(a.agentKey);
    if (keys.has(a.agentKey) || !server || server.externalAgentId !== a.externalAgentId || server.roleKind !== a.roleKind
      || server.providerKind !== a.providerKind || server.reportsToExternalAgentId !== (a.reportsToAgentKey === null ? null : agents.get(a.reportsToAgentKey)?.externalAgentId)) fail('BINDING_MISMATCH');
    keys.add(a.agentKey);
    const pathLanes = new Set(a.approvedAttemptPaths.map(p => p.lane));
    if (pathLanes.size !== a.approvedAttemptPaths.length || pathLanes.size !== a.approvedLaneAliases.length) fail('INVALID_PROFILE');
    for (const alias of a.approvedLaneAliases) {
      if (aliases.has(alias) || !pathLanes.has(alias)) fail('INVALID_PROFILE');
      aliases.set(alias, a);
    }
    if (a.approvedAttemptPaths.some(p => !approvedPath(p))) fail('INVALID_PROFILE');
    if (a.assignments.some(t => !snapshot.projects.some(p => p.sourceKey === t.sourceKey && p.projectKey === t.projectKey))) fail('BINDING_MISMATCH');
  }
  const parents = new Map(snapshot.agents.map(a => [a.externalAgentId, a.reportsToExternalAgentId]));
  for (const a of snapshot.agents) {
    const seen = new Set<string>(); let id: string | null = a.externalAgentId;
    while (id !== null) {
      if (!parents.has(id) || seen.has(id)) fail('BINDING_MISMATCH');
      seen.add(id); id = parents.get(id)!;
    }
  }
  return aliases;
}

/** Pure proposed-state transition. It authenticates nothing and writes nothing.
 * A caller must retain nextAttempts durably before relying on the same identity
 * after restart; this function does not enroll/send/inspect/read the real fleet.
 */
export function resolveOfflineProfile(raw: unknown, newAttemptId: () => string = randomUUID): OfflineProfileResolution {
  const { profile, enrollment, metadata, processes, attempts, now } = validateInput(raw);
  const aliases = validateBindings(profile, enrollment);
  const byId = new Map(profile.agents.map(a => [a.externalAgentId, a]));
  const state = new Map<string, Attempt>(), usedIds = new Set<string>();
  for (const entry of attempts) {
    const owner = byId.get(entry.externalAgentId), k = key(entry.externalAgentId, entry.lane, entry.launchAt);
    if (!owner?.approvedLaneAliases.includes(entry.lane) || state.has(k) || usedIds.has(entry.attemptId) || entry.launchAt > now) fail('INVALID_ATTEMPTS');
    state.set(k, entry); usedIds.add(entry.attemptId);
  }
  const out: OfflineProfileResolution = { kind: 'offline_profile_resolution', activationEligible: false,
    diagnostics: ['FILESYSTEM_TRUST_NOT_EVALUATED', 'PROCESS_FACTS_CALLER_SUPPLIED'], nodes: [], nextAttempts: [] };
  const rows = new Map<string, Metadata[]>();
  for (const row of metadata) {
    const owner = aliases.get(row.lane);
    if (!owner) { if (!out.diagnostics.includes('UNENROLLED_LANE')) out.diagnostics.push('UNENROLLED_LANE'); continue; }
    const path = owner.approvedAttemptPaths.find(p => p.lane === row.lane)!;
    if (row.logPath !== path.logPath || row.receiptPath !== path.receiptPath || row.receiptSource !== path.receiptSource) fail('INVALID_METADATA');
    const list = rows.get(owner.externalAgentId) ?? [];
    // Keep metadata as facts; do not invoke user object serialization hooks.
    list.push(row);
    rows.set(owner.externalAgentId, list);
  }
  for (const a of profile.agents) {
    const diagnostics: Diagnostic[] = [];
    const candidates = rows.get(a.externalAgentId) ?? [];
    // Session discovery, observation time and field order do not create a new
    // launch. Select the newest snapshot within each immutable attempt key.
    const launches = new Map<string, { row: Metadata; at: number }>();
    for (const row of candidates) {
      const at = launch(row, now);
      if (at === null) continue;
      const k = key(a.externalAgentId, row.lane, at), previous = launches.get(k);
      if (!previous || row.observedAt > previous.row.observedAt
        || (row.observedAt === previous.row.observedAt && row.sessionId !== null && previous.row.sessionId === null)) {
        launches.set(k, { row, at });
      }
    }
    const valid = [...launches.values()];
    const matched = valid.filter(c => {
      const matches = processes.filter(p => p.pid === c.row.pid);
      return matches.length === 1 && matches[0].identityMatched && Math.abs(matches[0].startedAt - c.at) <= 2000;
    });
    const candidate = valid.length === 1 ? valid[0] : matched.length === 1 ? matched[0] : null;
    if (!candidates.length) diagnostics.push('NO_RECEIPT_METADATA');
    else if (!valid.length) diagnostics.push('LAUNCH_UNVERIFIED');
    else if (!candidate) diagnostics.push('AMBIGUOUS_ATTEMPT');
    let attemptId: string | null = null;
    if (candidate) {
      const { row, at } = candidate;
      const k = key(a.externalAgentId, row.lane, at);
      const existing = state.get(k);
      if (existing) attemptId = existing.attemptId;
      else if (state.size >= 4096) diagnostics.push('ATTEMPT_STATE_CAPACITY');
      else {
        let minted: string;
        try { minted = newAttemptId(); } catch { return fail('ATTEMPT_ID_UNAVAILABLE'); }
        if (!uuid(minted) || usedIds.has(minted)) fail('ATTEMPT_ID_UNAVAILABLE');
        state.set(k, { externalAgentId: a.externalAgentId, lane: row.lane, launchAt: at, attemptId: minted });
        usedIds.add(minted); attemptId = minted;
      }
      if (!matched.includes(candidate)) diagnostics.push('PROCESS_UNVERIFIED');
      if (row.resumed_session && row.sessionId !== row.resumed_session) diagnostics.push('SESSION_UNBOUND');
      if (row.observedAt > now) diagnostics.push('FUTURE_METADATA');
      else if (now - row.observedAt > 45000) diagnostics.push('STALE_METADATA');
      if (row.fileBytes > 8 * 1024 * 1024 || (row.latestInitWindowBytes !== null && row.latestInitWindowBytes > 8 * 1024 * 1024)) diagnostics.push('STREAM_LIMIT');
      if (row.latestInitWindowBytes === null) diagnostics.push('INIT_WINDOW_UNKNOWN');
      if (row.toolNames.some(t => t === 'Bash' || t === 'other')) diagnostics.push('UNCLASSIFIED_TOOLS');
      if (!a.taskTools.length) diagnostics.push('NO_CLASSIFIED_TASK_RULES');
      if (row.terminal?.at === null) diagnostics.push('TERMINAL_TIME_UNAVAILABLE');
      else if (row.terminal && (row.terminal.at < at || row.terminal.at > now)) diagnostics.push('TERMINAL_NOT_CURRENT');
    }
    out.nodes.push({ agentKey: a.agentKey, externalAgentId: a.externalAgentId,
      reportsToExternalAgentId: enrollment.agents.find(n => n.externalAgentId === a.externalAgentId)!.reportsToExternalAgentId,
      lane: candidate?.row.lane ?? null, attemptId, attemptStartedAt: candidate?.at ?? null,
      sessionId: candidate?.row.sessionId ?? null, processIdentityMatched: candidate !== null && matched.includes(candidate),
      activity: 'not_evaluated', assignments: a.assignments.map(x => ({ ...x })), diagnostics });
  }
  out.nextAttempts = [...state.values()].map(x => ({ ...x }));
  return out;
}

/** Bind an explicitly allowlisted REAL dispatcher receipt to the selected registry
 * launch. Supplied JSON snapshot only: no file read, normalized virtual receipt,
 * source writeback, launch allocation or process/auth attestation occurs here.
 */
export function bindOfflineWorkerReceipt(raw: unknown, selected: unknown, supplied: unknown): {
  receiptPath: string; logPath: string; pid: number; launchAt: number;
} {
  const input = validateInput(raw);
  validateBindings(input.profile, input.enrollment);
  if (!shape({ externalAgentId: uuid, lane: token, launchAt: time })(selected)) fail('RECEIPT_BINDING_MISMATCH');
  const chosen = selected as { externalAgentId: string; lane: string; launchAt: number };
  const receiptCheck = shape({ path: relative, value: shape({ lane: token, pid, startedUTC: text(128), log: absolute,
    resumedUTC: optional(text(128)), resumed_session: optional(uuid), manager: optional(token), tier: optional(text(100)),
    task: optional(absolute), state: optional(text(128)),
  }) });
  if (!receiptCheck(supplied)) fail('RECEIPT_BINDING_MISMATCH');
  const actual = supplied as { path: string; value: { lane: string; pid: number; startedUTC: string; log: string; resumedUTC?: string; resumed_session?: string } };
  const owner = input.profile.agents.find(a => a.externalAgentId === chosen.externalAgentId);
  const path = owner?.approvedAttemptPaths.find(p => p.lane === chosen.lane);
  if (!path || path.receiptSource !== 'registry-row' || !path.workerReceiptPath || actual.path !== path.workerReceiptPath) return fail('RECEIPT_BINDING_MISMATCH');
  let row: Metadata | undefined;
  for (const candidate of input.metadata) {
    if (candidate.lane !== chosen.lane || launch(candidate, input.now) !== chosen.launchAt) continue;
    if (!row || candidate.observedAt > row.observedAt
      || (candidate.observedAt === row.observedAt && candidate.sessionId !== null && row.sessionId === null)) row = candidate;
  }
  if (!row || row.receiptSource !== path.receiptSource || row.receiptPath !== path.receiptPath || row.logPath !== path.logPath
    || actual.value.lane !== row.lane || actual.value.pid !== row.pid || actual.value.startedUTC !== row.startedUTC
    || actual.value.log !== resolve(input.profile.approvedRoot, path.logPath)
    || actual.value.resumedUTC !== row.resumedUTC || actual.value.resumed_session !== row.resumed_session) fail('RECEIPT_BINDING_MISMATCH');
  return { receiptPath: path.workerReceiptPath, logPath: path.logPath, pid: actual.value.pid, launchAt: chosen.launchAt };
}
