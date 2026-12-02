export interface OrgAvailability {
  kind: 'now' | 'range' | 'unknown' | 'blocked' | 'paused';
  reason: string | null;
  evaluatedAt: number;
  earliestAt: number | null;
  latestAt: number | null;
  sampleCount: number;
  basis: string;
}

export interface OrgWorkMetrics {
  observedActiveMs: number;
  eligibleMs: number | null;
  utilization: number | null;
  firstPass: { accepted: number; reviewed: number; rate: number } | null;
  reworkCount: number | null;
  reworkMs: number | null;
  reworkCoverage: 'recorded' | 'incomplete' | 'unknown';
  technicalRetries: number;
  tasks: Array<{ taskId: string; activeMs: number; reworkMs: number; runIds: string[]; reviewIds: string[] }>;
}

export interface OrgAssignment {
  runId: string | null;
  taskId: string | null;
  identifier: string | null;
  title: string;
  taskType: string | null;
  status: string;
  startedAt: number | null;
  finishedAt: number | null;
  blocker: string | null;
  canReview: boolean;
}

/** Recorded card facts only; no provider refresh is performed by org reads. */
export interface OrgAgentOperations {
  billing: {
    kind: 'metered_api' | 'subscription_included' | 'subscription_overage' | 'credits' | 'fixed' | 'mixed' | 'unknown';
    basis: 'recorded_run' | 'unavailable';
    observedAt: number | null;
  };
  allowance: {
    state: 'reported' | 'stale' | 'unknown' | 'unsupported';
    remainingLabel: string | null;
    remainingPercent: number | null;
    /** UTC epoch milliseconds, independent of availability ETA. */
    resetsAt: number | null;
    observedAt: number | null;
    reason: string | null;
    shared: boolean | null;
  };
  idleReason: string | null;
  currentTasks: OrgAssignment[];
}

export interface OrgLiveAgent {
  agentId: string;
  status: 'available' | 'working' | 'blocked' | 'paused' | 'error' | 'unknown';
  capacity: number | null;
  activeCount: number;
  queuedCount: number;
  activeTasks: OrgAssignment[];
  availability: OrgAvailability;
  quality?: Pick<OrgWorkMetrics, 'firstPass' | 'reworkCount'>;
  operations?: OrgAgentOperations;
}

export interface OrgReview {
  id: string;
  taskId: string;
  runId: string;
  submitterAgentId: string;
  reviewerId: string;
  outcome: 'accepted' | 'changes_requested';
  submittedAt: number;
  decidedAt: number;
  source: 'recorded' | 'native';
  submitterName?: string;
  reviewerName?: string;
}

export interface OrgLiveChart {
  evaluatedAt: number;
  agents: OrgLiveAgent[];
  coverage: string[];
}

export interface OrgAgentDetail {
  agent: OrgLiveAgent;
  period: { start: number; end: number };
  metrics: OrgWorkMetrics;
  assignments: OrgAssignment[];
  reviews: OrgReview[];
  timeline: Array<{ id: string; at: number; label: string; taskId: string | null; runId: string | null; runAgentId: string | null }>;
  taskTypes: string[];
  coverage: string[];
}
