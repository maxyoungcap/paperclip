import { sql } from 'drizzle-orm';
import { check, foreignKey, index, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import { companies } from './companies.js';
import { issues } from './issues.js';
import { agents } from './agents.js';
import { heartbeatRuns } from './heartbeat_runs.js';

/** Explicit outcome evidence only. Writing this table never changes task execution. */
export const taskReviewDecisions = pgTable('task_review_decisions', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').notNull().references(() => companies.id),
  issueId: uuid('issue_id').notNull(),
  runId: uuid('run_id').notNull().references(() => heartbeatRuns.id, { onDelete: 'cascade' }),
  submitterAgentId: uuid('submitter_agent_id').notNull(),
  reviewerType: text('reviewer_type').notNull(),
  reviewerId: text('reviewer_id').notNull(),
  outcome: text('outcome').$type<'accepted' | 'changes_requested'>().notNull(),
  submittedAt: timestamp('submitted_at', { withTimezone: true }).notNull(),
  decidedAt: timestamp('decided_at', { withTimezone: true }).notNull().defaultNow(),
}, table => ({
  attemptUq: unique('task_review_decisions_attempt_uq').on(table.companyId, table.issueId, table.runId),
  issueFk: foreignKey({ columns: [table.companyId, table.issueId], foreignColumns: [issues.companyId, issues.id] }).onDelete('cascade'),
  submitterFk: foreignKey({ columns: [table.companyId, table.submitterAgentId], foreignColumns: [agents.companyId, agents.id] }),
  companyTimeIdx: index('task_review_decisions_company_time_idx').on(table.companyId, table.decidedAt),
  outcomeCheck: check('task_review_decisions_outcome_check', sql`${table.outcome} in ('accepted', 'changes_requested')`),
  timeCheck: check('task_review_decisions_time_check', sql`${table.decidedAt} >= ${table.submittedAt}`),
}));
