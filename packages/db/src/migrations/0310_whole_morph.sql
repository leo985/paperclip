CREATE TABLE "delivery_extension_grants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"plugin_id" uuid NOT NULL,
	"contribution_key" text NOT NULL,
	"scope_key" text NOT NULL,
	"enabled" boolean NOT NULL,
	"artifact_digest" text NOT NULL,
	"revision" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "delivery_extension_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"workflow_id" uuid NOT NULL,
	"binding_id" text NOT NULL,
	"subject_key" text NOT NULL,
	"artifact" jsonb NOT NULL,
	"input_digest" text NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"request_id" uuid,
	"state" text DEFAULT 'queued' NOT NULL,
	"external_operation_id" text,
	"lease_token" uuid,
	"attempts" integer DEFAULT 0 NOT NULL,
	"result" jsonb,
	"message" text,
	"next_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deadline_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "plugins" ADD COLUMN "delivery_artifact_digest" text;--> statement-breakpoint
ALTER TABLE "delivery_extension_grants" ADD CONSTRAINT "delivery_extension_grants_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_extension_grants" ADD CONSTRAINT "delivery_extension_grants_plugin_id_plugins_id_fk" FOREIGN KEY ("plugin_id") REFERENCES "public"."plugins"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_extension_runs" ADD CONSTRAINT "delivery_extension_runs_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_extension_runs" ADD CONSTRAINT "delivery_extension_runs_workflow_id_delivery_workflows_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "public"."delivery_workflows"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "delivery_extension_grant_uq" ON "delivery_extension_grants" USING btree ("company_id","scope_key","plugin_id","contribution_key");--> statement-breakpoint
CREATE UNIQUE INDEX "delivery_extension_run_uq" ON "delivery_extension_runs" USING btree ("workflow_id","binding_id","subject_key","input_digest","generation");--> statement-breakpoint
CREATE UNIQUE INDEX "delivery_extension_retry_uq" ON "delivery_extension_runs" USING btree ("workflow_id","request_id");--> statement-breakpoint
CREATE INDEX "delivery_extension_queue_idx" ON "delivery_extension_runs" USING btree ("state","next_at");