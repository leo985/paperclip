import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  agents, companies, createDb, deliverySnapshots, deliveryWorkflows, heartbeatRuns,
  issueComments, issues, managedBindings, managedContents, managedSessions, projects, type Db,
} from "@paperclipai/db";
import type { DeliveryPlan, DeliveryStageRecord, DeliveryWorkflowConfig } from "@paperclipai/shared";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { managedSessionRoutes } from "./managed-sessions.js";

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("managed sessions for delivery stages", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("managed-delivery-");
    db = createDb(database.connectionString);
  });
  afterAll(async () => { await database?.cleanup(); });

  it("accepts a scoped Tracker receipt once without reopening a completed task",async()=>{
    const companyId=randomUUID(),seatId=randomUUID(),taskId=randomUUID(),runId=randomUUID(),machineId=randomUUID();
    const machineFingerprint="b".repeat(64);
    await db.insert(companies).values({id:companyId,name:"Tracker",issuePrefix:"TRR"});
    await db.insert(agents).values({id:seatId,companyId,name:"Seat",role:"engineer",status:"idle",adapterType:"claude_local",
      adapterConfig:{dsp7WebJiraIntake:true,dsp7Seat:{machineId,machineFingerprint}}});
    await db.insert(issues).values({id:taskId,companyId,title:"Tracker",description:"DSP7-PILOT:ABC-1",assigneeAgentId:seatId,status:"done",completedAt:new Date()});
    await db.insert(heartbeatRuns).values({id:runId,companyId,agentId:seatId,status:"succeeded",startedAt:new Date()});
    await db.insert(managedSessions).values({companyId,taskId,runId,seatId,machineId,machineFingerprint,nativeSessionId:runId});
    const app=express();
    app.use(express.json());
    app.use((req,_res,next)=>{req.actor={type:"agent",source:"agent_key",agentId:seatId,companyId,companyIds:[companyId]};next()});
    app.use(managedSessionRoutes(db));
    const send=(change={})=>request(app).post("/agents/"+seatId+"/managed-tracker-receipt").send({
      seat_id:seatId,machine_id:machineId,machine_fingerprint:machineFingerprint,taskId,runId,jiraKey:"ABC-1",
      ticketId:23,projectId:2,pendingUnit:true,pendingTiming:false,pendingComplexity:false,...change});
    await send().expect(409);
    await db.insert(issueComments).values({companyId,issueId:taskId,authorAgentId:seatId,createdByRunId:runId,body:"done\ntracker: allowed_degradation\nJira comment: 3"});
    await send({machine_id:randomUUID()}).expect(403);
    await send({jiraKey:"ABC-12"}).expect(403);
    await send({runId:randomUUID()}).expect(409);
    await send().expect(200);
    await send().expect(200);
    await send({pendingUnit:false}).expect(200);
    const comments=await db.select().from(issueComments).where(eq(issueComments.issueId,taskId));
    expect(comments).toHaveLength(3);
    expect(comments.some(c=>c.body.includes("已归属"))).toBe(true);
    expect((await db.select().from(issues).where(eq(issues.id,taskId)))[0].status).toBe("done");
  });
  it("binds the current real delivery run without a legacy marker, and rejects a wrong dispatch or owner", async () => {
    const companyId = randomUUID(), projectId = randomUUID(), seatId = randomUUID(), machineId = randomUUID();
    const taskId = randomUUID(), runId = randomUUID(), dispatchId = randomUUID(), workflowId = randomUUID(), snapshotId = randomUUID();
    const machineFingerprint = "b".repeat(64), ownerUserId = "seat-owner", fingerprint = "a".repeat(64);
    const plan: DeliveryPlan = {
      demandId: "1", demandNo: "REQ-1", title: "条目", status: "开发中",
      roles: [], mains: [], items: [], scheduleCount: 0, differences: [],
      fingerprint, sourceMode: "online_readonly", executionAllowed: false,
    };
    await db.insert(companies).values({ id: companyId, name: "Managed delivery", issuePrefix: "MDS" });
    await db.insert(projects).values({ id: projectId, companyId, name: "Project" });
    await db.insert(agents).values({
      id: seatId, companyId, name: "Delivery seat", role: "engineer", status: "idle", adapterType: "claude_local",
      adapterConfig: { dsp7WebJiraIntake: true, dsp7Seat: { machineId, machineFingerprint, ownerUserId } },
    });
    await db.insert(issues).values({ id: taskId, companyId, projectId, assigneeAgentId: seatId, title: "研发设计", description: "交付链任务", status: "in_progress" });
    await db.insert(deliverySnapshots).values({
      id: snapshotId, companyId, projectId, demandNo: plan.demandNo, fingerprint, plan,
      sourceOrigin: "https://proj.example", collectedAt: new Date(), createdByUserId: ownerUserId,
    });
    const stage: DeliveryStageRecord = {
      stage: "design", jiraKey: "JIRA-1", taskId, seatId, ownerUserId, runId, dispatchId, state: "running",
      capabilityId: null, registryRevision: null, inputDigest: fingerprint, receiptDigest: null, receipt: null, review: null, message: null,
    };
    await db.insert(deliveryWorkflows).values({
      id: workflowId, companyId, projectId, snapshotId, demandNo: plan.demandNo, fingerprint,
      requestId: randomUUID(), createdBy: ownerUserId, config: {} as DeliveryWorkflowConfig, stages: [stage],
    });
    const context = { issueId: taskId, deliveryWorkflowId: workflowId, deliveryDispatchId: dispatchId };
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId: seatId, status: "running", startedAt: new Date(),
      contextSnapshot: { ...context, deliveryDispatchId: randomUUID() },
    });

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.actor = { type: "agent", source: "agent_key", agentId: seatId, companyId, companyIds: [companyId] }; next(); });
    app.use(managedSessionRoutes(db));
    const body = {
      seat_id: seatId, machine_id: machineId, machine_fingerprint: machineFingerprint,
      protocolVersion: 1, runId, taskId, nativeSessionId: runId,
    };
    const register = (payload = body) => request(app).post(`/agents/${seatId}/managed-sessions`).send(payload);
    await register().expect(403);
    await db.update(heartbeatRuns).set({ contextSnapshot: context }).where(eq(heartbeatRuns.id, runId));
    await register({ ...body, seat_id: randomUUID() }).expect(403);
    await db.update(deliveryWorkflows).set({ stages: [{ ...stage, ownerUserId: "different-owner" }] }).where(eq(deliveryWorkflows.id, workflowId));
    await register().expect(403);
    expect(await db.select().from(managedSessions).where(eq(managedSessions.runId, runId))).toHaveLength(0);

    await db.update(deliveryWorkflows).set({ stages: [stage] }).where(eq(deliveryWorkflows.id, workflowId));
    const accepted = await register().expect(200);
    const replay = await register().expect(200);
    expect(replay.body.sessionId).toBe(accepted.body.sessionId);
    const [session] = await db.select().from(managedSessions).where(eq(managedSessions.id, accepted.body.sessionId));
    expect(session).toMatchObject({ companyId, taskId, seatId, runId, ownerUserId });
    expect(await db.select().from(managedBindings).where(eq(managedBindings.runId, runId))).toHaveLength(1);

    const sendCoverage = (sequence: number, reason: string) => {
      const at = new Date().toISOString();
      return request(app).post(`/agents/${seatId}/managed-sessions/${session.id}/events`).send({
        seat_id: seatId, machine_id: machineId, machine_fingerprint: machineFingerprint, protocolVersion: 1,
        events: [{ eventId: randomUUID(), streamId: "collector", sequence, eventType: "coverage",
          occurredAt: at, observedAt: at, sourceGeneration: "test", sourceOffset: sequence,
          parserVersion: 1, payload: { reason, source: "main" } }],
      });
    };
    const readCoverage = async () => (await db.select({ coverage: managedSessions.coverage }).from(managedSessions)
      .where(eq(managedSessions.id, session.id)))[0]?.coverage;
    const legacy = await sendCoverage(1, "未支持的来源记录类型：custom-title").expect(200);
    expect(legacy.body.streams).toContainEqual({ streamId: "collector", ackSequence: 1 });
    expect(await readCoverage()).toBe("from_start");
    await sendCoverage(2, "未支持的来源记录类型：future-kind").expect(200);
    expect(await readCoverage()).toBe("known_gap");

    const base = `/agents/${seatId}/managed-sessions/${session.id}`;
    const identity = { seat_id: seatId, machine_id: machineId, machine_fingerprint: machineFingerprint };
    const receipt = await request(app).post(base + "/receipts").send(identity).expect(200);
    expect(receipt.body.startupMetadataV1).toBe(true);
    const now = new Date().toISOString();
    const observation = {
      queuedBytes: 0, policy: "full-visible-redacted-v1", sourceFiles: 2, queueWarning: false, waitingResume: false,
      lastProgress: { at: now, kind: "tool_result" }, startupReason: "directory_trust",
      launchOptions: { source: "seat", revision: 4, extraArgs: ["--permission-mode", "acceptEdits"] },
    };
    await request(app).post(base + "/events").send({
      ...identity, protocolVersion: 1,
      events: [{ eventId: randomUUID(), streamId: "collector", sequence: 3, eventType: "observation",
        occurredAt: now, observedAt: now, sourceGeneration: "test", sourceOffset: 3,
        parserVersion: 1, payload: observation }],
    }).expect(200);
    const [updated] = await db.select({ observation: managedSessions.lastObservation }).from(managedSessions)
      .where(eq(managedSessions.id, session.id));
    expect(updated?.observation).toEqual(observation);
  });

  it("pages recent dialogue independently of terminal fragments and preserves forward reads", async () => {
    const companyId = randomUUID(), seatId = randomUUID(), taskId = randomUUID(), runId = randomUUID();
    const sessionId = randomUUID(), ownerUserId = "transcript-owner";
    await db.insert(companies).values({ id: companyId, name: "Transcript company", issuePrefix: "TRNS" });
    await db.insert(agents).values({ id: seatId, companyId, name: "Seat", role: "engineer", adapterType: "claude_local" });
    await db.insert(issues).values({ id: taskId, companyId, title: "Transcript task" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId: seatId, status: "running" });
    await db.insert(managedSessions).values({
      id: sessionId, companyId, taskId, seatId, runId, nativeSessionId: runId, machineId: randomUUID(),
      machineFingerprint: "a".repeat(64), ownerUserId,
    });
    await db.insert(managedContents).values(["user", "terminal", "assistant", "terminal", "tool_call"].map((kind, index) => ({
      companyId, sessionId, streamId: "main", contentId: String(index), revision: "1", sequence: index,
      occurredAt: new Date(), manifest: { kind },
    })));
    const app = express();
    app.use((req, _res, next) => {
      req.actor = { type: "board", source: "session", userId: ownerUserId, companyIds: [companyId] };
      next();
    });
    app.use(managedSessionRoutes(db));
    const base = `/companies/${companyId}/managed-sessions/${sessionId}/messages`;
    const kinds = (body: { items: Array<{ manifest: { kind: string } }> }) => body.items.map(row => row.manifest.kind);
    const latest = await request(app).get(base + "?order=latest&view=conversation&limit=2").expect(200);
    expect(kinds(latest.body)).toEqual(["tool_call", "assistant"]);
    expect(latest.body.next).toBeGreaterThan(0);
    const older = await request(app).get(base + `?order=latest&view=conversation&before=${latest.body.next}`).expect(200);
    expect(kinds(older.body)).toEqual(["user"]);
    expect(older.body.next).toBeNull();
    const terminal = await request(app).get(base + "?order=latest&view=terminal").expect(200);
    expect(terminal.body.items.map((row: { contentId: string }) => row.contentId)).toEqual(["3", "1"]);
    expect(kinds((await request(app).get(base + "?after=0&limit=2").expect(200)).body)).toEqual(["user", "terminal"]);
  });
});
