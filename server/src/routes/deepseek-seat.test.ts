import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, authUsers, companies, companyMemberships, createDb, environments, heartbeatRuns, instanceUserRoles, issues, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { requireServerAdapter } from "../adapters/registry.js";
import { errorHandler } from "../middleware/error-handler.js";
import { pendingOutbound } from "../services/dsp7-outbound.js";
import { dsp7QuickSeatRoutes } from "./dsp7-quick-seats.js";
import { dsp7SeatRoutes } from "./dsp7-seats.js";

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("outbound seat runtime selection", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("seat-runtimes-");
    db = createDb(database.connectionString);
    await db.insert(environments).values({ name: "Local", driver: "local" }).onConflictDoNothing();
  }, 30_000);
  afterAll(async () => { await database?.cleanup(); });

  it.each(["deepseek", "claude"])("enrolls, registers, issues a permit and accepts the %s result", async (kind) => {
    const companyId = randomUUID(), userId = randomUUID(), machineId = randomUUID();
    const deepseek = kind === "deepseek";
    await db.insert(companies).values({id:companyId, name:"Enrollment", issuePrefix:"E"+companyId.slice(0,6)});
    await db.insert(authUsers).values({id:userId, name:"Seat owner", email:userId+"@example.test",createdAt:new Date(),updatedAt:new Date()});
    await db.insert(companyMemberships).values({companyId, principalType:"user", principalId:userId, membershipRole:"owner"});
    await db.insert(instanceUserRoles).values({userId,role:"instance_admin"});
    const app=express();
    let agentId: string | undefined;
    app.use(express.json());
    app.use((req,_res,next)=>{
      req.actor=agentId ? {type:"agent",source:"agent_key",agentId,companyId}
        : {type:"board",source:"session",userId,companyIds:[companyId],isInstanceAdmin:true};
      next();
    });
    app.use(dsp7QuickSeatRoutes(db),dsp7SeatRoutes(db),errorHandler);
    const invite=await request(app).post('/companies/'+companyId+'/dsp7-quick-enrollments')
      .send({requestId:randomUUID(),name:"New seat",ownerUserId:userId,...(deepseek?{runtimeKind:"deepseek"}:{})}).expect(201);
    const credentials={invitationId:invite.body.invitationId,token:invite.body.token};
    const inspected=await request(app).post('/dsp7-quick-enroll/inspect').send(credentials).expect(200);
    expect(inspected.body.runtimeKind ?? "claude").toBe(kind);
    const machine={machine_id:machineId,machine_fingerprint:"b".repeat(64)};
    // An already-connected runtime on this computer keeps its original identity.
    const peerConfig = { dsp7Transport:"outbound", dsp7Seat:{ machineFingerprint:machine.machine_fingerprint, machineId:randomUUID() } };
    const [peer] = await db.insert(agents).values({companyId, name:"Existing seat", role:"engineer",
      adapterType:deepseek ? "claude_local" : "deepseek_seat", adapterConfig:peerConfig}).returning();
    const common={harnessRoot:"/repo",bridgeRoot:"/bridge",name:"New seat"};
    const dshProfile={...common,runtimeKind:"deepseek",sdkPython:"/venv/bin/python"};
    const claudeProfile={...common,claudeCommand:"/bin/claude",settingsFile:null};
    const enroll=(profile: object)=>request(app).post('/dsp7-quick-enroll').send({...credentials,...machine,profile});
    await enroll(deepseek?claudeProfile:dshProfile).expect(409);
    const enrollment=await enroll(deepseek?dshProfile:claudeProfile).expect(201);
    await enroll(deepseek?dshProfile:claudeProfile).expect(409);
    const secondInvite = await request(app).post('/companies/'+companyId+'/dsp7-quick-enrollments')
      .send({requestId:randomUUID(),name:"Duplicate",ownerUserId:userId,runtimeKind:kind}).expect(201);
    await request(app).post('/dsp7-quick-enroll').send({invitationId:secondInvite.body.invitationId,token:secondInvite.body.token,
      ...machine,profile:deepseek?dshProfile:claudeProfile}).expect(409);
    const [existing] = await db.select().from(agents).where(eq(agents.id,peer.id));
    expect(existing).toEqual(peer);
    agentId=String(enrollment.body.agentId);
    const [agent]=await db.select().from(agents).where(eq(agents.id,agentId));
    expect(agent.adapterType).toBe(deepseek?"deepseek_seat":"claude_local");
    const identity={...machine,seat_id:agentId};
    const runtime={environmentId:enrollment.body.environmentId,harnessRoot:"/repo",...(deepseek
      ?{runtimeKind:"deepseek",sdkPython:"/venv/bin/python",sdkVersion:"0.2.3a3",configurationSource:"local-settings-file",settingsDigest:"a".repeat(64)}
      :{claudeCommand:"/bin/claude",claudeVersion:"local",claudeSettingsFile:null,configurationSource:"local-default",settingsDigest:null})};
    const root='/agents/'+agentId;
    const registered=await request(app).post(root+'/dsp7-seat-registration').send({...identity,runtime}).expect(200);
    const taskId=randomUUID(), runId=randomUUID();
    await db.insert(issues).values({id:taskId,companyId,assigneeAgentId:agentId,title:"Seat task",status:"in_progress"});
    await db.insert(heartbeatRuns).values({id:runId,companyId,agentId,status:"running",contextSnapshot:{issueId:taskId}});
    const signal=new AbortController();
    const result=requireServerAdapter(agent.adapterType).execute({runId,agent,authToken:"test-run-token",
      signal:signal.signal,config:{...agent.adapterConfig,paperclipRuntimeSkills:[]},
      context:{issueId:taskId,wakeReason:"本地研发人员主动启动交互会话；接入测试"},
      runtime:{sessionId:null,sessionParams:null,sessionDisplayId:null,taskKey:taskId},onLog:async()=>{}});
    try {
      await vi.waitFor(()=>expect(pendingOutbound(agent.id)).toBeDefined());
      const poll={...identity,revision:registered.body.revision,permitProtocol:1,supervisionProtocol:2};
      if(deepseek) await request(app).post(root+'/dsp7-outbound-poll').send(poll).expect(409);
      const reply=await request(app).post(root+'/dsp7-outbound-poll').send({...poll,...(deepseek?{runtimeKind:kind}:{})}).expect(200);
      const job=reply.body.job;
      expect(job.runtimeKind??"claude").toBe(kind);
      expect(job.permit.treeProofRequired).toBe(true);
      const endpoint=root+'/dsp7-outbound-runs/'+runId;
      const receipt={...identity,lease:job.lease,permitProtocol:1};
      const usage={inputTokens:13,outputTokens:5,cachedInputTokens:7};
      await request(app).post(endpoint+'/usage-checkpoint').send({...receipt,sequence:1,model:kind,observedAt:new Date().toISOString(),usage}).expect(200);
      await request(app).post(endpoint).send({...receipt,sequence:1,result:{exitCode:0,signal:null,timedOut:false,model:kind,usage}}).expect(200);
      expect(await result).toMatchObject({exitCode:0,usage});
    } finally {
      signal.abort();
      await result;
    }
  });
});
