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

function parseJsonStrict(raw: Buffer): unknown {
  const text = raw.toString('utf8');
  // Exact-key duplicate detection: JSON.parse silently accepts duplicates.
  detectDuplicateKeys(text);
  return JSON.parse(text);
}

function detectDuplicateKeys(text: string): void {
  const keys: Array<Set<string>> = [];
  let i = 0;
  const error = () => { throw new SnapshotInvalid(); };
  const readString = (): string => {
    let out = '';
    i++; // opening quote
    while (i < text.length) {
      const c = text[i]!;
      if (c === '"') { i++; return out; }
      if (c === '\\') { out += text[i]! + text[i + 1]; i += 2; continue; }
      out += c; i++;
    }
    throw error();
  };
  const skipValue = (): void => {
    while (i < text.length && /[\s]/.test(text[i]!)) i++;
    const c = text[i];
    if (c === '"') { readString(); return; }
    if (c === '{' || c === '[') { readComposite(c === '{' ? '{}' : '[]'); return; }
    while (i < text.length && !/[\s,\}\]]/.test(text[i]!)) i++;
  };
  const readComposite = (kind: '{}' | '[]'): void => {
    i++; // opener
    const set = new Set<string>();
    if (kind === '{}') keys.push(set);
    try {
      let expectValue = kind === '[]';
      while (i < text.length) {
        while (i < text.length && /[\s]/.test(text[i]!)) i++;
        const c = text[i];
        if (kind === '{}' && c === '}') { i++; return; }
        if (kind === '[]' && c === ']') { i++; return; }
        if (c === ',') { i++; expectValue = kind === '[]'; continue; }
        if (kind === '{}' && c === '"') {
          const key = readString();
          while (i < text.length && /[\s]/.test(text[i]!)) i++;
          if (text[i] === ':') {
            i++;
            if (set.has(key)) throw new SnapshotInvalid();
            set.add(key);
            skipValue();
            expectValue = true;
            continue;
          }
        }
        if (kind === '[]') { skipValue(); expectValue = true; continue; }
        throw error();
      }
      throw error();
    } finally {
      if (kind === '{}') keys.pop();
    }
  };
  while (i < text.length && /\s/.test(text[i]!)) i++;
  if (text[i] !== '{') throw new SnapshotInvalid();
  readComposite('{}');
  while (i < text.length && /\s/.test(text[i]!)) i++;
  if (i !== text.length) throw new SnapshotInvalid();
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
