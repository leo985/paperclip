// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { RegisteredSeat } from "@/api/dsp7-seats";
import { SeatDevicePanel } from "./SeatDevicePanel";

vi.mock("./SeatClientUpgrade", () => ({ SeatClientUpgrade: () => null }));
vi.mock("./SeatClaudeLaunchSettings", () => ({ SeatClaudeLaunchSettings: () => null }));
vi.mock("./HarnessCapabilities", () => ({ HarnessCapabilities: () => null }));

it("starts a consultation from an online seat and displays the final advice beside its receipts", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const el = document.createElement("div");
  const root = createRoot(el);
  const onDiagnose = vi.fn();
  const seat = {online:true, canConfigure:true, presence:{capabilities:["seat-ai-doctor-v1"],checks:[]}} as unknown as RegisteredSeat;
  const render = (value:RegisteredSeat) => act(async () => root.render(<SeatDevicePanel seat={value} companyId="company" active busy={false} onDiagnose={onDiagnose} onCheck={vi.fn()} onRefresh={vi.fn()}/>));
  const button = () => [...el.querySelectorAll("button")].find(b=>["发起 AI 诊断","正在诊断"].includes(b.textContent ?? ""))!;
  try {
    await render(seat);
    button().click();
    expect(onDiagnose).toHaveBeenCalledOnce();
    await render({...seat,aiDiagnosis:{phase:"pending",updatedAt:1,note:"等待回执",steps:[]}});
    expect(button().textContent).toBe("正在诊断");
    expect(button().disabled).toBe(true);
    await render({...seat,aiDiagnosis:{phase:"advice",updatedAt:2,note:"观察结果：配置已核对。建议下一步：1）核对登录任务；2）重新检查。",steps:[{id:"step",action:"inspect_service",reason:"核对服务",result:{outcome:"observed",enabled:false}}]}});
    expect([...el.querySelectorAll("ol li")].map(li=>li.textContent)).toEqual(["核对登录任务","重新检查。"]);
    expect(el.textContent).toContain("有异常");
    expect(button().disabled).toBe(false);
    expect(el.textContent).toContain("启用：否");
    await render({...seat,aiDiagnosis:{phase:"thinking",updatedAt:2,note:"分析中",steps:[]}});
    expect(button().textContent).toBe("正在诊断");
    await render({...seat,aiDiagnosis:{phase:"advice",updatedAt:3,note:"当前设备在线",nextSteps:["核对登记目录","复查后续心跳"],steps:[
      {id:"cfg",action:"inspect_configuration",reason:"检查",result:{outcome:"observed",failedChecks:[]}},
      {id:"hb",action:"inspect_heartbeat",reason:"检查",result:{outcome:"observed",failureAt:"2026-11-25T08:57:15Z"}},
      {id:"running",action:"inspect_service",reason:"核验",result:{outcome:"observed",enabled:true,running:true,lastResult:267009}},
      {id:"svc",action:"inspect_service",reason:"检查",result:{outcome:"unavailable"}},
    ]}});
    const panel = el.querySelector('section[aria-label="AI 故障诊断"]')!;
    expect([...panel.querySelectorAll("ul li")].map(li=>li.textContent)).toEqual([
      expect.stringContaining("✓ 通过"), expect.stringContaining("恢复待确认"), expect.stringMatching(/✓ 运行正常.*计划任务正在运行（0x41301）/), expect.stringContaining("无法核验"),
    ]);
    expect([...panel.querySelectorAll("ol li")].map(li=>li.textContent)).toEqual(["核对登记目录","复查后续心跳"]);
    const heartbeat = {phase:"advice" as const,updatedAt:3,note:"问诊完成",steps:[{id:"hb",action:"inspect_heartbeat",reason:"检查",result:{outcome:"observed",failureAt:"2026-11-25T09:20:41Z"}}]};
    for (const [online,lastSeenAt,expected] of [
      [true,"2026-11-25T09:26:08Z","✓ 心跳已恢复"],
      [true,"2026-11-25T09:19:59Z","恢复待确认"],
      [false,"2026-11-25T09:26:08Z","恢复待确认"],
    ] as const) {
      await render({...seat,online,presence:{...seat.presence!,lastSeenAt},aiDiagnosis:heartbeat});
      expect(panel.querySelector("ul li")?.textContent).toContain(expected);
      expect(panel.textContent).toContain("上次失败");
    }
    const seen = "2026-11-25T09:30:00Z";
    const warn = {id:"harness_auto_registration",label:"Harness 自动登记",message:"也可运行 harness capability register 显式登记。",status:"warn" as const};
    for (const [checks, expiry, expected] of [
      [[warn], Date.parse(seen)+120000, 1],
      [[], Date.parse(seen)+90000, 1],
      [[warn], Date.parse(seen)+120000, 1],
      [[{...warn,status:"pass" as const}], Date.parse(seen)+90000, 0],
      [[], Date.parse(seen), 0],
    ] as const) {
      await render({...seat,presence:{...seat.presence!,lastSeenAt:seen,registrationWarningUntil:expiry,checks:[...checks]},aiDiagnosis:heartbeat});
      expect([...panel.querySelectorAll("ul li")].filter(li=>li.textContent?.includes("Harness 自动登记"))).toHaveLength(expected);
      expect(el.textContent).toContain("诊断结果 · "+expected+" 项需查看");
      if (expected) {
        expect(panel.textContent).toContain("生成选目录命令");
        expect(panel.textContent).not.toContain("运行 harness capability register 显式登记");
      }
    }
    await render({...seat,online:false});
    expect(button().disabled).toBe(true);
    const field = el.querySelector("textarea")!;
    const question = "上一次为什么自动掉线？";
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, question);
      field.dispatchEvent(new Event("input", {bubbles:true}));
    });
    expect(button().disabled).toBe(false);
    button().click();
    expect(onDiagnose).toHaveBeenLastCalledWith(question);
    const cutoff = el.querySelector<HTMLInputElement>("input[type=datetime-local]")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(cutoff, "2026-01-01T12:30");
      cutoff.dispatchEvent(new Event("input", {bubbles:true}));
    });
    button().click();
    expect(onDiagnose).toHaveBeenLastCalledWith(question, new Date("2026-01-01T12:30").toISOString());
  } finally { await act(async ()=>root.unmount()); }
});
