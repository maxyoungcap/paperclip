import { describe, expect, it } from 'vitest';
import { externalObservationBatchSchema } from './validators/external-observer.js';

const id = '11111111-1111-4111-8111-111111111111';
const now = 1_800_000_000_000;
export function batch() {
  return {
    schemaVersion: 1, companyId: id, sourceId: id, collectorEpoch: id, sequence: 1,
    collectedAt: now, coverage: { complete: true, enrolledCount: 1, observedCount: 1 },
    observations: [{
      externalAgentId: id, attemptId: id, externalSessionId: id, reportsToExternalAgentId: null,
      roleKind: 'worker', providerKind: 'kimi', configuredModel: 'kimi-k3', reportedModel: 'kimi-k3',
      state: 'unknown', reasonCode: 'no_task_evidence',
      configuredBillingRoute: { kind: 'subscription_lane', basis: 'configured_route' },
      recordedBilling: { kind: 'unknown', basis: 'unavailable' },
      allowance: { state: 'unknown', remainingLabel: null, remainingPercent: null, resetsAt: null,
        observedAt: null, shared: null, reason: 'no_authorized_passive_observation' },
      assignments: [{ sourceKey: 'redmine', projectKey: 'buildme', ticketId: '9192', state: 'assigned' }],
      evidence: { receiptRef: id, parserVersion: 1, processIdentityMatched: false,
        attemptStartedAt: now - 10000, sessionBound: true,
        lastSuccessfulTaskToolAt: null, lastSuccessfulTaskToolKind: null, terminal: null,
        sourceObservedAt: now, freshness: 'fresh', coverage: 'complete' },
    }],
  };
}

describe('external observer transport contract', () => {
  it('accepts the bounded unknown-allowance projection without native execution records', () => {
    expect(externalObservationBatchSchema.safeParse(batch()).success).toBe(true);
  });
  it('rejects raw/private fields at every nested boundary rather than stripping them', () => {
    for (const inject of [
      (b: any) => { b.apiKey = 'DO_NOT_EXPORT'; },
      (b: any) => { b.observations[0].command = 'DO_NOT_EXPORT'; },
      (b: any) => { b.observations[0].evidence.path = '/private/secret'; },
      (b: any) => { b.observations[0].assignments[0].url = 'javascript:bad'; },
    ]) { const b = batch(); inject(b); expect(externalObservationBatchSchema.safeParse(b).success).toBe(false); }
  });
  it('refuses invented allowance, native billing, unversioned and oversized envelopes', () => {
    const invalid: any[] = [];
    let b: any = batch(); b.schemaVersion = 2; invalid.push(b);
    b = batch(); b.observations[0].allowance.remainingPercent = 0; invalid.push(b);
    b = batch(); b.observations[0].recordedBilling.kind = 'metered_api'; invalid.push(b);
    b = batch(); b.observations = Array(101).fill(b.observations[0]); invalid.push(b);
    b = batch(); b.observations[0].reportedModel = '/private/model\nsecret'; invalid.push(b);
    b = batch(); b.observations[0].assignments[0].ticketId = '../9192'; invalid.push(b);
    for (const item of invalid) expect(externalObservationBatchSchema.safeParse(item).success).toBe(false);
  });
  it('rejects duplicate identities, self parents, mismatched counts and impossible working evidence', () => {
    const cases: any[] = [];
    let b: any = batch(); b.observations.push(b.observations[0]); cases.push(b);
    b = batch(); b.observations[0].reportsToExternalAgentId = id; cases.push(b);
    b = batch(); b.coverage.observedCount = 0; cases.push(b);
    b = batch(); b.observations[0].state = 'working'; cases.push(b);
    b = batch(); b.observations[0].evidence.lastSuccessfulTaskToolAt = now + 1; cases.push(b);
    for (const item of cases) expect(externalObservationBatchSchema.safeParse(item).success).toBe(false);
  });
  it('rejects completion without current-attempt session/time attribution', () => {
    for (const change of [
      (b: any) => { b.observations[0].evidence.terminal.at = now - 11000; },
      (b: any) => { b.observations[0].evidence.terminal.at = null; },
      (b: any) => { b.observations[0].evidence.sessionBound = false; },
      (b: any) => { b.observations[0].evidence.attemptStartedAt = null; },
    ]) {
      const b: any = batch(); b.observations[0].state = 'returned';
      b.observations[0].evidence.terminal = { kind: 'success', at: now - 1000 };
      change(b); expect(externalObservationBatchSchema.safeParse(b).success).toBe(false);
    }
  });
});
