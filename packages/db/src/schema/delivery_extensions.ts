import { boolean, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import type { DeliveryExtensionInvocation, DeliveryExtensionResult } from "@paperclipai/shared";
import { companies } from "./companies.js";
import { deliveryWorkflows } from "./delivery_workflows.js";
import { plugins } from "./plugins.js";

export const deliveryExtensionGrants = pgTable("delivery_extension_grants", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  pluginId: uuid("plugin_id").notNull().references(() => plugins.id, { onDelete: "cascade" }),
  contributionKey: text("contribution_key").notNull(),
  scopeKey: text("scope_key").notNull(),
  enabled: boolean("enabled").notNull(),
  artifactDigest: text("artifact_digest").notNull(),
  revision: integer("revision").notNull(),
}, t => [uniqueIndex("delivery_extension_grant_uq").on(t.companyId, t.scopeKey, t.pluginId, t.contributionKey)]);

export const deliveryExtensionRuns = pgTable("delivery_extension_runs", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  workflowId: uuid("workflow_id").notNull().references(() => deliveryWorkflows.id, { onDelete: "cascade" }),
  bindingId: text("binding_id").notNull(),
  subjectKey: text("subject_key").notNull(),
  artifact: jsonb("artifact").$type<DeliveryExtensionInvocation["artifact"]>().notNull(),
  inputDigest: text("input_digest").notNull(),
  generation: integer("generation").notNull().default(1),
  requestId: uuid("request_id"),
  state: text("state").notNull().default("queued"),
  externalOperationId: text("external_operation_id"),
  leaseToken: uuid("lease_token"),
  attempts: integer("attempts").notNull().default(0),
  result: jsonb("result").$type<DeliveryExtensionResult>(),
  message: text("message"),
  nextAt: timestamp("next_at", { withTimezone: true }).notNull().defaultNow(),
  deadlineAt: timestamp("deadline_at", { withTimezone: true }).notNull(),
}, t => [
  uniqueIndex("delivery_extension_run_uq").on(t.workflowId, t.bindingId, t.subjectKey, t.inputDigest, t.generation),
  uniqueIndex("delivery_extension_retry_uq").on(t.workflowId, t.requestId),
  index("delivery_extension_queue_idx").on(t.state, t.nextAt),
]);
