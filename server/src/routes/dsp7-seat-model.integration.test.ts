import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, authUsers, companyMemberships, companies, instanceSettings, createDb, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { dsp7SeatControlRoutes } from "./dsp7-seat-control.js";
import { modelForBridge, modelCheckOrder, modelReadinessError, readModel } from "../services/seat-model.js";

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("independent execution models", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>, db: Db, directory: string;
  const companyId = randomUUID(), machineId = randomUUID(), fingerprint = "a".repeat(64);
  beforeAll(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(),"seat-model-"));
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY_FILE",path.join(directory,"master.key"));
    database = await startEmbeddedPostgresTestDatabase("seat-model-");
    db = createDb(database.connectionString);
    await db.insert(companies).values({id:companyId,name:"Models",issuePrefix:"MOD"});
  },30000);
  afterAll(async () => {await database?.cleanup();if(directory) await rm(directory,{recursive:true,force:true});vi.unstubAllEnvs();});
  async function fixture(deep=false,legacy=false) {
    const [agent] = await db.insert(agents).values({companyId,name:randomUUID(),role:"engineer",adapterType:deep?"deepseek_seat":"claude_local",
      adapterConfig:{dsp7WebJiraIntake:true,dsp7Transport:"outbound",dsp7Seat:{machineId,machineFingerprint:fingerprint,ownerUserId:"owner"},
        dsp7SeatPresence:{capabilities:legacy?[]:["seat-model-v1"]}}}).returning();
    const app=express();
    app.use(express.json());
    app.use((req,_res,next)=>{
      req.actor = req.headers.client ? {type:"agent",source:"agent_key",agentId:agent.id,companyId} :
        {type:"board",source:"session",isInstanceAdmin:!!req.headers.admin,userId:req.headers.other?"other":"owner",companyIds:[companyId]};
      next();
    });
    app.use(dsp7SeatControlRoutes(db));
    app.use((err:any,_req:any,res:any,_next:any)=>res.status(err.status??500).json({error:err.message}));
    return {agent,api:request(app),url:`/companies/${companyId}/dsp7-seats/${agent.id}/model`};
  }
  const input={mode:"custom",expectedRevision:0,baseUrl:"https://relay.example/api",model:"example",apiKey:"private-test-credential"};
  it("separates seats and revisions, rotates keys, and clears encrypted material on local reset",async()=>{
    const a=await fixture(), b=await fixture(true);
    expect((await a.api.get(a.url).set("other","1")).status).toBe(403);
    expect((await a.api.get(a.url)).body.mode).toBe("local");
    const first=await a.api.put(a.url).send(input);
    expect(first.status,first.text).toBe(200);
    expect(first.body).toMatchObject({hasKey:true,revision:1,runtime:"claude"});
    expect((await b.api.put(b.url).send({...input,model:"deepseek-v4-flash",effort:"max",apiKey:"other-key"})).status).toBe(200);
    expect(await modelForBridge(db,b.agent,1)).toMatchObject({runtime:"deepseek",apiKey:"other-key",effort:"max"});
    expect(await modelForBridge(db,a.agent,1)).toMatchObject({apiKey:input.apiKey});
    await expect(modelForBridge(db,a.agent,undefined)).rejects.toThrow();
    expect((await a.api.put(a.url).send(input)).status).toBe(409);
    const keep={...input,expectedRevision:1,apiKey:undefined,model:"updated"};
    expect((await a.api.put(a.url).send({...keep,baseUrl:"https://other.example"})).status).toBe(400);
    expect((await a.api.put(a.url).send(keep)).status).toBe(200);
    expect((await a.api.put(a.url).send({...keep,expectedRevision:2,apiKey:"rotated-test-key"})).status).toBe(200);
    expect((await modelForBridge(db,a.agent,1))?.apiKey).toBe("rotated-test-key");
    const visible=JSON.stringify([first.body,(await a.api.get(a.url)).body,await db.select().from(instanceSettings),
      await db.select().from(agents),await db.select().from(activityLog).where(eq(activityLog.companyId,companyId))]);
    for(const key of [input.apiKey,"rotated-test-key","other-key"]) expect(visible).not.toContain(key);
    expect((await a.api.put(a.url).send({mode:"local",expectedRevision:3})).body.hasKey).toBe(false);
    expect(await modelForBridge(db,a.agent,1)).toBeUndefined();
    expect((await modelForBridge(db,b.agent,1))?.apiKey).toBe("other-key");
  });
  it("issues a check once and only accepts a matching machine receipt for the saved revision",async()=>{
    const {api,url,agent}=await fixture();
    await api.put(url).send(input).expect(200);
    const check=await api.post(url+"/check").send({expectedRevision:1}).expect(200);
    expect(check.body.checkStatus).toBe("pending");
    expect(check.text).not.toContain(input.apiKey);
    const orders=(await Promise.all([modelCheckOrder(db,agent),modelCheckOrder(db,agent)])).filter(Boolean);
    expect(orders).toHaveLength(1);
    const body={seat_id:agent.id,machine_id:machineId,machine_fingerprint:fingerprint,checkId:orders[0]!.checkId,revision:1,status:"valid"};
    const post=(data:object)=>api.post(`/agents/${agent.id}/dsp7-seat-model-result`).set("client","1").send(data);
    expect((await post({...body,machine_id:randomUUID()})).status).toBe(403);
    expect((await post({...body,revision:2})).status).toBe(409);
    expect((await post(body)).status).toBe(200);
    expect((await post(body)).status).toBe(409);
    expect((await api.get(url)).body.checkStatus).toBe("valid");
  });
  it("revokes the previous owner credential and pending probe without reusing a revision",async()=>{
    const {api,url,agent}=await fixture(true);
    const next=randomUUID();
    await db.insert(authUsers).values({id:next,name:"Next",email:next+"@example.test",createdAt:new Date(),updatedAt:new Date()});
    await db.insert(companyMemberships).values({companyId,principalType:"user",principalId:next,membershipRole:"member"});
    const caps=["seat-model-v1","platform-model-required-v1"];
    expect(await modelReadinessError(db,agent,caps)).toContain("模型未配置");
    await api.put(url).send(input).expect(200);
    expect(await modelReadinessError(db,agent,caps)).toBeUndefined();
    expect(await modelReadinessError(db,agent,[])).toContain("更新接入桥");
    await api.post(url+"/check").send({expectedRevision:1}).expect(200);
    await api.patch(url.replace(/model$/,"owner")).set("admin","1").send({userId:next}).expect(200);
    await api.get(url).expect(403);
    expect((await api.get(url).set("admin","1")).body).toMatchObject({revision:2,mode:"local",hasKey:false,checkStatus:"none"});
    expect(await modelCheckOrder(db,agent)).toBeUndefined();
    expect(await modelForBridge(db,agent,1)).toBeUndefined();
    await api.put(url).set("admin","1").send({...input,expectedRevision:1}).expect(409);
  });
  it("refreshes admission on heartbeat, save, invalid material and local reset",async()=>{
    const {api,url,agent}=await fixture(true);
    const beat=()=>api.post("/agents/"+agent.id+"/dsp7-seat-heartbeat").set("client","1").send({
      seat_id:agent.id,machine_id:machineId,machine_fingerprint:fingerprint,
      capabilities:["seat-model-v1","platform-model-required-v1"],state:"idle",revision:1,activeTaskId:null,runId:null,
      checkedAt:new Date().toISOString(),checks:[],alerts:[],tasks:[],autoPermit:null,
    }).expect(200);
    const admission=async()=>{
      const [row]=await db.select().from(agents).where(eq(agents.id,agent.id));
      return (row.adapterConfig.dsp7SeatPresence as {modelError?:string}).modelError;
    };
    await beat();
    expect(await admission()).toContain("模型未配置");
    await api.put(url).send(input).expect(200);
    expect(await admission()).toBeUndefined();
    const old = await readModel(db,agent);
    await db.update(instanceSettings).set({general:{...old,material:{}}}).where(eq(instanceSettings.singletonKey,`seat-model:${companyId}:${agent.id}`));
    await beat();
    expect(await admission()).toContain("凭据");
    await api.put(url).send({mode:"local",expectedRevision:1}).expect(200);
    expect(await admission()).toContain("模型未配置");
  });
  it("blocks legacy clients, embedded credentials and unsupported DeepSeek options",async()=>{
    const a=await fixture(true), b=await fixture(false,true);
    for(const change of [{baseUrl:"https://name:secret@relay.example"},{baseUrl:"https://relay.example/?key=secret"},
      {baseUrl:"https://relay.example/v1/messages/"},{auth:"bearer"},{effort:"low"},{apiKey:undefined}])
      await a.api.put(a.url).send({...input,...change}).expect(400);
    await b.api.put(b.url).send(input).expect(409);
  });
});
