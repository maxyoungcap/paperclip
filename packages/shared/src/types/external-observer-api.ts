/** Stage2 administrative APIs only. Stage1 observation/collector protocol is unchanged. */
import type { ExternalAssignment, ExternalObservation } from './external-observer.js';
export interface ExternalObserverEnrollmentInput {
  schemaVersion: 1; sourceKey: string; displayName: string;
  projects: { sourceKey: 'redmine'; projectKey: 'buildme' }[];
  agents: { agentKey: string; displayName: string; roleKind: ExternalObservation['roleKind']; providerKind: ExternalObservation['providerKind']; reportsToAgentKey: string | null }[];
}
export interface ExternalObserverSourceStatus {
  origin: 'external_observation'; sourceId: string; companyId: string; displayName: string; collectorEpoch: string;
  lastSequence: number | null; collectedAt: number | null; receivedAt: number | null; freshness: 'fresh' | 'stale' | 'unknown';
  coverage: { complete: boolean; enrolledCount: number; observedCount: number };
  retentionDays: 7;
  capacity: { state: 'available' | 'full'; batchLimit: number; byteLimit: number; acceptedBatches: number; acceptedBytes: number };
}
export interface ExternalObserverEnrollmentResponse {
  source: ExternalObserverSourceStatus;
  enrollment: { sourceKey: string; collectorEpoch: string; agents: { agentKey: string; externalAgentId: string }[] };
}
export type ExternalObserverObservationProjection = Omit<ExternalObservation, 'assignments'> & {
  reportedState: ExternalObservation['state']; freshness: 'fresh' | 'stale' | 'unknown'; collectedAt: number; receivedAt: number;
  assignments: (ExternalAssignment & { url: string })[];
};
export interface ExternalObserverAgentProjection {
  origin: 'external_observation'; externalAgentId: string; sourceId: string; displayName: string;
  roleKind: ExternalObservation['roleKind']; providerKind: ExternalObservation['providerKind']; reportsToExternalAgentId: string | null;
  observation: ExternalObserverObservationProjection | null;
  /** Present only for explicit retired-identity detail; omitted means included. */
  lifecycle?: 'retired';
}
export interface ExternalObserverSourceProjection { source: ExternalObserverSourceStatus; agents: ExternalObserverAgentProjection[] }
export interface ExternalObserverAgentDetail { source: ExternalObserverSourceStatus; agent: ExternalObserverAgentProjection }
export interface ExternalObserverBatchResponse { accepted: true; replayed: boolean; source: ExternalObserverSourceStatus }

export interface ExternalObserverRosterRequest {
  schemaVersion: 1; requestId: string; expectedRevision: number;
  agents: ExternalObserverEnrollmentInput['agents']; retireAgentKeys: string[];
}
export interface ExternalObserverRoster {
  sourceId: string; rosterRevision: number; rosterDigest: string; collectorEpoch: string;
  members: (ExternalObserverEnrollmentInput['agents'][number] & {
    externalAgentId: string; lifecycle: 'included' | 'retired'; retiredAt: number | null;
  })[];
}
export interface ExternalObserverRosterReconcileResponse {
  applied: boolean; replayed: boolean; roster: ExternalObserverRoster;
}
