// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import type { ManagedContent, ManagedSession, ManagedSessionDetail } from "@paperclipai/shared";
import { activityApi, type RunForIssue } from "@/api/activity";
import { queryKeys } from "@/lib/queryKeys";
import { managedSessionsApi } from "@/api/managed-sessions";
import { ManagedSessionDisclosure, ManagedSessionPanel } from "@/components/ManagedSessionPanel";
import { TaskDetailLayout } from "./TaskDetailLayout";
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const sessions: ManagedSession[] = ["new", "old"].map((id) => ({
  id,
  companyId: "company",
  taskId: "task",
  seatId: "seat",
  runId: "run-" + id,
  nativeSessionId: id,
  ownerUserId: "owner",
  startedAt: "2026-11-11T01:00:00Z",
  lastReceivedAt: "2026-11-11T02:00:00Z",
  endedAt: "2026-11-11T02:00:00Z",
  coverage: "from_start",
  syncState: "collecting",
  collectionPaused: false,
  uploadPaused: false,
  deletedAt: null,
  finalizedAt: null,
  lastObservation: {},
}));
let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  vi.restoreAllMocks();
  sessionStorage.clear();
});
async function mount(split = true, runId?: string, content?: ReactNode, list = sessions) {
  vi.spyOn(activityApi, "runsForIssue").mockResolvedValue([]);
  vi.spyOn(managedSessionsApi, "list").mockResolvedValue(list);
  vi.spyOn(managedSessionsApi, "detail").mockImplementation(
    async (_c, id): Promise<ManagedSessionDetail> => ({
      session: list.find((s) => s.id === id)!,
      health: id === "old" ? "disconnected" : "normal",
      streams: [{ streamId: "main", ackSequence: 1 }],
      quality: id === "old" ? {
        observedAt: "2026-11-12T02:00:00Z",
        windowDays: 7,
        defects: [{ key: "DSP-123", severity: "Major", createdAt: "2026-11-12T01:00:00Z" }],
        source: "jira",
      } : null,
      timing: {
        elapsedMs: id === "old" ? 60000 : 45000,
        executingMs: 20000,
        waitingMs: 10000,
        unknownMs: id === "old" ? 30000 : 15000,
        coverage: id === "old" ? 0.5 : 2 / 3,
        state: "ended",
        since: null,
      },
      phases: [
        {
          id: "phase-" + id,
          eventType: "phase",
          occurredAt: "2026-11-11T01:00:00Z",
          observedAt: "2026-11-11T02:00:00Z",
          payload: {
            phase: "实际阶段-" + id,
            status: "observed",
            flowVersion: "native-v2",
            evidence: id === "old" ? [{ script: "verify-design", scriptSha256: "f".repeat(64), exitCode: 0 }] : [],
          },
        },
      ],
    }),
  );
  vi.spyOn(managedSessionsApi, "messages").mockResolvedValue({
    items: [],
    next: null,
  });
  const control = vi
    .spyOn(managedSessionsApi, "control")
    .mockResolvedValue({ ok: true });
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node),
    cache = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
  const render = (override?: ReactNode) => act(async () =>
    root.render(
      <QueryClientProvider client={cache}>
        {override ?? (split ? (
          <TaskDetailLayout
            overview="任务"
            actions="操作"
            progress={
              <ManagedSessionPanel
                companyId="company"
                taskId="task"
                view="progress"
              />
            }
            deliverables="成果"
            records={
              <ManagedSessionPanel
                companyId="company"
                taskId="task"
                view="records"
              />
            }
          />
        ) : (
          <ManagedSessionPanel companyId="company" taskId="task" runId={runId} view={runId ? "records" : "all"} />
        ))}
      </QueryClientProvider>,
    ),
  );
  await render(content);
  for (let i = 0; i < 3; i++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
  cleanup = async () => {
    await act(async () => root.unmount());
    cache.clear();
    node.remove();
  };
  return { node, control, render, cache };
}
it("keeps progress and records on the same selected session, with actual reported phases", async () => {
  const { node, control } = await mount();
  const progress = node.querySelector('[aria-label="执行进度与门禁"]')!;
  const records = node.querySelector('[aria-label="会话与执行记录"]')!;
  expect(progress.textContent).toContain("实际阶段-new");
  expect(progress.textContent).toContain("已观察");
  expect(records.querySelector('[aria-label="会话记录范围"]')).not.toBeNull();
  expect(managedSessionsApi.messages).toHaveBeenCalledWith("company", "new", 0, "conversation");
  const selector = records.querySelector(
    'select[aria-label="选择受管会话"]',
  ) as HTMLSelectElement;
  await act(async () => {
    selector.value = "old";
    selector.dispatchEvent(new Event("change", { bubbles: true }));
  });
  for (let i = 0; i < 2; i++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
  expect(
    (
      progress.querySelector(
        'select[aria-label="选择执行进度会话"]',
      ) as HTMLSelectElement
    ).value,
  ).toBe("old");
  expect(progress.textContent).toContain("实际阶段-old");
  expect(progress.textContent).not.toContain("实际阶段-new");
  expect(managedSessionsApi.messages).toHaveBeenCalledWith("company", "old", 0, "conversation");
  expect(progress.textContent).not.toContain("采集控制与数据管理");
  expect(records.textContent).toContain("采集控制与数据管理");
  expect(control).not.toHaveBeenCalled();
});
it("preserves the original combined panel and phase-first behavior outside unified details", async () => {
  const { node } = await mount(false);
  expect(node.textContent).toContain("本机会话与 Harness 进度");
  expect(node.textContent).toContain("实际阶段-new");
  expect(node.querySelector('button[aria-pressed="true"]')?.textContent).toBe(
    "执行流程",
  );
  expect(managedSessionsApi.messages).not.toHaveBeenCalled();
});

it("loads records for the opened run even when a different run has the latest session", async () => {
  const { node } = await mount(false, "run-old");
  expect(node.querySelector('select[aria-label="选择受管会话"]')).toBeNull();
  expect(node.textContent).toContain("采集连接中断");
  expect(managedSessionsApi.messages).toHaveBeenCalledExactlyOnceWith("company", "old", 0, "conversation");
});

it("shows the run-specific empty state without loading another run's messages", async () => {
  const { node } = await mount(false, "run-missing");
  expect(node.textContent).toContain("本次运行暂无可查看的本机会话记录。");
  expect(managedSessionsApi.messages).not.toHaveBeenCalled();
});

it("shows terminal fragments together in order and can load earlier logs", async () => {
  const { node } = await mount(false, "run-old");
  const lines = ["启动席位终端\n", "正在检查工作目录\n", "等待目录信任确认\n"];
  const entries: ManagedContent[] = lines.map((line, index) => ({
    id: String(index), streamId: "terminal", contentId: String(index), revision: "r1",
    occurredAt: sessions[1]!.startedAt, sequence: index, complete: true,
    manifest: {
      contentId: String(index), revision: "r1", kind: "terminal", parentStreamId: null,
      messageId: String(index), toolCallId: null, name: null, mime: null, parts: 1,
      bytes: line.length, sha256: "a".repeat(64), redacted: false, sourceTruncated: false,
      unavailableReason: null,
    },
  }));
  vi.mocked(managedSessionsApi.messages).mockImplementation(async (_company, _session, cursor) =>
    cursor ? { items: [entries[0]!], next: null } : { items: [entries[2]!, entries[1]!], next: 12 },
  );
  vi.spyOn(managedSessionsApi, "body").mockImplementation(async (_company, _session, id) => ({
    parts: [{ partIndex: 0, data: lines[Number(id)]! }], next: null, revision: "r1",
  }));
  const button = (label: string) => [...node.querySelectorAll("button")].find(el => el.textContent === label);
  const output = () => node.querySelector('[role="region"][aria-label="终端输出"]');
  await act(async () => button("终端日志")!.click());
  await vi.waitFor(() => expect(output()?.textContent).toBe(lines.slice(1).join("")));
  expect(output()?.querySelector("details")).toBeNull();
  await act(async () => button("加载更早日志")!.click());
  await vi.waitFor(() => expect(output()?.textContent).toBe(lines.join("")));
});

it("shows startup blocking evidence separately from the effective launch parameters", async () => {
  const running: ManagedSession = {
    ...sessions[0]!, endedAt: null,
    lastObservation: {
      queuedBytes: 0, policy: "full-visible-redacted-v1", sourceFiles: 1, queueWarning: false, waitingResume: false,
      startupReason: "directory_trust",
      lastProgress: { at: "2026-11-11T01:01:00Z", kind: "tool_result" },
      launchOptions: { source: "seat", revision: 4, extraArgs: ["--permission-mode", "acceptEdits"] },
    },
  };
  const { node } = await mount(false, running.runId, undefined, [running]);
  const evidence = node.querySelector('[aria-label="本次运行状态"]')!;
  expect(evidence.textContent).toContain("等待目录信任确认");
  expect(evidence.textContent).toContain("工具结果");
  expect(evidence.textContent).toContain("版本 4");
  expect(evidence.textContent).toContain("--permission-mode acceptEdits");
});

it("restores the opened collaboration panel, selected run and tab after leaving the view", async () => {
  const disclosure = <ManagedSessionDisclosure companyId="company" taskId="task" />;
  const { node, render } = await mount(false, undefined, disclosure);
  const trigger = () => node.querySelector<HTMLButtonElement>('[data-slot="collapsible-trigger"]')!;
  const selector = () => node.querySelector<HTMLSelectElement>('select[aria-label="选择受管会话"]')!;
  expect(trigger().getAttribute("aria-expanded")).toBe("false");
  await act(async () => trigger().click());
  await vi.waitFor(() => expect(selector()?.value).toBe("new"));
  await act(async () => {
    selector().value = "old";
    selector().dispatchEvent(new Event("change", { bubbles: true }));
  });
  const terminal = () => [...node.querySelectorAll("button")].find(button => button.textContent === "终端日志");
  await vi.waitFor(() => expect(terminal()).toBeDefined());
  await act(async () => terminal()!.click());

  await render(<p>任务详情</p>);
  await render(disclosure);
  expect(trigger().getAttribute("aria-expanded")).toBe("true");
  expect(selector().value).toBe("old");
  expect(terminal()?.getAttribute("aria-pressed")).toBe("true");
  expect(managedSessionsApi.messages).toHaveBeenCalledWith("company", "old", 0, "terminal");

  await act(async () => trigger().click());
  await render(<p>任务详情</p>);
  await render(disclosure);
  expect(trigger().getAttribute("aria-expanded")).toBe("false");
});

it("shows the current run's skill phase and dialogue in a compact execution view", async () => {
  const { node } = await mount(false, undefined, (
    <ManagedSessionPanel companyId="company" taskId="task" view="execution"
      execution={{ runId: "run-old", label: "研发设计", status: "等待人工答复", action: <a href="/delivery">处理待答复</a> }} />
  ));
  const stage = node.querySelector('[aria-labelledby="task-current-phase"]')!;
  const conversation = node.querySelector('[aria-labelledby="task-native-conversation"]')!;
  expect(stage.textContent).toContain("实际阶段-old");
  expect(stage.textContent).toContain("等待人工答复");
  expect(stage.textContent).toContain("已观察");
  expect(stage.textContent).not.toContain("门禁通过");
  expect(stage.textContent).toContain("采集与同步状态 · 采集连接中断");
  expect(stage.querySelector("time")?.dateTime).toBe(sessions[1]!.lastReceivedAt);
  const metrics = stage.querySelector('[aria-label="本轮执行总览"]');
  expect(metrics?.textContent).toContain("本轮总历时1 分 0 秒");
  expect(metrics?.textContent).toContain("Agent 执行20 秒");
  expect(metrics?.textContent).toContain("人工等待10 秒");
  expect(metrics?.textContent).toContain("状态未知30 秒");
  expect(metrics?.textContent).toContain("时间观测覆盖50.0%");
  expect(metrics?.textContent).toContain("关联缺陷1 个");
  const phaseDetails = stage.querySelector("details");
  expect(phaseDetails?.open).toBe(true);
  expect(phaseDetails?.querySelector("summary")?.textContent).toBe("阶段与门禁证据");
  expect(phaseDetails?.querySelector('[aria-label="所选阶段详情"] h4')?.textContent).toBe("实际阶段-old");
  expect(phaseDetails?.textContent).toContain("verify-design");
  expect(stage.textContent).toContain("DSP-123");
  await act(async () => phaseDetails?.querySelector("summary")?.click());
  expect(phaseDetails?.open).toBe(false);
  expect(node.querySelector("select")?.value).toBe("old");
  const phaseTab = node.querySelector<HTMLButtonElement>('[role="tab"][data-state="active"]')!;
  const conversationTab = [...node.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    .find(button => button.textContent === "本机对话")!;
  expect(phaseTab.textContent).toBe("当前阶段");
  expect(stage.closest('[role="tabpanel"]')?.hasAttribute("hidden")).toBe(false);
  expect(conversation.closest('[role="tabpanel"]')?.hasAttribute("hidden")).toBe(true);
  await act(async () => conversationTab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })));
  expect(stage.closest('[role="tabpanel"]')?.hasAttribute("hidden")).toBe(true);
  expect(conversation.closest('[role="tabpanel"]')?.hasAttribute("hidden")).toBe(false);
  await act(async () => phaseTab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })));
  expect(node.querySelector('[aria-labelledby="task-native-conversation"]')).toBe(conversation);
  expect(phaseDetails?.open).toBe(false);
  expect(node.querySelector("select")?.value).toBe("old");
  expect(managedSessionsApi.messages).toHaveBeenCalledExactlyOnceWith("company", "old", 0, "conversation");
  expect(node.textContent).not.toContain("采集控制与数据管理");
});

it("keeps a prior run out of the current phase when the current session has not arrived", async () => {
  const { node } = await mount(false, undefined, (
    <ManagedSessionPanel companyId="company" taskId="task" view="execution"
      execution={{ runId: "run-not-collected", label: "研发设计", status: "等待席位领取" }} />
  ));
  expect(node.textContent).toContain("尚未上报技能阶段");
  expect(node.textContent).toContain("等待席位领取");
  expect(node.textContent).not.toContain("实际阶段-new");
  expect(node.querySelector('[aria-label="本轮执行总览"]')).toBeNull();
  expect(managedSessionsApi.detail).not.toHaveBeenCalled();
  expect(managedSessionsApi.messages).not.toHaveBeenCalled();
  const select = node.querySelector<HTMLSelectElement>('[aria-label="选择受管会话"]')!;
  expect(select.value).toBe("");
  await act(async () => {
    select.value = "old";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await vi.waitFor(() => expect(node.textContent).toContain("实际阶段-old"));
  expect(node.textContent).toContain("所选会话阶段");
  expect(node.querySelector('[aria-label="本轮执行总览"]')?.textContent).toContain("时间观测覆盖50.0%");
});

it("labels each session by its platform run even while local records are still syncing", async () => {
  const list = sessions.map(session => ({ ...session, endedAt: null }));
  const { node, cache } = await mount(false, undefined, undefined, list);
  const options = () => Array.from(node.querySelectorAll('select option'), option => option.textContent);
  expect(options().every(label => label?.includes("运行状态待确认"))).toBe(true);

  const runs = [{ runId: "run-new", status: "running" }, { runId: "run-old", status: "timed_out" }] as RunForIssue[];
  await act(async () => { cache.setQueryData(queryKeys.issues.runs("task"), runs); });
  await vi.waitFor(() => {
    expect(options()[0]).toContain("运行中");
    expect(options()[1]).toContain("运行超时");
  });

  await act(async () => {
    cache.setQueryData(queryKeys.issues.runs("task"), runs.map(run => ({ ...run, status: "timed_out" })));
  });
  await vi.waitFor(() => expect(options().every(label => label?.includes("运行超时"))).toBe(true));
});
