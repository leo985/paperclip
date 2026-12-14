import { seatConcurrencyLimit } from "@paperclipai/shared";
import { assertDeliveryRun, stageKind } from "./delivery-workflows.js";
import { assertAnalysisRun } from "./analysis-executions.js";
import { createHash } from "node:crypto";
import { and, eq, ne, sql } from "drizzle-orm";
import { activityLog, agents, heartbeatRuns, issues, seatExecutionPermits, type Db } from "@paperclipai/db";
import { resolveHarnessRoute, sameHarnessRoute, assertNewDomainMetering } from "./harness-execution-routing.js";
import type { SeatExecutionPermit } from "@paperclipai/shared";
import { issueTreeControlService } from "./issue-tree-control.js";
import { budgetService } from "./budgets.js";
import { hasSeatStopIntent } from "./seat-execution-stop.js";
import { unresolvedSeatPermit } from "./seat-concurrency.js";
import { conflict, HttpError } from "../errors.js";

export type TreeStopProof = { protocolVersion: 1; runId: string; isolation: "posix-sessions" | "windows-job" | "not-started"; firstObservedAt: string; observedAt: string; observations: number; remaining: 0 };
export type WindowsRestartStopProof = { protocolVersion: 1; runId: string; isolation: "windows-restart"; bootedAt: string; observedAt: string };
export type WindowsSupervisorStopProof = { protocolVersion: 1; runId: string; isolation: "windows-job-supervisor-exit"; supervisorPid: number; wrapperPid: number; claudePid: number; supervisorStartedAt: string; firstObservedAt: string; observedAt: string };
const VALIDITY_MS = 60_000;
export type PermitIdentity = { companyId: string; agentId: string; runId: string; machineId: string; lease: string };
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

export function seatPermitService(db: Db, now: () => number = Date.now) {
  async function transaction<T>(identity: PermitIdentity, fn: (tx: Db) => Promise<T>) {
    return db.transaction(async tx => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${identity.agentId + ":seat-commands"}, 0))`);
      return fn(tx as unknown as Db);
    });
  }
  async function eligible(tx: Db, identity: PermitIdentity, starting = false, kind: "development" | "analysis" | "qa" = "development", routeRequired = true) {
    const [agent] = await tx.select().from(agents).where(and(eq(agents.id, identity.agentId), eq(agents.companyId, identity.companyId)));
    const [run] = await tx.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.id, identity.runId), eq(heartbeatRuns.agentId, identity.agentId), eq(heartbeatRuns.companyId, identity.companyId)));
    const seat = agent?.adapterConfig.dsp7Seat as { machineId?: string } | undefined;
    if (!agent || !seat || seat.machineId !== identity.machineId || agent.adapterConfig.dsp7Transport !== "outbound" || !run || run.status !== "running") return { reason: "run_unavailable" };
    const taskId = run.nativeIssueId ?? run.contextSnapshot?.issueId;
    if (typeof taskId !== "string") return { reason: "task_unavailable" };
    const [task] = await tx.select().from(issues).where(and(eq(issues.id, taskId), eq(issues.companyId, identity.companyId), eq(issues.assigneeAgentId, identity.agentId)));
    if (!task || task.status === "cancelled" || starting && task.status === "done") return { reason: "task_unavailable" };
    if (await issueTreeControlService(tx).getActivePauseHoldGate(identity.companyId, task.id)) return { reason: "task_paused" };
    if (["terminated", "pending_approval"].includes(agent.status)) return { reason: "agent_unavailable" };
    if (await hasSeatStopIntent(tx, identity.companyId, identity.agentId, identity.runId)) return { reason: "stop_requested" };
    const block = await budgetService(tx).getInvocationBlock(identity.companyId, identity.agentId, { issueId: task.id, projectId: task.projectId });
    if (block) return { reason: "scope_paused" };
    if(run.contextSnapshot?.deliveryWorkflowId){const scope=await assertDeliveryRun(tx,identity.companyId,identity.agentId,identity.runId,starting ? "initial" : "existing");if(kind!==stageKind(scope.stage.stage, scope.stage.requirementsReview))throw conflict("领域执行许可与阶段不匹配");}
    else if(kind==="analysis"){const scope=await assertAnalysisRun(tx,identity.companyId,identity.agentId,identity.runId);const route=resolveHarnessRoute(agent,{runId:run.id,taskId:task.id,kind,required:true});if(route?.capabilityId!==scope.task.capabilityId||route?.registryRevision!==scope.task.registryRevision)throw conflict("分析授权的 Harness 路由已变化");}
    if (kind !== "development") await assertNewDomainMetering(tx, identity.companyId, identity.agentId, task.projectId);
    const executionRoute = routeRequired ? resolveHarnessRoute(agent, { runId: run.id, taskId: task.id, kind, required: kind !== "development" }) : null;
    // New analysis/QA metering is checked above; legacy Jira development
    // intentionally retains its enrolled observation mode.
    return { executionRoute, taskId: task.id, ledgerScope: { issueId: task.id, projectId: task.projectId, billingCode: task.billingCode } };
  }
  function response(permit: typeof seatExecutionPermits.$inferSelect): SeatExecutionPermit {
    return { protocolVersion: 1, permitId: permit.id, validForMs: Math.max(0, Math.min(VALIDITY_MS, permit.expiresAt.getTime() - now())), expiresAt: permit.expiresAt.toISOString(), mode: "observed_cost" };
  }
  async function revoke(tx: Db, permit: typeof seatExecutionPermits.$inferSelect, reason: string, checkFailure?: string) {
    if (permit.revokedAt) return;
    await tx.update(seatExecutionPermits).set({ revokedAt: new Date(now()), stopReason: reason }).where(eq(seatExecutionPermits.id, permit.id));
    await tx.insert(activityLog).values({ companyId: permit.companyId, agentId: permit.agentId, actorType: "system", actorId: "seat_permit", action: "seat.permit.revoked", entityType: "heartbeat_run", entityId: permit.runId, details: { permitId: permit.id, reason, ...(checkFailure ? { checkFailure } : {}), processExitVerified: false } });
  }
  return {
    issue: (identity: PermitIdentity, options: { kind: "development" | "analysis" | "qa"; supervisionProtocol?: 1 | 2 } = { kind: "development", supervisionProtocol: 2 }) => transaction(identity, async tx => {
      const eligibility = await eligible(tx, identity, true, options.kind);
      if (!eligibility.taskId) throw conflict("执行许可未获准，请核对任务、暂停及预算状态");
      const treeProofRequired = options.supervisionProtocol !== 1;
      if (eligibility.executionRoute && !treeProofRequired) throw conflict("此领域路由需要新版进程树监督协议，请更新客户端");
      const unresolved = await tx.select({ id: seatExecutionPermits.id, taskId: seatExecutionPermits.taskId }).from(seatExecutionPermits).where(and(
        eq(seatExecutionPermits.companyId, identity.companyId), eq(seatExecutionPermits.agentId, identity.agentId),
        ne(seatExecutionPermits.runId, identity.runId), unresolvedSeatPermit(),
      ));
      const [seat] = await tx.select().from(agents).where(and(eq(agents.id, identity.agentId), eq(agents.companyId, identity.companyId)));
      if (!seat || unresolved.length >= seatConcurrencyLimit(seat) || unresolved.some(p => p.taskId === eligibility.taskId)) throw conflict("旧运行尚未回报进程退出，不能签发新许可：席位容量已满或同工单仍在执行");
      const [prior] = await tx.select().from(seatExecutionPermits).where(eq(seatExecutionPermits.runId, identity.runId));
      // A lost claim response must never produce a second executor.
      if (prior) throw conflict("运行已经签发过执行许可，不能重新领取");
      const [permit] = await tx.insert(seatExecutionPermits).values({ companyId: identity.companyId, agentId: identity.agentId, runId: identity.runId, machineId: identity.machineId, taskId: eligibility.taskId, treeProofRequired, ledgerScope: eligibility.ledgerScope, executionRoute: eligibility.executionRoute, leaseHash: hash(identity.lease), expiresAt: new Date(now() + VALIDITY_MS), issuedAt: new Date(now()), renewedAt: new Date(now()) }).returning();
      await tx.insert(activityLog).values({ companyId: identity.companyId, agentId: identity.agentId, actorType: "agent", actorId: identity.agentId, action: "seat.permit.issued", entityType: "heartbeat_run", entityId: identity.runId, details: { permitId: permit!.id, mode: "observed_cost", machineId: identity.machineId } });
      return { ...response(permit!), executionRoute: permit!.executionRoute, treeProofRequired: permit!.treeProofRequired };
    }),
    renew: (identity: PermitIdentity) => transaction(identity, async tx => {
      const [permit] = await tx.select().from(seatExecutionPermits).where(and(eq(seatExecutionPermits.runId, identity.runId), eq(seatExecutionPermits.companyId, identity.companyId), eq(seatExecutionPermits.agentId, identity.agentId), eq(seatExecutionPermits.machineId, identity.machineId), eq(seatExecutionPermits.leaseHash, hash(identity.lease)))).for("update");
      if (!permit) throw conflict("执行许可身份不匹配");
      if (permit.revokedAt || permit.processExitObservedAt) return { alive: false as const, reason: permit.stopReason ?? "process_exited" };
      if (permit.expiresAt.getTime() <= now()) { await revoke(tx, permit, "permit_expired"); return { alive: false as const, reason: "permit_expired" }; }
      let eligibility: Awaited<ReturnType<typeof eligible>>;
      try { eligibility = await eligible(tx, identity, false, permit.executionRoute?.capability.kind ?? "development", Boolean(permit.executionRoute)); }
      catch (error) {
        // An unavailable dependency proves neither continued eligibility nor revocation.
        // Keep the previous deadline and let the bridge retry the same receipt.
        if (!(error instanceof HttpError)) throw new HttpError(503, "暂时无法核验执行许可，请重试");
        if (error.status >= 500) throw error;
        await revoke(tx, permit, "execution_configuration_changed", error.message);
        return { alive: false as const, reason: "execution_configuration_changed" };
      }
      if (permit.expiresAt.getTime() <= now()) {
        await revoke(tx, permit, "permit_expired");
        return { alive: false as const, reason: "permit_expired" };
      }
      if (!eligibility.taskId) { await revoke(tx, permit, eligibility.reason!); return { alive: false as const, reason: eligibility.reason! }; }
      if (!sameHarnessRoute(permit.executionRoute, eligibility.executionRoute ?? null)) { await revoke(tx,permit,"harness_route_changed");return {alive:false as const,reason:"harness_route_changed"}; }
      const [updated] = await tx.update(seatExecutionPermits).set({ renewedAt: new Date(now()), expiresAt: new Date(now() + VALIDITY_MS) }).where(eq(seatExecutionPermits.id, permit.id)).returning();
      return { alive: true as const, permit: response(updated!) };
    }),
    observeExit: (identity: PermitIdentity, proof?: TreeStopProof | WindowsRestartStopProof | WindowsSupervisorStopProof) => transaction(identity, async tx => {
      const [permit] = await tx.select().from(seatExecutionPermits).where(and(eq(seatExecutionPermits.runId, identity.runId), eq(seatExecutionPermits.companyId, identity.companyId), eq(seatExecutionPermits.agentId, identity.agentId), eq(seatExecutionPermits.machineId, identity.machineId), eq(seatExecutionPermits.leaseHash, hash(identity.lease)))).for("update");
      if (!permit) throw conflict("退出回执与许可不匹配");
      if (proof) {
        const observedAt = Date.parse(proof.observedAt);
        const checkedAt = now();
        if (proof.protocolVersion !== 1 || proof.runId !== identity.runId || !Number.isFinite(observedAt) || observedAt > checkedAt + 5000) {
          throw conflict("进程树停止证明无效或不属于该运行");
        }
        if (proof.isolation === "windows-restart" || proof.isolation === "windows-job-supervisor-exit") {
          const [run] = await tx.select().from(heartbeatRuns).where(and(
            eq(heartbeatRuns.id, identity.runId),
            eq(heartbeatRuns.companyId, identity.companyId),
            eq(heartbeatRuns.agentId, identity.agentId),
          ));
          const finishedAt = run?.finishedAt?.getTime();
          const permitEndedAt = Math.max(permit.expiresAt.getTime(), finishedAt ?? Infinity);
          if (!permit.treeProofRequired || !run || finishedAt === undefined || !["cancelled", "failed", "timed_out"].includes(run.status)
            || run.contextSnapshot?.issueId !== permit.taskId || typeof run.contextSnapshot?.deliveryWorkflowId !== "string"
            || !/^[A-Za-z]:[\\/]/.test(permit.executionRoute?.capability.root ?? "")
            || observedAt <= permitEndedAt + 5000 || observedAt < checkedAt - 120000) {
            throw conflict("Windows 停止补验要求原交付运行已结束、许可已到期，并收到近期证据");
          }
          if (proof.isolation === "windows-restart") {
            const bootedAt = Date.parse(proof.bootedAt);
            if (!Number.isFinite(bootedAt) || bootedAt <= permitEndedAt + 5000 || bootedAt > observedAt) {
              throw conflict("Windows 重启须发生在原交付运行结束且执行许可到期后，请核对重启时间");
            }
          } else {
            const supervisorStartedAt = Date.parse(proof.supervisorStartedAt);
            const firstObservedAt = Date.parse(proof.firstObservedAt);
            const pids = [proof.supervisorPid, proof.wrapperPid, proof.claudePid];
            if (new Set(pids).size !== pids.length || pids.some(pid => !Number.isInteger(pid) || pid <= 4 || pid > 0xFFFFFFFF)
              || !Number.isFinite(supervisorStartedAt) || supervisorStartedAt < permit.issuedAt.getTime() - 5000
              || supervisorStartedAt > finishedAt + 5000
              || !Number.isFinite(firstObservedAt) || firstObservedAt <= permitEndedAt + 5000
              || observedAt - firstObservedAt < 250) {
              throw conflict("Windows 原监督进程的退出证据无效或时间不匹配");
            }
          }
        } else {
          const firstObservedAt = Date.parse(proof.firstObservedAt);
          if (!["posix-sessions", "windows-job", "not-started"].includes(proof.isolation) || proof.remaining !== 0
            || proof.observations < 2 || !Number.isFinite(firstObservedAt) || observedAt - firstObservedAt < 250
            || firstObservedAt < permit.issuedAt.getTime() - 5000) {
            throw conflict("进程树停止证明无效或不属于该运行");
          }
        }
        if (!permit.treeStopVerifiedAt) {
          await tx.update(seatExecutionPermits).set({ treeStopVerifiedAt: new Date(now()), treeStopProof: proof }).where(eq(seatExecutionPermits.id, permit.id));
          await tx.insert(activityLog).values({ companyId: identity.companyId, agentId: identity.agentId, actorType: "agent", actorId: identity.agentId, action: "seat.permit.tree_stop_verified", entityType: "heartbeat_run", entityId: identity.runId, details: { permitId: permit.id, proof, clearsExecutionBlocker: false } });
        }
      }
      if (!permit.processExitObservedAt) {
        await tx.update(seatExecutionPermits).set({ processExitObservedAt: new Date(now()), revokedAt: permit.revokedAt ?? new Date(now()), stopReason: permit.stopReason ?? "process_exited" }).where(eq(seatExecutionPermits.id, permit.id));
        const exitProof = proof?.isolation === "windows-job-supervisor-exit" ? "windows_job_supervisor_exit"
          : proof?.isolation === "windows-restart" ? "windows_restart" : "supervisor_child_exit";
        await tx.insert(activityLog).values({ companyId: identity.companyId, agentId: identity.agentId, actorType: "agent", actorId: identity.agentId, action: "seat.permit.exit_observed", entityType: "heartbeat_run", entityId: identity.runId, details: { permitId: permit.id, proof: exitProof, clearsExecutionBlocker: false } });
      }
      return { received: true, processExitObserved: true, executionStopVerified: Boolean(proof || permit.treeStopVerifiedAt) };
    }),
  };
}
