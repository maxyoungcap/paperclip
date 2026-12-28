import { z } from 'zod';

const timestamp = z.number().int().min(0).max(8_640_000_000_000_000);
const uuid = z.uuid();
/** Mirrors tools/agent-capacity/proposals/ulc2-consumer-v1/CONTRACT.md exactly. */
export const agentCapacityEvidenceSchema = z.object({
  schemaVersion: z.literal(1),
  companyId: uuid, sourceId: uuid, collectorEpoch: uuid,
  sampledAt: timestamp, expiresAt: timestamp,
  scope: z.literal('partial_manager_capture'),
  coverage: z.object({
    complete: z.literal(false), managerReceipts: z.literal(4),
    managersMatched: z.number().int().min(0).max(4), managersUnverified: z.number().int().min(0).max(4),
    workersSampled: z.literal(0), workerTotal: z.null(),
  }).strict(),
  counts: z.object({ managerLowerBound: z.number().int().min(0).max(4) }).strict(),
  verifiedSourceActivity: z.null(),
  verifiedSourceActivityReason: z.literal('task_evidence_not_captured'),
  availableCapacity: z.null(),
  availableCapacityReason: z.literal('incomplete_census'),
  allowance: z.object({ state: z.literal('unknown'), reason: z.literal('no_authorized_passive_observation') }).strict(),
  nativeOccupied: z.object({ occupied: z.number().int().min(0).max(4), expiresAt: timestamp }).strict().nullable(),
  nativeReason: z.enum(['no_native_witness', 'qualified_root_tool_witness', 'stale_native_witness',
    'invalid_native_witness', 'unsafe_native_witness']),
  provenance: z.object({
    captureSchemaVersion: z.literal(1), sourceVersion: z.literal('capacity-evidence/1'),
    coverageReason: z.literal('PARTIAL_MANAGER_CENSUS_NO_ARGV_OR_TASK_ACTIVITY_ATTESTATION'),
  }).strict(),
  holds: z.object({
    pausedTaskIds: z.array(z.string().regex(/^[1-9][0-9]{0,19}$/)).max(64),
    closedScope: z.literal(false),
  }).strict(),
}).strict().superRefine((value, ctx) => {
  const invalid = (message: string) => ctx.addIssue({ code: 'custom', message });
  // Original capture window only: never re-dated, never widened past 45s.
  if (!(value.expiresAt > value.sampledAt && value.expiresAt <= value.sampledAt + 45_000)) invalid('Invalid capture window');
  if (value.coverage.managersMatched + value.coverage.managersUnverified !== 4) invalid('Manager coverage must total the four receipts');
  if (value.counts.managerLowerBound !== value.coverage.managersMatched) invalid('Lower bound must equal matched managers');
  if (new Set(value.holds.pausedTaskIds).size !== value.holds.pausedTaskIds.length) invalid('Hold ids must be unique');
  const native = value.nativeOccupied;
  if (native === null ? value.nativeReason === 'qualified_root_tool_witness' : value.nativeReason !== 'qualified_root_tool_witness') {
    invalid('Native occupancy and its reason must agree');
  }
  if (native && !(native.expiresAt > value.sampledAt && native.expiresAt <= value.sampledAt + 45_000)) invalid('Native witness outside the 45s window');
});

/** Read API response. Withheld NEVER carries counts; readAt never renews sampledAt. */
export const capacityEvidenceResponseSchema = z.object({
  origin: z.literal('local_capacity_evidence'),
  companyId: uuid, sourceId: uuid, collectorEpoch: uuid,
  state: z.enum(['available', 'withheld']),
  reason: z.enum(['snapshot_disabled', 'snapshot_missing', 'snapshot_stale', 'snapshot_invalid', 'binding_mismatch']).nullable(),
  evidence: agentCapacityEvidenceSchema.nullable(),
  readAt: timestamp,
}).strict();
