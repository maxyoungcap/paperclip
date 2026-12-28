import type { z } from 'zod';
import type { externalAssignmentSchema, externalObservationSchema, externalObservationBatchSchema } from '../validators/external-observer.js';

export type ExternalAssignment = z.infer<typeof externalAssignmentSchema>;
export type ExternalObservation = z.infer<typeof externalObservationSchema>;
export type ExternalObservationBatch = z.infer<typeof externalObservationBatchSchema>;
