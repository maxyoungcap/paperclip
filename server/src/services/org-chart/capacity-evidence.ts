import { and, eq } from 'drizzle-orm';
import { externalObserverSources as sources, type Db } from '@paperclipai/db';
import { agentCapacityEvidenceSchema, capacityEvidenceResponseSchema, type AgentCapacityEvidence, type CapacityEvidenceResponse } from '@paperclipai/shared';
import { notFound } from '../../errors.js';
import { readPrivateFile, type PrivateFileIo, type PrivateFileRefusal } from './capacity-evidence-io.js';

/** Root operator-owned binding: local immutable snapshot path + exact identity. */
export interface CapacityEvidenceBinding {
  companyId: string; sourceId: string; collectorEpoch: string; snapshotPath: string;
}
export interface CapacityEvidenceSourceProof { id: string; companyId: string; collectorEpoch: string }
export type LookupSource = (companyId: string, sourceId: string) => Promise<CapacityEvidenceSourceProof | null>;
export interface CapacityEvidenceService { read: (companyId: string, sourceId: string) => Promise<CapacityEvidenceResponse> }

export const SNAPSHOT_MAX_BYTES = 64 * 1024;

/** Operator env config ONLY. Never request-supplied; absent or empty means disabled. */
export function readCapacityEvidenceBindings(env: Record<string, string | undefined> = process.env): CapacityEvidenceBinding[] {
  const raw = env.PAPERCLIP_CAPACITY_EVIDENCE_BINDINGS;
  if (raw === undefined || raw.trim() === '' || raw.trim() === '[]') return [];
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error('PAPERCLIP_CAPACITY_EVIDENCE_BINDINGS is not valid JSON'); }
  if (!Array.isArray(value) || value.length > 20) throw new Error('PAPERCLIP_CAPACITY_EVIDENCE_BINDINGS must be a bounded array');
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  return value.map(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('Capacity evidence binding must be an object');
    const keys = Object.keys(entry).sort();
    if (keys.join(',') !== 'collectorEpoch,companyId,snapshotPath,sourceId') throw new Error('Capacity evidence binding has unexpected keys');
    const b = entry as Record<string, unknown>;
    if (typeof b.companyId !== 'string' || typeof b.sourceId !== 'string' || typeof b.collectorEpoch !== 'string'
      || !uuid.test(b.companyId) || !uuid.test(b.sourceId) || !uuid.test(b.collectorEpoch)
      || typeof b.snapshotPath !== 'string' || !b.snapshotPath.startsWith('/')) {
      throw new Error('Capacity evidence binding has invalid fields');
    }
    return { companyId: b.companyId, sourceId: b.sourceId, collectorEpoch: b.collectorEpoch, snapshotPath: b.snapshotPath };
  });
}

function lookupSourceFromDb(db: Db): LookupSource {
  return async (companyId, sourceId) => {
    const [found] = await db.select({ id: sources.id, companyId: sources.companyId, collectorEpoch: sources.collectorEpoch })
      .from(sources).where(and(eq(sources.companyId, companyId), eq(sources.id, sourceId)));
    return found ?? null;
  };
}

/** Bounded JSON parser: validate lexical structure and decoded keys per object.
 * JSON.parse is used only on a complete string token to decode/validate its
 * escapes. No reviver or raw-key scanner can silently overwrite duplicates.
 */
function parseJsonStrict(raw: Buffer): unknown {
  const text = raw.toString('utf8');
  let i = 0;
  const invalid = (): never => { throw new SnapshotInvalid(); };
  const whitespace = () => { while (i < text.length && /[ \t\r\n]/.test(text[i]!)) i++; };
  const string = (): string => {
    if (text[i] !== '"') return invalid();
    const start = i++;
    let escaped = false;
    while (i < text.length) {
      const char = text[i++]!;
      if (char === '"' && !escaped) {
        const value: unknown = JSON.parse(text.slice(start, i));
        if (typeof value !== 'string') return invalid();
        return value;
      }
      if (char === '\\' && !escaped) escaped = true;
      else escaped = false;
    }
    return invalid();
  };
  const value = (depth: number): unknown => {
    if (depth > 64) return invalid();
    whitespace();
    const char = text[i];
    if (char === '"') return string();
    if (char === '{') {
      i++; whitespace();
      const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      const keys = new Set<string>();
      if (text[i] === '}') { i++; return result; }
      while (i < text.length) {
        const key = string();
        if (keys.has(key)) return invalid();
        keys.add(key); whitespace();
        if (text[i++] !== ':') return invalid();
        result[key] = value(depth + 1); whitespace();
        if (text[i] === '}') { i++; return result; }
        if (text[i++] !== ',') return invalid();
        whitespace();
      }
      return invalid();
    }
    if (char === '[') {
      i++; whitespace();
      const result: unknown[] = [];
      if (text[i] === ']') { i++; return result; }
      while (i < text.length) {
        result.push(value(depth + 1)); whitespace();
        if (text[i] === ']') { i++; return result; }
        if (text[i++] !== ',') return invalid();
        whitespace();
      }
      return invalid();
    }
    for (const [literal, decoded] of [['true', true], ['false', false], ['null', null]] as const) {
      if (text.startsWith(literal, i)) { i += literal.length; return decoded; }
    }
    const number = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(text.slice(i));
    if (!number) return invalid();
    i += number[0].length;
    const decoded = Number(number[0]);
    if (!Number.isFinite(decoded)) return invalid();
    return decoded;
  };
  const result = value(0);
  whitespace();
  if (i !== text.length || !result || typeof result !== 'object' || Array.isArray(result)) return invalid();
  return result;
}

class SnapshotInvalid extends Error {}

export interface CapacityEvidenceDeps {
  lookupSource: LookupSource;
  bindings: CapacityEvidenceBinding[];
  now?: () => number;
  io?: PrivateFileIo;
}

function withheld(base: Omit<CapacityEvidenceResponse, 'state' | 'reason' | 'evidence' | 'readAt'>, reason: CapacityEvidenceResponse['reason'], readAt: number): CapacityEvidenceResponse {
  return capacityEvidenceResponseSchema.parse({ ...base, state: 'withheld', reason, evidence: null, readAt });
}

export function capacityEvidenceService(deps: CapacityEvidenceDeps): CapacityEvidenceService {
  const now = deps.now ?? Date.now;
  const io: PrivateFileIo = deps.io ?? { read: readPrivateFile };
  return {
    async read(companyId, sourceId) {
      // Exact enrolled company/source/current epoch proof BEFORE any file IO.
      const proof = await deps.lookupSource(companyId, sourceId);
      if (!proof) throw notFound('External source not found');
      const base = { origin: 'local_capacity_evidence' as const, companyId: proof.companyId, sourceId: proof.id, collectorEpoch: proof.collectorEpoch };
      const readAt = now();
      const binding = deps.bindings.find(b => b.companyId === proof.companyId && b.sourceId === proof.id);
      if (!binding) return withheld(base, 'snapshot_disabled', readAt);
      // A source/epoch mismatch never rebinds or replays.
      if (binding.collectorEpoch !== proof.collectorEpoch) return withheld(base, 'binding_mismatch', readAt);
      let raw: Buffer;
      try {
        raw = io.read(binding.snapshotPath, SNAPSHOT_MAX_BYTES);
      } catch (error) {
        if ((error as PrivateFileRefusal)?.kind === 'private_file_refusal') return withheld(base, 'snapshot_missing', readAt);
        throw error;
      }
      let parsed: unknown;
      try {
        parsed = parseJsonStrict(raw);
      } catch {
        return withheld(base, 'snapshot_invalid', readAt);
      }
      const checked = agentCapacityEvidenceSchema.safeParse(parsed);
      if (!checked.success) return withheld(base, 'snapshot_invalid', readAt);
      const evidence = checked.data;
      if (evidence.companyId !== proof.companyId || evidence.sourceId !== proof.id || evidence.collectorEpoch !== proof.collectorEpoch) {
        return withheld(base, 'binding_mismatch', readAt);
      }
      if (evidence.sampledAt > readAt) return withheld(base, 'snapshot_invalid', readAt);
      // Read never renews sampledAt/expiresAt: expired evidence is typed unknown.
      if (readAt > evidence.expiresAt) return withheld(base, 'snapshot_stale', readAt);
      let projected: AgentCapacityEvidence = evidence;
      if (evidence.nativeOccupied && readAt > evidence.nativeOccupied.expiresAt) {
        // Expired native witness is projected to unknown; the stored file is never mutated.
        projected = agentCapacityEvidenceSchema.parse({ ...evidence, nativeOccupied: null, nativeReason: 'stale_native_witness' as const });
      }
      return capacityEvidenceResponseSchema.parse({ ...base, state: 'available', reason: null, evidence: projected, readAt });
    },
  };
}

export function capacityEvidenceServiceFromDb(db: Db, options: { bindings?: CapacityEvidenceBinding[]; now?: () => number } = {}): CapacityEvidenceService {
  return capacityEvidenceService({ lookupSource: lookupSourceFromDb(db), bindings: options.bindings ?? readCapacityEvidenceBindings(), now: options.now });
}
