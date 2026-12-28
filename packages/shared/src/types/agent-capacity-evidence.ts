import type { z } from 'zod';
import type { agentCapacityEvidenceSchema, capacityEvidenceResponseSchema } from '../validators/agent-capacity-evidence.js';

export type AgentCapacityEvidence = z.infer<typeof agentCapacityEvidenceSchema>;
export type CapacityEvidenceResponse = z.infer<typeof capacityEvidenceResponseSchema>;
