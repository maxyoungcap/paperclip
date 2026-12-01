CREATE TABLE "task_review_decisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"issue_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"submitter_agent_id" uuid NOT NULL,
	"reviewer_type" text NOT NULL,
	"reviewer_id" text NOT NULL,
	"outcome" text NOT NULL,
	"submitted_at" timestamp with time zone NOT NULL,
	"decided_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_review_decisions_attempt_uq" UNIQUE("company_id","issue_id","run_id"),
	CONSTRAINT "task_review_decisions_outcome_check" CHECK ("task_review_decisions"."outcome" in ('accepted', 'changes_requested')),
	CONSTRAINT "task_review_decisions_time_check" CHECK ("task_review_decisions"."decided_at" >= "task_review_decisions"."submitted_at")
);
--> statement-breakpoint
ALTER TABLE "task_review_decisions" ADD CONSTRAINT "task_review_decisions_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_review_decisions" ADD CONSTRAINT "task_review_decisions_run_id_heartbeat_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."heartbeat_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_review_decisions" ADD CONSTRAINT "task_review_decisions_company_id_issue_id_issues_company_id_id_fk" FOREIGN KEY ("company_id","issue_id") REFERENCES "public"."issues"("company_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_review_decisions" ADD CONSTRAINT "task_review_decisions_company_id_submitter_agent_id_agents_company_id_id_fk" FOREIGN KEY ("company_id","submitter_agent_id") REFERENCES "public"."agents"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "task_review_decisions_company_time_idx" ON "task_review_decisions" USING btree ("company_id","decided_at");