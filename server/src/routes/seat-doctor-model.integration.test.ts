import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { companies, instanceSettings, createDb, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { secretService } from "../services/secrets.js";
import { doctorConnection } from "../services/seat-doctor-model.js";
import { dsp7SeatControlRoutes } from "./dsp7-seat-control.js";
import { errorHandler } from "../middleware/error-handler.js";

const supported=(await getEmbeddedPostgresTestSupport()).supported;
(supported ? describe : describe.skip)("instance seat doctor model",()=>{
  let db:Db,database:Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>,directory:string;
  beforeAll(async()=>{
    directory=await mkdtemp(path.join(os.tmpdir(),"doctor-model-"));
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY_FILE",path.join(directory,"key"));
    database=await startEmbeddedPostgresTestDatabase("seat-doctor-");
    db=createDb(database.connectionString);
  },60000);
  afterAll(async()=>{await database?.cleanup();if(directory)await rm(directory,{recursive:true,force:true});vi.unstubAllEnvs();});
  it("persists a shared instance connection, validates its protocol and protects the key across edits",async()=>{
    const id=randomUUID(),key="fixture-"+randomUUID(),base="/instance/settings/seat-doctor-model";
    await db.insert(companies).values({id,name:"Fixture",issuePrefix:"M"+id.slice(0,6)});
    const app=express();app.use(express.json());app.use((req,_res,next)=>{req.actor={type:"board",source:"session",userId:"tester",companyIds:[id],isInstanceAdmin:req.headers.admin==="yes"};next();});
    app.use(dsp7SeatControlRoutes(db));app.use(errorHandler);
    const input={endpoint:"https://model.example/v1/chat/completions",model:"fixture",apiKey:key,revision:0};
    expect((await request(app).put(base).send(input)).status).toBe(403);
    expect((await request(app).get(base)).status).toBe(403);
    expect((await request(app).post(base+"/check")).status).toBe(403);
    const legacySecret = await secretService(db).create(id,{name:"legacy",provider:"local_encrypted",value:key},{userId:"tester"});
    await db.insert(instanceSettings).values({singletonKey:"seat-doctor:"+id,general:{endpoint:input.endpoint,model:input.model,secretId:legacySecret.id,revision:1}});
    expect((await request(app).get(base).set("admin","yes")).body).toEqual({endpoint:input.endpoint,model:"fixture",hasKey:true,revision:1});
    expect((await doctorConnection(db)).token).toBe(key);
    const saved=await request(app).put(base).set("admin","yes").send({...input,revision:1});
    expect(saved.status).toBe(200);
    expect((await request(app).put(base).set("admin","yes").send({...input,revision:1})).status).toBe(409);
    expect(saved.body).toEqual({endpoint:input.endpoint,model:"fixture",hasKey:true,revision:2});
    expect((await request(app).get(base).set("admin","yes")).body).toEqual(saved.body);
    expect((await doctorConnection(db)).token).toBe(key);
    expect((await request(app).get("/companies/"+id+"/dsp7-seat-doctor-model").set("admin","yes")).status).toBe(404);
    expect((await request(app).put(base).set("admin","yes").send({...input,revision:2,endpoint:"https://new.example/ai",apiKey:""})).status).toBe(400);
    const fetcher=vi.fn(async()=>Response.json({choices:[{message:{content:JSON.stringify({action:"conclude",reason:"已核验",recommendation:"可开始问诊"})}}]}));
    vi.stubGlobal("fetch",fetcher);
    try { expect((await request(app).post(base+"/check").set("admin","yes")).body.ok).toBe(true);expect(fetcher).toHaveBeenCalledOnce(); } finally {vi.unstubAllGlobals();}
    expect((await request(app).put(base).set("admin","yes").send({...input,clearKey:true,apiKey:"",revision:2})).body.hasKey).toBe(false);
  });
});
