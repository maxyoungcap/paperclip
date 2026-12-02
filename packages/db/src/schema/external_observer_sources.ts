import type { ExternalObserverRosterReconcileResponse } from '@paperclipai/shared';
import { sql } from 'drizzle-orm';
import { bigint, check, integer, jsonb, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import { companies } from './companies.js';
/** Private administrative enrollment and batch serialization anchor; never native agents. */
export const externalObserverSources = pgTable('external_observer_sources', {
  id: uuid('id').primaryKey().defaultRandom(), companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'cascade' }),
  sourceKey: text('source_key').notNull(), displayName: text('display_name').notNull(), collectorEpoch: uuid('collector_epoch').notNull(),
  projects: jsonb('projects').$type<{ sourceKey: string; projectKey: string }[]>().notNull(), enrolledCount: integer('enrolled_count').notNull(),
  rosterRevision: integer('roster_revision').notNull().default(0),
  rosterReceipt: jsonb('roster_receipt').$type<{ requestId: string; digest: string; response: ExternalObserverRosterReconcileResponse; appliedByUserId: string; at: number }>(),
  lastSequence: bigint('last_sequence', { mode: 'number' }).notNull().default(-1), lastDigest: text('last_digest'),
  collectedAt: timestamp('collected_at', { withTimezone: true }), receivedAt: timestamp('received_at', { withTimezone: true }),
  coverage: jsonb('coverage').$type<{ complete: boolean; enrolledCount: number; observedCount: number }>().notNull(),
  acceptedBatches: integer('accepted_batches').notNull().default(0), acceptedBytes: bigint('accepted_bytes', { mode: 'number' }).notNull().default(0),
  createdByUserId: text('created_by_user_id').notNull(), createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, t => ({ identity: unique('external_observer_sources_company_id_uq').on(t.companyId, t.id),
  key: unique('external_observer_sources_company_key_uq').on(t.companyId, t.sourceKey),
  counts: check('external_observer_sources_counts_check', sql`${t.enrolledCount} between 0 and 100 and ${t.acceptedBatches} >= 0 and ${t.acceptedBytes} >= 0 and ${t.lastSequence} >= -1`) }));
