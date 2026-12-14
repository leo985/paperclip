import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, lte, gt, count, sql } from "drizzle-orm";
import { activityLog, deliveryExtensionRuns as runs, deliveryWorkflows, type Db } from "@paperclipai/db";
import { parseDeliveryExtensionResult, deliveryExtensionCheckResultSchema } from "@paperclipai/shared";
import type { DeliveryExtensionInvocation, DeliveryExtensionResult, DeliveryExtensionRunView } from "@paperclipai/shared";
import { conflict, notFound } from "../errors.js";
import { deliveryDigest } from "./delivery-digest.js";
import { deliveryAncestors } from "./delivery-graph.js";
import { resolveExtension, type ExtensionBinding } from "./delivery-extension-grants.js";
import { containsCredential } from "./managed-sessions.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";

type Flow = typeof deliveryWorkflows.$inferSelect;
type Run = typeof runs.$inferSelect;
const executable = ["queued", "running", "waiting"];
const totalTimeout = 30 * 60_000;
const runScope = (flow: Flow) => and(eq(runs.companyId, flow.companyId), eq(runs.workflowId, flow.id));
const deadline = () => new Date(Date.now() + totalTimeout);

export function testedArtifactVersion(stage: Flow["stages"][number]): string {
  const prior = stage.priorCompletion;
  const confirmed = prior?.source === "jira" || prior?.jiraEvidence ? undefined : prior?.version;
  return stage.receipt?.testResults?.testedVersion ?? stage.manualDelivery?.version ?? confirmed ?? "";
}

function extensionSubjects(flow: Flow) {
  return flow.stages.filter(s => s.stage === "functional-test").map(stage => ({
    subjectKey: stage.taskId,
    artifact: { source: "functional-test", id: stage.jiraKey ?? stage.taskId,
      version: testedArtifactVersion(stage) },
  }));
}

function currentInput(flow: Flow, binding: ExtensionBinding, subject: ReturnType<typeof extensionSubjects>[number], policy: string) {
  const ancestors = deliveryAncestors(flow.stages, subject.subjectKey);
  ancestors.add(subject.subjectKey);
  const stage = flow.stages.find(s => s.taskId === subject.subjectKey);
  const branch = stage?.parentKey ? flow.config.entryScope?.branches[stage.parentKey] : undefined;
  return deliveryDigest({ workflowId: flow.id, companyId: flow.companyId, projectId: flow.projectId,
    source: branch?.digest ?? flow.fingerprint,
    binding, subject, policy, stages: flow.stages.filter(s => ancestors.has(s.taskId)).map(s => ({
      id: s.taskId, state: s.state, input: s.inputDigest, receipt: s.receiptDigest,
      manual: s.manualDelivery, prior: s.priorCompletion, review: s.review,
    })).sort((a, b) => a.id.localeCompare(b.id)) });
}

async function activeProvider(db: Db, flow: Flow, binding: ExtensionBinding) {
  const plugin = await resolveExtension(db, flow.companyId, flow.projectId, binding);
  return plugin && binding.pin?.digest === plugin.digest && binding.pin.version === plugin.version ? plugin : null;
}

async function event(db: Db, run: Run, action: string, actor?: string, details: Record<string, unknown> = {}) {
  await db.insert(activityLog).values({ companyId: run.companyId, actorType: actor ? "user" : "system",
    actorId: actor ?? "delivery-scheduler", entityType: "delivery_workflow", entityId: run.workflowId,
    action: "delivery.extension." + action, details: { runId: run.id, binding: run.bindingId, inputDigest: run.inputDigest,
      generation: run.generation, state: run.state, ...details } });
}

// The caller holds the workflow row lock. Reads at signature time never create work.
export async function evaluateExtensionGate(db: Db, flow: Flow, enqueue: boolean) {
  const bindings = flow.config.template?.definition.extensions ?? [];
  const proofs: string[] = [];
  let reason: string | null = null;
  if (!bindings.length) return { reason, digest: undefined };
  const subjects = extensionSubjects(flow);
  const previous = await db.select().from(runs).where(runScope(flow)).orderBy(desc(runs.generation));
  const latestByInput = new Map<string, Run>();
  for (const run of previous) {
    if (!latestByInput.has(run.inputDigest)) latestByInput.set(run.inputDigest, run);
  }
  const current = new Set<string>();
  for (const binding of bindings) {
    const required = binding.kind === "check";
    const plugin = await activeProvider(db, flow, binding);
    const expected = subjects.length ? subjects : [{
      subjectKey: flow.id, artifact: { source: "functional-test", id: flow.id, version: "" },
    }];
    for (const subject of expected) {
      if (!plugin || !subject.artifact.version.trim()) {
        const problem = !plugin ? "授权或插件版本不可用" : subjects.length ? "缺少被测版本" : "缺少被测构建";
        if (required) reason ??= `${binding.bindingId} · ${problem}`;
        const inputDigest = currentInput(flow, binding, subject, problem);
        const recorded = latestByInput.get(inputDigest);
        if (recorded && recorded.state !== "superseded") current.add(recorded.id);
        else if (enqueue) {
          const [unavailable] = await db.insert(runs).values({ companyId: flow.companyId, workflowId: flow.id,
            bindingId: binding.bindingId, ...subject, inputDigest, deadlineAt: deadline(),
            generation: (recorded?.generation ?? 0) + 1, state: "blocked", message: problem }).returning();
          await event(db, unavailable, "blocked");
        }
        continue;
      }
      const inputDigest = currentInput(flow, binding, subject, plugin.grantRevision);
      let run = latestByInput.get(inputDigest);
      if (enqueue && (!run || run.state === "superseded")) {
        [run] = await db.insert(runs).values({ companyId: flow.companyId, workflowId: flow.id,
          bindingId: binding.bindingId, ...subject, inputDigest, generation: (run?.generation ?? 0) + 1,
          deadlineAt: deadline() }).returning();
        await event(db, run, "queued");
      }
      if (run) current.add(run.id);
      if (!required) continue;
      const proof = deliveryExtensionCheckResultSchema.safeParse(run?.result);
      if (run?.state === "passed" && proof.success && proof.data.status === "passed" && proof.data.observedVersion === subject.artifact.version &&
          proof.data.evidence.every(e => e.artifactVersion === subject.artifact.version)) {
        proofs.push(deliveryDigest({ id: run.id, inputDigest, result: run.result }));
      } else {
        if (enqueue && run?.state === "passed") {
          const [invalid] = await db.update(runs).set({ state: "error", message: "历史报告未绑定本次构建，请重新检查" }).where(eq(runs.id, run.id)).returning();
          await event(db, invalid, "error");
        }
        reason ??= `${binding.bindingId} · ${subject.artifact.version} · ${run?.message ?? "等待插件检查"}`;
      }
    }
  }
  if (enqueue) {
    const stale = previous.filter(r => !current.has(r.id) && r.state !== "superseded");
    if (stale.length) {
      const superseded = await db.update(runs).set({ state: "superseded", leaseToken: null })
        .where(inArray(runs.id, stale.map(r => r.id))).returning();
      for (const run of superseded) await event(db, run, "superseded");
    }
  }
  const digest = !reason && bindings.some(b => b.kind === "check")
    ? deliveryDigest({ native: flow.config.entryScope?.acceptanceDigest ?? flow.fingerprint, proofs: proofs.sort() }) : undefined;
  return { reason, digest };
}

async function lockedFlow(db: Db, companyId: string, id: string) {
  const [flow] = await db.select().from(deliveryWorkflows).where(and(eq(deliveryWorkflows.id, id),
    eq(deliveryWorkflows.companyId, companyId))).for("update");
  return flow;
}

export async function listExtensionRuns(db: Db, flow: Flow): Promise<DeliveryExtensionRunView[]> {
  const rows = await db.select().from(runs).where(runScope(flow)).orderBy(asc(runs.bindingId), asc(runs.subjectKey), desc(runs.generation));
  const latest = new Map<string, string>();
  for (const r of rows) {
    const key = r.inputDigest;
    if (!latest.has(key)) latest.set(key, r.id);
  }
  return Promise.all(rows.map(async r => ({ id: r.id, bindingId: r.bindingId, subjectKey: r.subjectKey, version: r.artifact.version,
    inputDigest: r.inputDigest, state: r.state, generation: r.generation, canRetry: latest.get(r.inputDigest) === r.id &&
      isRetryableState(r.state) && !!(await inspectRun(db, flow, r)), message: r.message, result: r.result })));
}

function isRetryableState(state: Run["state"]): boolean {
  return ["failed", "error", "unavailable"].includes(state);
}

async function inspectRun(db: Db, flow: Flow, run: Run) {
  const binding = flow.config.template?.definition.extensions?.find(b => b.bindingId === run.bindingId);
  if (!binding || !["active", "acceptance", ...(binding.kind === "evidence" ? ["completed"] : [])].includes(flow.state) ||
      flow.stages.some(s => s.state !== "done")) return null;
  const provider = await activeProvider(db, flow, binding);
  const subject = extensionSubjects(flow).find(s => s.subjectKey === run.subjectKey);
  if (!subject || !provider || run.inputDigest !== currentInput(flow, binding, subject, provider.grantRevision)) return null;
  return { binding, provider };
}

export async function retryExtension(db: Db, companyId: string, workflowId: string, runId: string, actor: string,
  input: { expectedInputDigest: string; requestId: string; reason: string }) {
  await db.transaction(async tx => {
    const store = tx as unknown as Db;
    const flow = await lockedFlow(store, companyId, workflowId);
    if (!flow) throw notFound("实例不存在");
    const [r] = await tx.select().from(runs).where(and(runScope(flow), eq(runs.id, runId))).for("update");
    if (!r) throw notFound("检查记录不存在");
    if (r.inputDigest !== input.expectedInputDigest) throw conflict("输入已变化，请刷新");
    const [prior] = await tx.select().from(runs).where(and(runScope(flow), eq(runs.requestId, input.requestId)));
    if (prior) {
      if (prior.inputDigest !== r.inputDigest || prior.generation !== r.generation + 1) throw conflict("请求标识已用于其他检查");
      return;
    }
    const [latest] = await tx.select().from(runs).where(and(runScope(flow), eq(runs.inputDigest, r.inputDigest)))
      .orderBy(desc(runs.generation)).limit(1);
    if (latest.id !== r.id || !isRetryableState(r.state) ||
      !(await inspectRun(store, flow, r))) throw conflict("当前状态或输入已变化，请刷新");
    const [next] = await tx.insert(runs).values({ companyId, workflowId, bindingId: r.bindingId, subjectKey: r.subjectKey,
      artifact: r.artifact, generation: r.generation + 1, inputDigest: r.inputDigest, requestId: input.requestId, deadlineAt: deadline() }).returning();
    await event(store, next, "retried", actor, { reason: input.reason, previousRun: r.id });
  });
}

async function processRun(db: Db, manager: PluginWorkerManager, candidate: Run) {
  const claim = await db.transaction(async tx => {
    const store = tx as unknown as Db;
    const flow = await lockedFlow(store, candidate.companyId, candidate.workflowId);
    if (!flow) return;
    const [r] = await tx.select().from(runs).where(and(runScope(flow), eq(runs.id, candidate.id))).for("update");
    if (!r || !executable.includes(r.state) || r.nextAt.getTime() > Date.now()) return;
    const policy = await inspectRun(store, flow, r);
    if (!policy || r.deadlineAt.getTime() <= Date.now()) {
      const state = policy ? "error" : "superseded";
      const [updated] = await tx.update(runs).set({ state, leaseToken: null,
        message: policy ? "检查超时，请核对外部操作" : "输入或授权已变化" }).where(eq(runs.id, r.id)).returning();
      await event(store, updated, state);
      return;
    }
    // Serialize claims within a company across scheduler processes. The RPC runs after commit.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${flow.companyId + ":delivery-extension-capacity"}, 0))`);
    const [leased] = await tx.select({ total: count() }).from(runs).where(and(
      eq(runs.companyId, flow.companyId), eq(runs.state, "running"), gt(runs.nextAt, new Date())));
    if (leased.total >= 4) return;
    const lease = randomUUID();
    const [claimed] = await tx.update(runs).set({ state: "running", leaseToken: lease,
      nextAt: new Date(Date.now() + 60_000) }).where(eq(runs.id, r.id)).returning();
    await event(store, claimed, "running");
    const { binding, provider } = policy;
    const common = { protocolVersion: 1 as const, runId: r.id, operationId: r.id, companyId: flow.companyId,
      projectId: flow.projectId, workflowId: flow.id, bindingId: binding.bindingId, contributionKey: binding.contributionKey,
      inputDigest: r.inputDigest, artifact: r.artifact, config: binding.config, connectionRef: binding.connectionRef, deadlineAt: r.deadlineAt.toISOString() };
    const invocation: DeliveryExtensionInvocation = r.externalOperationId ?
      { ...common, phase: "poll", kind: "check", externalOperationId: r.externalOperationId } :
      { ...common, phase: "start", kind: binding.kind };
    return { lease, provider, invocation };
  });
  if (!claim) return;
  let result: DeliveryExtensionResult | null = null;
  try {
    const worker = manager.getWorker(claim.provider.id);
    if (worker?.status === "running" && worker.deliveryArtifactDigest === claim.provider.digest) {
      const response = await worker.call("evaluateDeliveryExtension", claim.invocation, 30_000);
      if (!containsCredential(JSON.stringify(response))) result = parseDeliveryExtensionResult(claim.invocation, response);
    }
  } catch { /* Retry the same logical operation. Do not persist raw plugin errors or credentials. */ }
  await db.transaction(async tx => {
    const store = tx as unknown as Db;
    const flow = await lockedFlow(store, candidate.companyId, candidate.workflowId);
    if (!flow) return;
    const [r] = await tx.select().from(runs).where(and(runScope(flow), eq(runs.id, candidate.id), eq(runs.leaseToken, claim.lease))).for("update");
    if (!r) return;
    const current = await inspectRun(store, flow, r);
    const expired = r.deadlineAt.getTime() <= Date.now();
    const attempts = result ? 0 : r.attempts + 1;
    const state = !current ? "superseded" : expired ? "error" : !result ? (attempts >= 3 ? "error" : "queued") :
      result.status === "pending" ? "waiting" : result.status;
    const message = !current ? "输入或授权已变化" : expired ? "检查超时" : !result ? "插件调用失败或结果无效" :
      result.status === "pending" ? "等待外部结果" : result.summary;
    const delay = result?.status === "pending" ? Math.min(300, Math.max(15, result.pollAfterSeconds)) : 15 * Math.max(1, attempts);
    const [updated] = await tx.update(runs).set({ state, message, result: current && !expired ? result : null, attempts, leaseToken: null,
      externalOperationId: result?.status === "pending" ? result.externalOperationId : r.externalOperationId,
      nextAt: new Date(Math.min(r.deadlineAt.getTime(), Date.now() + delay * 1000)) }).where(eq(runs.id, r.id)).returning();
    await event(store, updated, state);
  });
}

export async function sweepDeliveryExtensions(db: Db, manager: PluginWorkerManager) {
  const due = await db.select().from(runs).where(and(inArray(runs.state, executable), lte(runs.nextAt, new Date())))
    .orderBy(sql`row_number() over (partition by ${runs.companyId} order by ${runs.nextAt}, ${runs.id})`,
      asc(runs.nextAt), asc(runs.id)).limit(20);
  for (let i = 0; i < due.length; i += 4) {
    await Promise.all(due.slice(i, i + 4).map(candidate => processRun(db, manager, candidate)));
  }
}
