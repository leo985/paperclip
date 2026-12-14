import type { SeatRunDiagnosis } from "@paperclipai/shared";
import { index, jsonb, pgTable, timestamp, uuid } from "drizzle-orm/pg-core";
import { agents } from "./agents.js";
import { companies } from "./companies.js";
import { heartbeatRuns } from "./heartbeat_runs.js";

export const seatRunDiagnoses = pgTable("seat_run_diagnoses", {
  id: uuid("id").primaryKey(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  agentId: uuid("agent_id").notNull().references(() => agents.id, { onDelete: "cascade" }),
  runId: uuid("run_id").notNull().references(() => heartbeatRuns.id, { onDelete: "cascade" }),
  details: jsonb("details").$type<SeatRunDiagnosis & { machineId: string | null; expiresAt: number }>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, t => [
  index("seat_run_diag_run_idx").on(t.companyId, t.runId, t.createdAt),
  index("seat_run_diag_seat_idx").on(t.companyId, t.agentId, t.createdAt),
]);
