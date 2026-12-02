import type { ExternalObservationBatch } from '@paperclipai/shared';
import { bigint, foreignKey, index, integer, jsonb, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import { externalObserverSources } from './external_observer_sources.js';
/** Accepted bounded public batches only; retention is separate from native business history. */
export const externalObserverObservations = pgTable('external_observer_observations', {
  id: uuid('id').primaryKey().defaultRandom(), companyId: uuid('company_id').notNull(), sourceId: uuid('source_id').notNull(),
  collectorEpoch: uuid('collector_epoch').notNull(), sequence: bigint('sequence', { mode: 'number' }).notNull(), digest: text('digest').notNull(),
  bytes: integer('bytes').notNull(), payload: jsonb('payload').$type<ExternalObservationBatch>().notNull(),
  collectedAt: timestamp('collected_at', { withTimezone: true }).notNull(), receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(), acceptedByUserId: text('accepted_by_user_id').notNull(),
}, t => ({ source: foreignKey({ columns: [t.companyId, t.sourceId], foreignColumns: [externalObserverSources.companyId, externalObserverSources.id] }).onDelete('cascade'),
  replay: unique('external_observer_observations_replay_uq').on(t.companyId, t.sourceId, t.collectorEpoch, t.sequence),
  retention: index('external_observer_observations_retention_idx').on(t.companyId, t.sourceId, t.expiresAt) }));
