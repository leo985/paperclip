import { afterEach, expect, it, vi } from "vitest";
import {
  applyDecision,
  askDoctor,
  doctorOrder,
  doctorReceipt,
  planDoctor,
  registrationWarningUntil,
} from "./seat-ai-doctor.js";

const presence = {
  state: "idle",
  capabilities: ["seat-ai-doctor-v1"],
  checks: [{ id: "autostart", status: "warn", message: "SECRET" }],
};
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
it("feeds a real client receipt into the next model request and requires a healthy heartbeat for resolution", async () => {
  vi.stubEnv("PAPERCLIP_SEAT_DOCTOR_MODEL", "fixture");
  vi.stubEnv(
    "PAPERCLIP_SEAT_DOCTOR_ENDPOINT",
    "http://fixture.test/v1/chat/completions",
  );
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({
        choices: [
          {
            message: {
              content: JSON.stringify({
                action: "inspect_service",
                reason: "核对登录服务",
              }),
            },
          },
        ],
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        choices: [
          {
            message: {
              content: JSON.stringify({
                action: "manual",
                reason: "任务已禁用，请原用户核对",
              }),
            },
          },
        ],
      }),
    );
  vi.stubGlobal("fetch", fetcher);
  const first = planDoctor(undefined, presence, undefined, false, 1000)!;
  expect(
    planDoctor(first.session, presence, undefined, false, 2000),
  ).toBeUndefined();
  const planned = applyDecision(
    first.session,
    await askDoctor(first.facts!, []),
  );
  const receipt = doctorReceipt.parse({
    id: doctorOrder(planned)!.id,
    result: { outcome: "observed", enabled: false, running: false },
  });
  const steps = planned.steps.map((step) => ({
    ...step,
    result: receipt.result,
  }));
  const second = planDoctor(
    { ...planned, phase: "thinking", steps },
    presence,
    undefined,
    false,
    3000,
  )!;
  const next = applyDecision(
    second.session,
    await askDoctor(second.facts!, second.session.steps),
  );
  expect(next.phase).toBe("manual");
  expect(doctorOrder(next)).toBeUndefined();
  expect(fetcher.mock.calls[1][1].body).toContain("running");
  expect(fetcher.mock.calls[0][1].body).not.toContain("SECRET");
  expect(
    planDoctor(next, { ...presence, checks: [] }, undefined, false, 4000)
      ?.session.phase,
  ).toBe("resolved");
});
it("rejects arbitrary operations and unstructured receipts, skips old and healthy clients", async () => {
  vi.stubEnv("PAPERCLIP_SEAT_DOCTOR_MODEL", "fixture");
  vi.stubEnv("PAPERCLIP_SEAT_DOCTOR_ENDPOINT", "http://fixture.test");
  vi.stubGlobal("fetch", async () =>
    Response.json({
      choices: [{ message: { content: '{"action":"shell","reason":"run"}' } }],
    }),
  );
  const plan = planDoctor(undefined, presence, undefined, false, 1)!;
  await expect(askDoctor(plan.facts!, [])).rejects.toThrow();
  expect(
    doctorReceipt.safeParse({
      id: plan.session.id,
      result: { outcome: "observed", stdout: "private" },
    }).success,
  ).toBe(false);
  expect(
    planDoctor(
      undefined,
      { ...presence, capabilities: [] },
      undefined,
      false,
      1,
    ),
  ).toBeUndefined();
  expect(
    planDoctor(undefined, { ...presence, checks: [] }, undefined, false, 1),
  ).toBeUndefined();
});
it("does not mark a failed upgrade repaired just because the seat is online", () => {
  const upgrade = {
    status: "failed" as const,
    targetSha256: "b".repeat(64),
    requestId: "upgrade",
    requestedAt: "",
    expiresAt: "",
    requestedBy: "owner",
    updatedAt: "",
    message: "",
  };
  const online = { ...presence, checks: [], bridgeVersion: "a".repeat(64) };
  const first = planDoctor(undefined, online, upgrade, false, 1000)!;
  expect(first.facts?.upgrade?.status).toBe("failed");
  const pending = applyDecision(first.session, {
    action: "inspect_service",
    reason: "核对任务状态",
  });
  expect(planDoctor(pending, online, upgrade, false, 2000)).toBeUndefined();
  expect(
    planDoctor(pending, online, undefined, false, 3000)?.session.phase,
  ).toBe("manual");
  expect(
    planDoctor(
      pending,
      { ...online, bridgeVersion: upgrade.targetSha256 },
      upgrade,
      false,
      3000,
    )?.session.phase,
  ).toBe("resolved");
});
it("deduplicates actions and waits for a heartbeat diagnostic receipt after reconnect", () => {
  const online = { ...presence, checks: [] };
  const first = planDoctor(undefined, online, undefined, true, 1000)!;
  const action = {
    action: "inspect_heartbeat" as const,
    reason: "核对最近一次失败",
  };
  expect(first.facts?.heartbeatGap).toBe(true);
  const pending = applyDecision(first.session, action);
  expect(planDoctor(pending, online, undefined, false, 2000)).toBeUndefined();
  expect(applyDecision(pending, action).phase).toBe("manual");
});

it("accepts a single fenced JSON reply and still rejects mixed text or disallowed actions", async () => {
  const facts=planDoctor(undefined,presence,undefined,false,1000)!.facts!;
  vi.stubEnv("PAPERCLIP_SEAT_DOCTOR_MODEL","fixture");
  vi.stubEnv("PAPERCLIP_SEAT_DOCTOR_ENDPOINT","http://fixture.test");
  const decision={action:"inspect_service",reason:"检查服务"};
  const reply=(content:string)=>Response.json({choices:[{finish_reason:"stop",message:{content}}]});
  const fenced=(value:unknown)=>"```json\r\n"+JSON.stringify(value)+"\r\n```";
  vi.stubGlobal("fetch",vi.fn().mockResolvedValueOnce(reply(fenced(decision))).mockResolvedValueOnce(reply("附加文本\n"+fenced(decision))).mockResolvedValueOnce(reply(fenced({...decision,action:"shell"}))).mockResolvedValueOnce(new Response(null,{status:429})));
  await expect(askDoctor(facts,[])).resolves.toEqual(decision);
  await expect(askDoctor(facts,[])).rejects.toThrow("JSON");
  await expect(askDoctor(facts,[])).rejects.toThrow();
  await expect(askDoctor(facts,[])).rejects.toThrow("429");
});

it("asks GLM for a direct decision and retries only a truncated reply with more output space",async()=>{
  const facts=planDoctor(undefined,presence,undefined,false,1000)!.facts!;
  const cutoff=()=>Response.json({choices:[{finish_reason:"length",message:{content:"{"}}]});
  const good={action:"inspect_service",reason:"检查服务"};
  const fetcher=vi.fn().mockResolvedValueOnce(cutoff()).mockResolvedValueOnce(Response.json({choices:[{finish_reason:"stop",message:{content:JSON.stringify(good)}}]})).mockResolvedValueOnce(cutoff()).mockResolvedValueOnce(cutoff());
  vi.stubGlobal("fetch",fetcher);
  const connection={model:"glm-5.4",endpoint:"http://fixture.test"};
  await expect(askDoctor(facts,[],connection)).resolves.toEqual(good);
  expect(fetcher.mock.calls.map(c=>JSON.parse(c[1].body).max_tokens)).toEqual([2048,4096]);
  expect(JSON.parse(fetcher.mock.calls[0][1].body).thinking).toEqual({type:"disabled"});
  await expect(askDoctor(facts,[],connection)).rejects.toThrow("连续两次");
  expect(fetcher).toHaveBeenCalledTimes(4);
});

it("delivers the same pending order across the two registration heartbeat phases", () => {
  const base = { ...presence, bridgeVersion: "v1", checks: [] };
  const warning = { id: "harness_auto_registration", status: "warn" };
  const supplement = { ...base, checks: [warning] };
  const until = registrationWarningUntil(undefined, supplement, 1000)!;
  const stored = { ...supplement, registrationWarningUntil: until };
  const session = planDoctor(undefined, supplement, undefined, false, 1000, until)!.session;
  const pending = applyDecision(session, { action: "inspect_service", reason: "检查服务" });
  for (const report of [base, supplement]) {
    const expiry = registrationWarningUntil(stored, report, 31_000);
    const next = planDoctor(pending, report, undefined, false, 31_000, expiry);
    expect(next).toBeUndefined();
    expect(doctorOrder(next?.session ?? pending)?.id).toBe(pending.steps[0].id);
  }
  const receipt = { outcome: "observed" as const };
  const received = { ...pending, phase: "thinking" as const, steps: [{ ...pending.steps[0], result: receipt }] };
  const resumed = planDoctor(received, base, undefined, false, 32_000, until)!;
  expect(resumed.session.id).toBe(session.id);
  expect(resumed.facts?.checks).toEqual([warning]);
  const advice = { ...resumed.session, requested: true, active: false, phase: "advice" as const };
  expect(planDoctor(advice, base, undefined, false, 33_000, until)).toBeUndefined();
  expect(planDoctor(advice, supplement, undefined, false, 33_001, until)).toBeUndefined();
  expect(registrationWarningUntil(stored, base, until + 1)).toBeUndefined();
  expect(planDoctor(received, base, undefined, false, until + 1)?.session.phase).toBe("resolved");
  expect(registrationWarningUntil(stored, { ...base, bridgeVersion: "v2" }, 2000)).toBeUndefined();
  expect(registrationWarningUntil(stored, { ...base, checks: [{ ...warning, status: "pass" }] }, 2000)).toBeUndefined();
});

it("claims each device reply once and protects its analysis against a concurrent heartbeat", async () => {
  const { claimDoctorReceipt, newConsultation } = await import("./seat-ai-doctor.js");
  const pending = newConsultation("consult", Date.now());
  const receipt = { id: pending.steps[0].id, result: { outcome: "observed" as const, failedChecks: [] } };
  const claimed = claimDoctorReceipt(pending, receipt)!;
  expect(claimed.phase).toBe("thinking");
  expect(claimed.claim).toBeTruthy();
  expect(claimed.steps[0].result).toEqual(receipt.result);
  expect(claimDoctorReceipt(claimed, receipt)).toBeUndefined();
  expect(planDoctor({ ...claimed, requested: false }, { ...presence, checks: [] }, undefined, false, Date.now())).toBeUndefined();
});

it("shows a timed-out order even when the seat sends no further heartbeats", async () => {
  const { readDoctor, newConsultation } = await import("./seat-ai-doctor.js");
  const session = newConsultation("consult", Date.now() - 301000);
  const seat = { adapterConfig: { dsp7SeatAiDoctor: session } } as Parameters<typeof readDoctor>[0];
  const expired = readDoctor(seat);
  expect(expired).toMatchObject({ active: false, phase: "manual" });
  expect(doctorOrder(expired)).toBeUndefined();
});

it("delivers different source queries in one consultation and gates older seats", async () => {
  const { newConsultation, consultationResult, claimDoctorReceipt } = await import("./seat-ai-doctor.js");
  const s = newConsultation("fixture", Date.now(), "检查退出原因");
  const answer = {action:"query_source" as const, query:{kind:"catalog" as const}, reason:"获取目录", recommendation:"证据不足"};
  expect(consultationResult(s, answer).endedBecause).toContain("数据源不可用");
  expect(consultationResult(s, answer, true, false).endedBecause).toContain("原电脑");
  expect(doctorOrder(consultationResult(s, answer))).toBeUndefined();
  const pending = consultationResult(s, answer, true);
  const order = doctorOrder(pending)!;
  expect(order.query).toEqual(answer.query);
  const after = claimDoctorReceipt(pending, doctorReceipt.parse({id:order.id, result:{outcome:"observed",feeds:["new-app"]}}))!;
  const query = {kind:"feed" as const, name:"new-app", start:"2026-11-26T02:53:00Z",end:"2026-11-26T02:55:00Z"};
  const next = consultationResult(after,{...answer,query},true);
  expect(doctorOrder(next)?.query).toEqual(query);
  expect(consultationResult(next,{...answer,query},true).endedBecause).toContain("未重复");
  expect(consultationResult({...next,steps:[...next.steps,...next.steps]},answer,true).endedBecause).toContain("四次");
  expect(doctorOrder(consultationResult(next,{...answer,query},true))).toBeUndefined();
});

it("preserves the Mac source name, time window and crash evidence through the consultation", async () => {
  const { newConsultation, consultationResult, claimDoctorReceipt } = await import("./seat-ai-doctor.js");
  const session = newConsultation("fixture", Date.now(), "为什么 Terminal 退出？");
  const query = {kind:"mac_crash" as const, name:"Terminal", start:"2026-11-26T02:53:00Z", end:"2026-11-26T02:55:00Z"};
  const pending = consultationResult(session,{action:"query_source",query,reason:"检查终端崩溃报告",recommendation:"待取证"},true);
  const order = doctorOrder(pending)!;
  expect(order.query).toEqual(query);
  const event = {at:"2026-11-26T10:53:56+08:00",code:"EXC_CRASH",application:"Terminal"};
  const next = claimDoctorReceipt(pending,doctorReceipt.parse({id:order.id,result:{outcome:"observed",events:[event]}}));
  expect(next?.steps[0].result?.events).toEqual([event]);
});
