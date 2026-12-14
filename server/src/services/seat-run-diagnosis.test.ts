import { eq } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { dsp7SeatControlRoutes } from "../routes/dsp7-seat-control.js";
import { errorHandler } from "../middleware/error-handler.js";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it, describe, vi } from "vitest";
import { activityLog, agents, companies, managedSeatSamples, createDb, heartbeatRuns, issues, seatExecutionPermits, type Db } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase, getEmbeddedPostgresTestSupport } from "../__tests__/helpers/embedded-postgres.js";
import { getRunDiagnosis, receiveRunDiagnosis, runDiagnosisCapability, runDiagnosisOrder, startRunDiagnosis } from "./seat-run-diagnosis.js";
import { seatQuestionHistory, verifiedPermitStop } from "./seat-question-history.js";
import * as doctor from "./seat-ai-doctor.js";

describe("verified shutdown chronology", () => {
  const date = (sec: number) => new Date(Date.UTC(2026, 11, 1, 21, 38, sec));
  const audit = {at:date(18).toISOString(),checkFailure:"读取 Jira 经办人失败"};
  it.each([
    ["execution_configuration_changed", 26, "Jira 经办人失败"],
    ["permit_expired", 26, "许可到期"],
    ["stop_requested", 26, "停止请求"],
  ] as const)("classifies %s with same-run stop proof", (reason, exit, expected) => {
    expect(verifiedPermitStop(reason, audit, date(18), null, date(exit), date(109))).toContain(expected);
  });
  it("does not attribute a crash or normal exit to later cleanup", () => {
    expect(verifiedPermitStop("execution_configuration_changed", audit, date(18), date(12), date(26), date(109))).toBeNull();
    expect(verifiedPermitStop(null, null, null, date(12), null, date(20))).toBeNull();
  });
});

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("failed-run diagnosis", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>, db: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("failed-run-doctor-");
    db = createDb(database.connectionString);
  }, 60000);
  afterAll(async () => { await database?.cleanup(); vi.restoreAllMocks(); });
  it("answers an offline free-text question using only this seat's selected run and in-window evidence", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({id: companyId, name: "Question", issuePrefix: "QQ"});
    const [seat, other] = await db.insert(agents).values(["A", "B"].map(name => ({name, companyId,
      adapterConfig: {dsp7WebJiraIntake:true, dsp7Seat:{ownerUserId:"owner"}}}))).returning();
    const at = (minutes: number) => new Date(Date.UTC(2026, 0, 1, 12, minutes));
    const [failed, succeeded] = await db.insert(heartbeatRuns).values([
      {agentId:seat.id, companyId, status:"failed", startedAt:at(-10), finishedAt:at(0), stderrExcerpt:"ECONNRESET private-log-value"},
      {agentId:seat.id, companyId, status:"succeeded", finishedAt:at(2)},
      {agentId:other.id, companyId, status:"failed", finishedAt:at(3)},
    ]).returning();
    await db.insert(managedSeatSamples).values([0, 4, 5].map(minutes => ({
      seatId:seat.id, companyId, state:"idle", at:at(minutes), through:at(minutes),
    })));
    await db.insert(activityLog).values({companyId, agentId:seat.id, actorId:"seat_permit",
      entityType:"heartbeat_run", entityId:failed.id, action:"seat.permit.revoked", createdAt:at(-1),
      details:{checkFailure:"读取 Jira 经办人失败，请核对项目连接与权限 private-audit-value"}});
    const ordinary = await seatQuestionHistory(db, companyId, seat.id, at(5), "上次任务为什么退出");
    expect(ordinary.run).toMatchObject({runId:succeeded.id,status:"succeeded",audit:null});
    const historical = await seatQuestionHistory(db, companyId, seat.id, at(1), "上次运行");
    expect(historical.run?.runId).toBe(failed.id);
    const question = "诊断上一次失败和掉线之间有没有关系？";
    vi.stubEnv("PAPERCLIP_SEAT_DOCTOR_ENDPOINT", "http://fixture.test");
    vi.stubEnv("PAPERCLIP_SEAT_DOCTOR_MODEL", "fixture");
    const gateway = vi.fn().mockResolvedValue(Response.json({choices:[{message:{content:JSON.stringify({
      action:"inspect_heartbeat", reason:"检查心跳", recommendation:"存在心跳空档，原因待核实。",
    })}}]}));
    vi.stubGlobal("fetch", gateway);
    try {
      const app = express();
      app.use(express.json());
      app.use((req,_res,next) => {req.actor={type:"board",source:"session",userId:"owner",companyIds:[companyId]}; next();});
      app.use(dsp7SeatControlRoutes(db)); app.use(errorHandler);
      const url = `/companies/${companyId}/dsp7-seats/${seat.id}/ai-diagnosis`;
      const body = {requestId:randomUUID(), question, asOf:at(1).toISOString()};
      expect((await request(app).post(url).send({...body,asOf:"2100-01-01T00:00:00Z"})).status).toBe(400);
      expect((await request(app).post(url).send(body)).body).toMatchObject({question,phase:"thinking"});
      await vi.waitFor(async () => {
        const [fresh] = await db.select().from(agents).where(eq(agents.id,seat.id));
        expect(doctor.publicSeatDiagnosis(fresh)).toMatchObject({question, phase:"advice", steps:[]});
      });
      const payload = gateway.mock.calls[0][1].body;
      const {inquiry} = JSON.parse(JSON.parse(payload).messages[1].content);
      expect(inquiry).toMatchObject({question,asOf:body.asOf,canInspect:false,history:{run:{runId:failed.id,indicators:["连接中断或网络超时"]},
        seatConnectivity:{lastRecoveredGap:null}}});
      expect(inquiry.history.run.audit).toEqual({at:at(-1).toISOString(),checkFailure:"读取 Jira 经办人失败"});
      expect(payload).not.toContain("private-audit-value");
      expect(payload).not.toContain("private-log-value");
      expect((await request(app).post(url).send(body)).body.phase).toBe("advice");
      expect(gateway).toHaveBeenCalledTimes(1);
      await db.insert(managedSeatSamples).values({seatId:seat.id, companyId, state:"idle", at:at(-12), through:at(-12)});
      const overlap = await seatQuestionHistory(db, companyId, seat.id, at(5), question);
      expect(overlap.seatConnectivity?.lastRecoveredGap?.overlapSeconds).toBe(600);
    } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
  });
  it("ties requests, duplicate receipts, AI conclusions and platform-only fallbacks to the original run", async () => {
    const companyId = randomUUID(), machineId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Fixture", issuePrefix: "FX" });
    const [seat] = await db.insert(agents).values({ companyId, name: "A", adapterConfig: {
      dsp7WebJiraIntake: true, dsp7Seat: { machineId, ownerUserId: "owner", machineFingerprint: "a".repeat(64) }, dsp7SeatPresence: { capabilities: [runDiagnosisCapability], lastSeenAt: new Date().toISOString() },
    } }).returning();
    const [task] = await db.insert(issues).values({ companyId, title: "Fixture" }).returning();
    const [run, other] = await db.insert(heartbeatRuns).values([1,2].map(() => ({
      agentId: seat.id, companyId, status: "failed", finishedAt: new Date(), exitCode: 2, stderrExcerpt: "lost connection to agent",
    }))).returning();
    await db.insert(seatExecutionPermits).values({ agentId: seat.id, companyId, runId: run.id, taskId: task.id,
      machineId, leaseHash: "fixture", expiresAt: new Date() });
    const ai = vi.spyOn(doctor, "analyzeFailedRun").mockResolvedValue({facts:[{field:"platform.exitCode",value:"2"}],hypotheses:[],missing:[],nextSteps:[]});
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = req.headers.device ? { type: "agent", source: "agent_key", agentId: seat.id, companyId }
        : { type: "board", source: "session", userId: String(req.headers.user ?? "owner"), companyIds: [companyId] };
      next();
    });
    app.use(dsp7SeatControlRoutes(db)); app.use(errorHandler);
    const url = `/companies/${companyId}/dsp7-seats/${seat.id}/runs/${run.id}/diagnosis`;
    expect((await request(app).post(url).set("user","stranger")).status).toBe(403);
    const [first,again] = await Promise.all([1,2].map(() => request(app).post(url)));
    expect(first.status).toBe(202); expect(again.status).toBe(202);
    const [r,retry] = [first.body,again.body];
    expect(retry.id).toBe(r.id);
    expect(r).toMatchObject({ phase:"pending", platform:{exitCode:2,terminalAgentLost:true} });
    expect(await runDiagnosisOrder(db, seat, randomUUID())).toBeUndefined();
    expect(await runDiagnosisOrder(db, seat, machineId)).toMatchObject({id:r.id,runId:run.id});
    const evidence = {session:null, summary:null, windowsEvents:"unavailable" as const, crashes:[], signals:[]};
    await receiveRunDiagnosis(db,seat,machineId,r.id,other.id,evidence);
    expect(ai).not.toHaveBeenCalled();
    const endpoint = `/agents/${seat.id}/dsp7-run-diagnosis-result`;
    const body = {seat_id:seat.id, machine_id:machineId, machine_fingerprint:"a".repeat(64), id:r.id, runId:run.id,local:evidence};
    expect((await request(app).post(endpoint).set("device","1").send({...body,machine_id:randomUUID()})).status).toBe(403);
    await Promise.all([1,2].map(async () => expect((await request(app).post(endpoint).set("device","1").send(body)).status).toBe(204)));
    await vi.waitFor(async () => expect(await getRunDiagnosis(db,seat,run.id)).toMatchObject({ phase:"complete", local:evidence }));
    expect((await request(app).get(url)).body.local).toEqual(evidence);
    expect(ai).toHaveBeenCalledTimes(1);
    const saved = (await request(app).get(url)).body;
    ai.mockRejectedValueOnce(new DOMException("timeout", "TimeoutError"));
    const reanalysis = await request(app).post(url).send({reuseEvidence:true});
    expect(reanalysis.body).toMatchObject({phase:"analyzing",collectedAt:saved.collectedAt,local:evidence});
    await vi.waitFor(async () => expect(await getRunDiagnosis(db,seat,run.id)).toMatchObject({phase:"unavailable", note:expect.stringContaining("超时")}));
    expect((await request(app).post(url).send({reuseEvidence:true})).body).toMatchObject({phase:"analyzing",local:evidence});
    await vi.waitFor(async () => expect(await getRunDiagnosis(db,seat,run.id)).toMatchObject({phase:"complete",collectedAt:saved.collectedAt}));
    const reply = {facts:["platform.exitCode"],hypotheses:[],missing:[],nextSteps:[]};
    expect(doctor.parseRunAnalysis(reply, saved).facts).toEqual([{field:"platform.exitCode",value:"2"}]);
    const unrelatedCrash = {...saved, local: {...saved.local, crashes:[{at:"2026-01-01T12:00:00Z",application:"claude.exe",eventId:1000}]}};
    expect(doctor.parseRunAnalysis({...reply, facts:["local.crashes.0.application"]}, unrelatedCrash).facts[0].value).toBe("claude.exe");
    expect(() => doctor.parseRunAnalysis({...reply,facts:["local.crashes.0.pid"]}, unrelatedCrash)).toThrow();
    expect(() => doctor.parseRunAnalysis({...reply, hypotheses:[{explanation:"进程崩溃", evidence:["local.crashes.0.pid"]}]}, saved)).toThrow();
    expect(await runDiagnosisOrder(db,seat,machineId)).toBeUndefined();
    expect(await getRunDiagnosis(db,{...seat,companyId:randomUUID()},run.id)).toBeNull();
    expect(await startRunDiagnosis(db,seat,other.id,"owner")).toMatchObject({collection:"machine_unverified"});
    await vi.waitFor(async () => expect(await getRunDiagnosis(db,seat,other.id)).toMatchObject({phase:"complete"}));
  });
});
