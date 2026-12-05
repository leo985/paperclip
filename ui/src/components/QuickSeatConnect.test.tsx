// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { QuickSeatConnect } from "./QuickSeatConnect";
import { dsp7SeatsApi } from "@/api/dsp7-seats";

vi.mock("@/api/dsp7-seats", () => ({ dsp7SeatsApi: { quickInvite: vi.fn() } }));
vi.mock("@/components/SeatOwnerSelect", () => ({
  SeatOwnerSelect: ({ onChange }: { onChange: (value: string) => void }) =>
    <button onClick={() => onChange("owner")}>选择测试负责人</button>,
}));

it("keeps Claude as the default and discards its command when creating a DeepSeek seat", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.mocked(dsp7SeatsApi.quickInvite).mockResolvedValue({ invitationId:"invite", token:"example", expiresAt:new Date().toISOString() });
  const container = document.createElement("div");
  const root = createRoot(container);
  const click = (label: string) => act(async () => {
    const button = Array.from(container.querySelectorAll("button")).find(element => element.textContent === label);
    expect(button).toBeDefined();
    button!.click();
  });
  const select = (element: HTMLSelectElement, value: string) => act(async () => {
    element.value = value;
    element.dispatchEvent(new Event("change", { bubbles:true }));
  });
  try {
    await act(async () => root.render(<QuickSeatConnect companyId="company" />));
    const [runtime, platform] = container.querySelectorAll("select");
    expect(runtime.value).toBe("claude");
    await click("选择测试负责人");
    await click("生成接入命令");
    expect(dsp7SeatsApi.quickInvite).toHaveBeenLastCalledWith("company", {
      requestId:expect.any(String), name:"我的研发电脑", ownerUserId:"owner",
    });
    expect(container.querySelector("pre")?.textContent).toContain("/dsp7-install.py");
    await select(runtime, "deepseek");
    expect(container.querySelector("pre")).toBeNull();
    await select(platform, "windows");
    await click("生成接入命令");
    expect(dsp7SeatsApi.quickInvite).toHaveBeenLastCalledWith("company", expect.objectContaining({runtimeKind:"deepseek"}));
    expect(container.querySelector("pre")?.textContent).toContain("/dsp7-install.ps1");
  } finally {
    await act(async () => root.unmount());
  }
});
