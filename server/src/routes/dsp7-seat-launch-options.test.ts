import * as doctorModel from "../services/seat-doctor-model.js";
import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { doctorOrder, planDoctor, readDoctor } from "../services/seat-ai-doctor.js";
import type { Db, agents } from "@paperclipai/db";
import { dsp7SeatControlRoutes } from "./dsp7-seat-control.js";
import { errorHandler } from "../middleware/error-handler.js";

const companyId = "c7bcc01e-0741-4dca-8ff6-825e25f706da";
const id = "a8661763-c814-4116-bee6-70ef4025e727";
const machineId = "bc4998cb-b33f-43d1-8fb7-52e397b7dfab";
function fixture({ userId = "owner", type = "board", company = companyId, capability = true, changedOwner = false } = {}) {
  const agent = { id, companyId, adapterConfig: { dsp7WebJiraIntake: true, dsp7Seat: { ownerUserId: "owner", machineId, machineFingerprint: "a".repeat(64) }, dsp7SeatPresence: { capabilities: capability ? ["seat-launch-options-v1"] : [] } } };
  const events: any[] = []; let locked = false;
  const db = {
    select: () => {
      const chain: any = { from: () => chain, where: () => chain, for: () => { locked = true; return chain; }, then: (ok: any) => Promise.resolve([{ ...agent, adapterConfig: { ...agent.adapterConfig, dsp7Seat: { ...agent.adapterConfig.dsp7Seat, ownerUserId: locked && changedOwner ? "new-owner" : "owner" } } }]).then(ok) }; return chain;
    },
    update: () => ({ set: (value: any) => ({ where: async () => Object.assign(agent, value) }) }),
    insert: () => ({ values: async (value: any) => { events.push(value); } }),
    transaction: async (fn: any) => fn(db),
  };
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = { type, userId, source: type === "agent" ? "agent_key" : "session", agentId: id, companyId: company, companyIds: [company], memberships: [{ companyId: company, status: "active", membershipRole: "operator" }] } as typeof req.actor; next();
  });
  app.use(dsp7SeatControlRoutes(db as unknown as Db)); app.use(errorHandler);
  return { app, agent, events, db, asAgent:()=>{type="agent";} };
}
const url = `/companies/${companyId}/dsp7-seats/${id}/launch-options`;
describe("seat launch configuration routes", () => {
  it("persists only a separate seat setting with revision and audit", async () => {
    const { app, agent, events } = fixture();
    const saved = await request(app).put(url).send({ extraArgs: ["--dangerously-skip-permissions"] });
    expect(saved.status).toBe(200); expect(saved.body).toEqual({ configured: true, extraArgs: ["--dangerously-skip-permissions"], revision: 1 });
    expect(agent.adapterConfig.dsp7Seat.ownerUserId).toBe("owner");
    expect(events[0].action).toBe("dsp7.seat.launch_options.updated");
    expect((await request(app).put(url).send({ extraArgs: [] })).body.revision).toBe(2);
  });
  it("enforces company and owner authorization including a change under the row lock", async () => {
    for (const options of [{ userId: "other" }, { company: "other-company" }, { changedOwner: true }]) {
      const { app, events } = fixture(options);
      expect((await request(app).put(url).send({ extraArgs: [] })).status).toBe(403);
      expect(events).toEqual([]);
    }
  });
  it("rejects old clients and reserved protocol arguments", async () => {
    expect((await request(fixture({ capability: false }).app).put(url).send({ extraArgs: [] })).status).toBe(409);
    expect((await request(fixture().app).put(url).send({ extraArgs: ["--session-id", "foreign"] })).status).toBe(400);
  });
  it("resolves settings only for the registered machine", async () => {
    const { app } = fixture({ type: "agent" });
    const body = { seat_id: id, machine_id: machineId, machine_fingerprint: "a".repeat(64) };
    const path = `/agents/${id}/dsp7-seat-launch-options`;
    expect((await request(app).post(path).send(body)).body).toEqual({ configured: false, extraArgs: [], revision: 0 });
    expect((await request(app).post(path).send({ ...body, machine_fingerprint: "b".repeat(64) })).status).toBe(403);
    expect((await request(fixture().app).post(path).send(body)).status).toBe(403);
  });
});

it("starts a read-only consultation from the board, consumes two machine receipts and persists the model advice",async()=>{
  const f=fixture();
  const online={state:"idle",checks:[],lastSeenAt:new Date().toISOString(),capabilities:["seat-ai-doctor-v1"]};
  Object.assign(f.agent.adapterConfig,{dsp7SeatPresence:online});
  const start=`/companies/${companyId}/dsp7-seats/${id}/ai-diagnosis`;
  const body={requestId:crypto.randomUUID()};
  expect((await request(f.app).post(start).send(body)).status).toBe(202);
  expect((await request(f.app).post(start).send({requestId:crypto.randomUUID()})).body.steps).toHaveLength(1);
  expect(f.events).toHaveLength(1);
  const seat=f.agent as unknown as typeof agents.$inferSelect;
  const fetcher=vi.fn()
    .mockResolvedValueOnce(Response.json({choices:[{message:{content:JSON.stringify({action:"inspect_service",reason:"核验服务",recommendation:"仍需确认服务状态"})}}]}))
    .mockResolvedValueOnce(Response.json({choices:[{message:{content:JSON.stringify({action:"conclude",reason:"已取证",recommendation:"登录服务正在运行。"})}}]}));
  vi.spyOn(doctorModel, "doctorConnection").mockResolvedValue({ endpoint: "http://fixture.test", model: "fixture" });
  f.asAgent();
  vi.stubGlobal("fetch",fetcher);
  vi.stubEnv("PAPERCLIP_SEAT_DOCTOR_ENDPOINT","http://fixture.test");
  vi.stubEnv("PAPERCLIP_SEAT_DOCTOR_MODEL","fixture");
  try {
    for (const [action,result] of [["inspect_configuration",{outcome:"observed",failedChecks:["autostart"]}],["inspect_service",{outcome:"observed",enabled:true,running:true,lastResult:267009}]] as const) {
      const order=doctorOrder(readDoctor(seat))!;
      expect(order.action).toBe(action);
      const sent=await request(f.app).post(`/agents/${id}/dsp7-seat-doctor-result`).send({seat_id:id,machine_id:machineId,machine_fingerprint:"a".repeat(64),id:order.id,result});
      expect(sent.status).toBe(204);
      await vi.waitFor(() => expect(readDoctor(seat)?.phase).toBe(action === "inspect_configuration" ? "pending" : "advice"));
    }
    expect(readDoctor(seat)).toMatchObject({phase:"advice",active:false,note:"登录服务正在运行。"});
    expect(fetcher.mock.calls[1][1].body).toContain("SCHED_S_TASK_RUNNING");
    expect(planDoctor(readDoctor(seat),online,undefined,false,Date.now())?.facts).toBeUndefined();
  } finally { vi.restoreAllMocks();vi.unstubAllEnvs();vi.unstubAllGlobals(); }
});
it("rejects unauthorized, offline and unsupported manual diagnosis requests",async()=>{
  const start=`/companies/${companyId}/dsp7-seats/${id}/ai-diagnosis`;
  for (const [opts,online,code] of [[{userId:"other"},true,403],[{},false,409],[{},true,409]] as const) {
    const f=fixture(opts);
    if (online) Object.assign(f.agent.adapterConfig.dsp7SeatPresence,{lastSeenAt:new Date().toISOString()});
    expect((await request(f.app).post(start).send({requestId:crypto.randomUUID()})).status).toBe(code);
    expect(f.events).toHaveLength(0);
  }
});
