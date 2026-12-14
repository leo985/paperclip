import { and, eq, getTableName, isNull, or, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { activityLog, agents, heartbeatRuns, seatExecutionPermits, type Db } from "@paperclipai/db";
import { seatConcurrencyLimit } from "@paperclipai/shared";

type Seat = typeof agents.$inferSelect;

export const DELIVERY_MANUAL_STOP_ACTION = "delivery.stage.stop_confirmed";

export function deliveryManualStopConfirmed(companyId: PgColumn, agentId: PgColumn, runId: PgColumn) {
  // The audit and outer tables share column names, including in single-table SELECTs.
  const qualified = (column: PgColumn) => sql`${sql.identifier(getTableName(column.table))}.${sql.identifier(column.name)}`;
  return sql<boolean>`exists (
    select 1 from ${activityLog}
    where ${activityLog.companyId} = ${qualified(companyId)}
      and ${activityLog.agentId} = ${qualified(agentId)}
      and ${activityLog.runId} = ${qualified(runId)}
      and ${activityLog.entityType} = 'heartbeat_run'
      and ${activityLog.actorType} = 'user'
      and ${activityLog.action} = ${DELIVERY_MANUAL_STOP_ACTION}
  )`;
}

export function unresolvedSeatPermit() {
  return and(
    or(
      and(eq(seatExecutionPermits.treeProofRequired, true), isNull(seatExecutionPermits.treeStopVerifiedAt)),
      and(eq(seatExecutionPermits.treeProofRequired, false), isNull(seatExecutionPermits.processExitObservedAt)),
    ),
    sql`not ${deliveryManualStopConfirmed(seatExecutionPermits.companyId, seatExecutionPermits.agentId, seatExecutionPermits.runId)}`,
  );
}

/** Count distinct tasks, including terminal runs whose process exit is unproven.
 * Callers admitting work hold the seat-commands advisory lock. Queued runs do
 * not consume execution capacity; accepted terminal commands reserve a slot.
 */
export async function seatOccupancy(db: Db, seat: Seat, commands: Array<{ kind: string; status: string; taskId: string | null }> = [], excludeTaskId?: string) {
  const runs = await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, seat.companyId), eq(heartbeatRuns.agentId, seat.id), eq(heartbeatRuns.status, "running")));
  const permits = await db.select().from(seatExecutionPermits).where(and(eq(seatExecutionPermits.companyId, seat.companyId), eq(seatExecutionPermits.agentId, seat.id), unresolvedSeatPermit()));
  const taskIds = new Set<string>();
  for (const run of runs) taskIds.add(String(run.nativeIssueId ?? run.contextSnapshot?.issueId ?? run.contextSnapshot?.taskId ?? run.id));
  for (const permit of permits) taskIds.add(permit.taskId);
  for (const command of commands) if (command.kind === "start" && ["awaiting_local", "accepted"].includes(command.status) && command.taskId) taskIds.add(command.taskId);
  // Local presence also covers legacy sessions not owned by this controller.
  const presence = seat.adapterConfig.dsp7SeatPresence as { activeTaskId?: string; activeRuns?: Array<{ taskId: string }> } | undefined;
  for (const run of presence?.activeRuns ?? []) taskIds.add(run.taskId);
  if (!presence?.activeRuns && presence?.activeTaskId) taskIds.add(presence.activeTaskId);
  if (excludeTaskId) taskIds.delete(excludeTaskId);
  return { occupied: taskIds.size, limit: seatConcurrencyLimit(seat), taskIds };
}
