import { z } from 'zod';

export const recordOrgReviewSchema = z.object({
  runId: z.uuid(),
  outcome: z.enum(['accepted', 'changes_requested']),
}).strict();
