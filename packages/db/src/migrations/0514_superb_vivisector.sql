CREATE TABLE "external_observer_agents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"source_id" uuid NOT NULL,
	"agent_key" text NOT NULL,
	"display_name" text NOT NULL,
	"role_kind" text NOT NULL,
	"provider_kind" text NOT NULL,
	"reports_to_external_agent_id" uuid,
	"latest_observation" jsonb,
	"collected_at" timestamp with time zone,
	"received_at" timestamp with time zone,
	CONSTRAINT "external_observer_agents_source_key_uq" UNIQUE("company_id","source_id","agent_key"),
	CONSTRAINT "external_observer_agents_source_id_uq" UNIQUE("company_id","source_id","id")
);
--> statement-breakpoint
CREATE TABLE "external_observer_observations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"source_id" uuid NOT NULL,
	"collector_epoch" uuid NOT NULL,
	"sequence" bigint NOT NULL,
	"digest" text NOT NULL,
	"bytes" integer NOT NULL,
	"payload" jsonb NOT NULL,
	"collected_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"accepted_by_user_id" text NOT NULL,
	CONSTRAINT "external_observer_observations_replay_uq" UNIQUE("company_id","source_id","collector_epoch","sequence")
);
--> statement-breakpoint
CREATE TABLE "external_observer_sources" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"source_key" text NOT NULL,
	"display_name" text NOT NULL,
	"collector_epoch" uuid NOT NULL,
	"projects" jsonb NOT NULL,
	"enrolled_count" integer NOT NULL,
	"last_sequence" bigint DEFAULT -1 NOT NULL,
	"last_digest" text,
	"collected_at" timestamp with time zone,
	"received_at" timestamp with time zone,
	"coverage" jsonb NOT NULL,
	"accepted_batches" integer DEFAULT 0 NOT NULL,
	"accepted_bytes" bigint DEFAULT 0 NOT NULL,
	"created_by_user_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "external_observer_sources_company_id_uq" UNIQUE("company_id","id"),
	CONSTRAINT "external_observer_sources_company_key_uq" UNIQUE("company_id","source_key"),
	CONSTRAINT "external_observer_sources_counts_check" CHECK ("external_observer_sources"."enrolled_count" between 1 and 100 and "external_observer_sources"."accepted_batches" >= 0 and "external_observer_sources"."accepted_bytes" >= 0 and "external_observer_sources"."last_sequence" >= -1)
);
--> statement-breakpoint
ALTER TABLE "external_observer_agents" ADD CONSTRAINT "external_observer_agents_company_id_source_id_external_observer_sources_company_id_id_fk" FOREIGN KEY ("company_id","source_id") REFERENCES "public"."external_observer_sources"("company_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_observer_observations" ADD CONSTRAINT "external_observer_observations_company_id_source_id_external_observer_sources_company_id_id_fk" FOREIGN KEY ("company_id","source_id") REFERENCES "public"."external_observer_sources"("company_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_observer_sources" ADD CONSTRAINT "external_observer_sources_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "external_observer_agents_source_idx" ON "external_observer_agents" USING btree ("company_id","source_id");--> statement-breakpoint
CREATE INDEX "external_observer_observations_retention_idx" ON "external_observer_observations" USING btree ("company_id","source_id","expires_at");