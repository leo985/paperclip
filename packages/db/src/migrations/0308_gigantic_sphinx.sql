CREATE TABLE "seat_run_diagnoses" (
	"id" uuid PRIMARY KEY NOT NULL,
	"company_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"details" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "seat_run_diagnoses" ADD CONSTRAINT "seat_run_diagnoses_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seat_run_diagnoses" ADD CONSTRAINT "seat_run_diagnoses_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seat_run_diagnoses" ADD CONSTRAINT "seat_run_diagnoses_run_id_heartbeat_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."heartbeat_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "seat_run_diag_run_idx" ON "seat_run_diagnoses" USING btree ("company_id","run_id","created_at");--> statement-breakpoint
CREATE INDEX "seat_run_diag_seat_idx" ON "seat_run_diagnoses" USING btree ("company_id","agent_id","created_at");