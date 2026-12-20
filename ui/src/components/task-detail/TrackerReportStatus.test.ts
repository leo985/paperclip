import { expect, it } from "vitest";
import { trackerReceiptLabel } from "./TrackerReportStatus";

it("keeps delivery and Tracker outcomes separate, preferring the latest assigned seat receipt", () => {
  const seat = "seat";
  const old = { authorAgentId: seat, body: "完成\ntracker: allowed_degradation\nJira comment: 123" };
  const receipt = { authorAgentId: seat, body: "Tracker 补报 · ABC-1 · 已入库，待归属 · 记录 #42" };
  expect(trackerReceiptLabel([old], seat)).toBe("仅本地留档，待补报");
  expect(trackerReceiptLabel([receipt, old], seat)).toBe("已入库，待归属 · 记录 #42");
  expect(trackerReceiptLabel([receipt], "other")).toBeNull();
  expect(trackerReceiptLabel([{ ...old, body: "tracker: reported" }], seat)).toContain("已上报");
});
