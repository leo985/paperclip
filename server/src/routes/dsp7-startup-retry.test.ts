import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { dsp7JiraDispatchRoutes } from "./dsp7-jira-dispatch.js";
const mocks = vi.hoisted(() => ({ reason: vi.fn(), acknowledge: vi.fn(), reservation: vi.fn(), blocker: vi.fn(), canManage: true }));
vi.mock("../services/execution-blocker.js", () => ({ getExecutionBlocker: mocks.blocker }));
vi.mock("../services/seat-startup-retry.js", () => ({ startupRetryBlockedReason: mocks.reason }));
vi.mock("../services/seat-jira-identity.js", async importOriginal => ({
  ...await importOriginal<typeof import("../services/seat-jira-identity.js")>(), findJiraReservation: mocks.reservation,
}));
vi.mock("../services/seat-execution-stop.js", () => ({ acknowledgeStoppedSeatConversation: mocks.acknowledge, hasSeatStopIntent: vi.fn() }));
vi.mock("../services/delivery-admission.js", () => ({ assertDeliveryCodingAdmission: async () => {} }));
vi.mock("./dsp7-seat-owners.js", () => ({ canConfigureSeat: () => true, isSeatManager: () => mocks.canManage, canCreateSeatIntake: async () => true, isSeatManagerUser: async () => false }));
vi.mock("../services/secrets.js", () => ({ secretService: () => ({ resolveSecretValue: async () => "test-token" }) }));
vi.mock("./jira-intake-sync.js", () => ({ jiraIntakeSyncRoutes: () => express.Router(), syncJiraIntake: async () => ({ eligible: true, ruleRevision: 1 }) }));
const id = "87ed3723-6fff-40b8-ab01-d0183580686d", taskId = "37f4f46e-de05-4164-9e14-39d2abe4eb48";
const intake = { version: 3, status_source: "seat_rule", seat_id: id, jira_key: "ATSES-491887", project_id: "project" };
const agent: any = { id, companyId: "company", adapterConfig: { dsp7Seat: {}, dsp7JiraDispatch: { revision: 1, enabled: true, jiraSecretId: "secret", readyStatuses: ["待受理"], jiraProjectKey: "ATSES", projectId: "project", ownerUserId: "owner" }, dsp7SeatPresence: { capabilities: ["platform-dispatch-v1"], tasks: [{ taskId, stoppedRunId: "old-run" }] } } };
const source = "http://jira.fingard.com:6001";
function fixture(status = "in_progress", previous?: any, resume = false, failure?: { status: string; error: string }) {
  const seat = resume ? {...agent,adapterConfig:{...agent.adapterConfig,
    dsp7JiraDispatch:{...agent.adapterConfig.dsp7JiraDispatch,jiraBaseUrl:source,autoIntake:true,jiraAssignee:"current-assignee",issueTypes:["编码"]},
    dsp7SeatPresence:{...agent.adapterConfig.dsp7SeatPresence,lastSeenAt:new Date().toISOString(),capabilities:["platform-dispatch-v1","execution-recovery-v1"]}}} : agent;
  const task: any = { id: taskId, companyId: "company", projectId: "project", status, assigneeAgentId: id, createdByUserId: "owner", description: `<!-- DSP7-JIRA-INTAKE ${JSON.stringify(intake)} -->` };
  if (resume) task.unblockDescriptor = {action:"执行已中断"};
  if (status === "cancelled") task.description += " DSP7-PILOT:ATSES-491887";
  const rows = failure ? [[task], [], [{ ...failure, id: "failed-run", finishedAt: new Date("2026-12-06T00:20:41Z") }]]
    : status === "cancelled"
    ? [[task], [seat], [task], [previous], [{id:"old-run",status:"cancelled"}], [], [], [previous]]
    : resume
    ? [[task], [seat], [task], [previous], [], [{id:"old-run",status:"failed"}], [], [], [previous]]
    : [[task], [seat], [task], [{ entityId: "command" }], [{ details: { status: "failed" } }], [], previous ? [previous] : []];
  const updates: any[] = [], events: any[] = [];
  const db: any = { execute: async () => {}, transaction: (fn: any) => fn(db), select: () => { const result = rows.shift(); if (!result) throw new Error("Unexpected query"); const chain: any = { then: (ok: any, no: any) => Promise.resolve(result).then(ok, no) }; for (const key of ["from", "where", "for", "limit", "orderBy"]) chain[key] = () => chain; return chain; }, update: () => ({ set: (value: any) => ({ where: async () => updates.push(value) }) }), insert: () => ({ values: (value: any) => { events.push(value); return { returning: async () => [{ id: "new-authorization" }] }; } }) };
  const enqueue = vi.fn(async (..._args: any[]) => ({ commandId: "new-command" }));
  const app = express(); app.use(express.json()); app.use((req: any, _res, next) => { req.actor = { userId: "owner" }; next(); });
  app.use(dsp7JiraDispatchRoutes(db as Db, async () => seat, async () => seat, enqueue));
  app.use((err: any, _req: any, res: any, _next: any) => res.status(err.status ?? 500).json({ error: err.message }));
  return { app, updates, events, enqueue, task, seat };
}
const url = `/companies/company/dsp7-seats/${id}/platform-dispatch`;
beforeEach(() => {
  mocks.reason.mockReset().mockResolvedValue(null); mocks.acknowledge.mockReset().mockResolvedValue(undefined);
  mocks.reservation.mockReset().mockResolvedValue({details:{taskId,seatId:id,request:JSON.stringify(intake)}});
  mocks.blocker.mockReset().mockResolvedValue(null);
  mocks.canManage = true;
});
afterEach(() => vi.unstubAllGlobals());
describe("startup retry dispatch transaction", () => {
  it("acknowledges stopped execution before resetting a stale in_progress task and enqueueing one fresh start", async () => {
    const f = fixture(); const response = await request(f.app).post(url).send({ taskId });
    expect(response.status).toBe(200);
    expect(mocks.acknowledge).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ runId: "old-run", actorId: "owner" }));
    expect(f.updates).toEqual([expect.objectContaining({ status: "backlog" })]);
    expect(f.enqueue).toHaveBeenCalledTimes(1); expect(f.enqueue.mock.calls[0]?.[2]).toMatchObject({ status: "backlog" });
    expect(f.events[0].details.startupRecovery).toBe(true);
  });
  it("allows a fresh dispatch after the previous dispatch was cancelled", async () => {
    const f = fixture("backlog", { details: { state: "cancelled" } });
    const response = await request(f.app).post(url).send({ taskId });
    expect(response.status).toBe(200); expect(f.enqueue).toHaveBeenCalledTimes(1);
    expect(mocks.reason).not.toHaveBeenCalled(); expect(mocks.acknowledge).not.toHaveBeenCalled();
  });
  it("rejects active execution without changing status or enqueueing", async () => {
    mocks.reason.mockResolvedValue("工单仍有活动运行，不能重复启动");
    const f = fixture(); const response = await request(f.app).post(url).send({ taskId });
    expect(response.status).toBe(409); expect(response.body.error).toContain("活动运行");
    expect(f.updates).toEqual([]); expect(f.enqueue).not.toHaveBeenCalled(); expect(mocks.acknowledge).not.toHaveBeenCalled();
  });
  it("retains execution protection when stopped-session acknowledgement fails", async () => {
    mocks.acknowledge.mockRejectedValue(Object.assign(new Error("旧执行仍有控制器"), { status: 409 }));
    const f = fixture(); const response = await request(f.app).post(url).send({ taskId });
    expect(response.status).toBe(409); expect(f.updates).toEqual([]); expect(f.enqueue).not.toHaveBeenCalled();
  });
  it.each(["allowed", "wrong-registration", "missing-stop-proof", "not-admin"])("restarts the original cancelled issue only after verification (%s)", async condition => {
    const previous = {details:{state:"authorized",ownerUserId:"owner",request:JSON.stringify(intake)}};
    const f = fixture("cancelled", previous, true);
    if (condition === "wrong-registration") mocks.reservation.mockResolvedValueOnce({details:{taskId:"duplicate",seatId:id}});
    if (condition === "missing-stop-proof") mocks.acknowledge.mockRejectedValueOnce(Object.assign(new Error("缺少退出回执"),{status:409}));
    if (condition === "not-admin") mocks.canManage = false;
    const response = await request(f.app).post(url).send({taskId,action:"restart"});
    expect(response.status).toBe(condition === "allowed" ? 200 : condition === "not-admin" ? 403 : 409);
    if (condition !== "allowed") {
      expect(f.enqueue).not.toHaveBeenCalled();
      expect(f.updates).toEqual([]);
      return;
    }
    expect(mocks.acknowledge).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({runId:"old-run",requirePermitExit:true}));
    expect(f.updates).toEqual([expect.objectContaining({status:"backlog",cancelledAt:null})]);
    expect(f.enqueue).toHaveBeenCalledTimes(1);
    expect(f.enqueue.mock.calls[0]?.[2]).toMatchObject({id:taskId,status:"backlog"});
    expect(f.events[0].details.restartAfterCancellation).toBe(true);
  });
  it.each([
    ["本机启动校验失败，未启动 Claude：项目 MCP 未批准或配置已变化，请在席位电脑运行 harness seat project-mcp 核对后重新派单", "项目 MCP 未批准"],
    ["本机启动校验失败，未启动 Claude：internal provider secret", "本次运行失败，请查看执行记录。"],
  ])("returns persisted but safe diagnostics on an interrupted task", async (error, reason) => {
    const f = fixture("blocked", undefined, true, {status:"failed",error});
    const response = await request(f.app).get(`${url}/${taskId}`);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ phase:"interrupted", failure:{runId:"failed-run",occurredAt:"2026-12-06T00:20:41.000Z"} });
    expect(response.body.failure.reason).toContain(reason);
    expect(response.body.failure.reason).not.toContain("internal provider secret");
  });
  it("recognizes the blocked task in dispatch status even without an interruption descriptor", async () => {
    const f = fixture("blocked", undefined, true, {status:"failed",error:"connection lost"});
    f.task.unblockDescriptor = null;
    mocks.blocker.mockResolvedValue({cause:"legacy_execution_requires_reconciliation",agentId:id,runId:"old-run"});
    const response = await request(f.app).get(`${url}/${taskId}`);
    expect(response.status).toBe(200);
    expect(response.body.phase).toBe("interrupted");
  });
  it.each(["old-run", "other-run", null])("resumes only the matching reconciliation hold (%s)", async heldRun => {
    const previous = {details:{state:"authorized",ownerUserId:"owner",request:JSON.stringify(intake)}};
    const f = fixture("blocked", previous, true);
    f.task.unblockDescriptor = null;
    mocks.blocker.mockResolvedValue(heldRun && {cause:"legacy_execution_requires_reconciliation", agentId:id, runId:heldRun});
    const response = await request(f.app).post(url).send({taskId,action:"resume"});
    expect(response.status).toBe(heldRun === "old-run" ? 200 : 409);
    expect(f.enqueue).toHaveBeenCalledTimes(heldRun === "old-run" ? 1 : 0);
  });
  it.each(["current-assignee","different-assignee"])("revalidates Jira assignment on resume and preserves its source for %s", async assignee => {
    vi.stubGlobal("fetch",vi.fn(async () => Response.json({key:intake.jira_key,fields:{
      assignee:{name:assignee},status:{name:"待受理",statusCategory:{key:"new"}},issuetype:{name:"编码"},
    }})));
    const grant = {autoIntake:true,jiraBaseUrl:source,jiraAssignee:"current-assignee",ruleRevision:1};
    const previous = {details:{...grant,state:"authorized",ownerUserId:"owner",request:JSON.stringify(intake)}};
    const f = fixture("blocked",previous,true);
    const response = await request(f.app).post(url).send({taskId,action:"resume"});
    if (assignee !== grant.jiraAssignee) {
      expect(response.status).toBe(409);
      expect(f.events).toHaveLength(0);
      expect(mocks.acknowledge).not.toHaveBeenCalled();
      expect(f.enqueue).not.toHaveBeenCalled();
      return;
    }
    expect(response.status).toBe(200);
    expect(f.events[0].details).toMatchObject({...grant,recovery:true});
    expect(f.enqueue).toHaveBeenCalledTimes(1);
  });
});
