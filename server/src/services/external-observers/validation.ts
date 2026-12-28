import { z } from 'zod';
import { externalObservationBatchSchema, externalObserverRosterReconcileSchema } from '@paperclipai/shared';
import { badRequest, payloadTooLarge } from '../../errors.js';
const key = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const alias = z.string().regex(/^[\p{L}\p{N}][\p{L}\p{N} .,'()_-]{0,79}$/u);
export const externalObserverEnrollmentSchema = z.object({
  schemaVersion: z.literal(1), sourceKey: key, displayName: alias,
  projects: z.array(z.object({ sourceKey: z.literal('redmine'), projectKey: z.literal('buildme') }).strict()).min(1).max(1),
  agents: z.array(z.object({ agentKey: key, displayName: alias, roleKind: z.enum(['manager', 'worker', 'reviewer', 'coordinator']),
    providerKind: z.enum(['claude', 'codex', 'kimi', 'zai', 'synthetic', 'other']), reportsToAgentKey: key.nullable() }).strict()).min(1).max(100),
}).strict().superRefine((value, ctx) => {
  const parents = new Map(value.agents.map(a => [a.agentKey, a.reportsToAgentKey]));
  if (parents.size !== value.agents.length) ctx.addIssue({ code: 'custom', message: 'Duplicate enrolled logical identity' });
  for (const node of value.agents) {
    const visited = new Set<string>(); let current: string | null | undefined = node.agentKey;
    while (current) {
      if (!parents.has(current) || visited.has(current)) { ctx.addIssue({ code: 'custom', message: 'Hierarchy must be acyclic and use enrolled same-source agents' }); break; }
      visited.add(current); current = parents.get(current);
    }
  }
});
export const MAX_BATCH_BYTES = 256 * 1024;
export function parseBatch(body: unknown) {
  if (Buffer.byteLength(JSON.stringify(body) ?? '') > MAX_BATCH_BYTES) throw payloadTooLarge('Observation batch exceeds 256 KiB');
  const result = externalObservationBatchSchema.safeParse(body);
  if (!result.success) throw badRequest('Invalid external observation batch');
  return result.data;
}
export function parseEnrollment(body: unknown) {
  const parsed = externalObserverEnrollmentSchema.safeParse(body);
  if (!parsed.success) throw badRequest('Invalid external source enrollment');
  return parsed.data;
}
export function canonicalJSON(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJSON).join(',')}]`;
  if (value !== null && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJSON((value as Record<string, unknown>)[key])}`).join(',')}}`;
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw badRequest('Canonical observations require JSON values');
  return encoded;
}

/** Preserve raw member identity before Express' JSON parser can collapse duplicates. */
export function parseRoster(body: unknown, raw: Buffer | undefined) {
  if (!raw || raw.length > MAX_BATCH_BYTES) throw badRequest('Invalid roster JSON');
  const text = raw.toString('utf8'); let at = 0;
  const whitespace = () => { while (/\s/.test(text[at] ?? '') && at < text.length) at++; };
  function string(): string {
    const start = at++; let escaped = false;
    while (at < text.length) {
      const char = text[at++]!;
      if (!escaped && char === '"') return JSON.parse(text.slice(start, at)) as string;
      if (!escaped && char === '\\') escaped = true; else escaped = false;
    }
    throw new Error('Unterminated JSON string');
  }
  function value(depth: number): void {
    if (depth > 64) throw new Error('JSON nesting limit');
    whitespace(); const char = text[at];
    if (char === '{') {
      at++; whitespace(); const keys = new Set<string>();
      if (text[at] === '}') { at++; return; }
      while (at < text.length) {
        whitespace(); if (text[at] !== '"') throw new Error('Invalid member');
        const key = string(); if (keys.has(key)) throw new Error('Duplicate JSON member'); keys.add(key);
        whitespace(); if (text[at++] !== ':') throw new Error('Invalid member'); value(depth + 1); whitespace();
        const end = text[at++]; if (end === '}') return; if (end !== ',') throw new Error('Invalid object');
      }
    } else if (char === '[') {
      at++; whitespace(); if (text[at] === ']') { at++; return; }
      while (at < text.length) { value(depth + 1); whitespace(); const end = text[at++]; if (end === ']') return; if (end !== ',') throw new Error('Invalid array'); }
    } else if (char === '"') { string(); return; }
    else {
      const token = /^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/.exec(text.slice(at));
      if (!token) throw new Error('Invalid JSON value'); at += token[0].length; return;
    }
    throw new Error('Incomplete JSON');
  }
  try { value(0); whitespace(); if (at !== text.length) throw new Error('Trailing JSON'); }
  catch { throw badRequest('Invalid or duplicate roster JSON'); }
  const parsed = externalObserverRosterReconcileSchema.safeParse(body);
  if (!parsed.success) throw badRequest('Invalid roster reconciliation');
  return parsed.data;
}
