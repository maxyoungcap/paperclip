import type { ExternalObservation } from '@paperclipai/shared';
import { foreignKey, index, jsonb, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import { externalObserverSources } from './external_observer_sources.js';
/** Server-owned metadata inside the existing private JSONB cell. Not part of
 * the public Stage1 protocol or projection; unknown observations cannot clear it. */
interface ObserverAttemptFence {
  attemptId: string; externalSessionId: string; attemptStartedAt: number;
  terminal: ExternalObservation['evidence']['terminal'];
}
export const externalObserverAgents = pgTable('external_observer_agents', {
  id: uuid('id').primaryKey().defaultRandom(), companyId: uuid('company_id').notNull(), sourceId: uuid('source_id').notNull(),
  agentKey: text('agent_key').notNull(), displayName: text('display_name').notNull(), roleKind: text('role_kind').$type<ExternalObservation['roleKind']>().notNull(),
  providerKind: text('provider_kind').$type<ExternalObservation['providerKind']>().notNull(), reportsToExternalAgentId: uuid('reports_to_external_agent_id'),
  retiredAt: timestamp('retired_at', { withTimezone: true }),
  latestObservation: jsonb('latest_observation').$type<ExternalObservation & { observerFence?: ObserverAttemptFence }>(), collectedAt: timestamp('collected_at', { withTimezone: true }), receivedAt: timestamp('received_at', { withTimezone: true }),
}, t => ({ source: foreignKey({ columns: [t.companyId, t.sourceId], foreignColumns: [externalObserverSources.companyId, externalObserverSources.id] }).onDelete('cascade'),
  key: unique('external_observer_agents_source_key_uq').on(t.companyId, t.sourceId, t.agentKey),
  identity: unique('external_observer_agents_source_id_uq').on(t.companyId, t.sourceId, t.id),
  sourceIndex: index('external_observer_agents_source_idx').on(t.companyId, t.sourceId) }));
