import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { dsp7SeatControlRoutes } from "../routes/dsp7-seat-control.js";

function fixture(ownerAfterLock = "owner") {
  const companyId = "company";
  const seat = { id:"seat", companyId, adapterConfig:{dsp7Seat:{ownerUserId:"owner"}} };
  const activePolicy = {mode:"notify", jiraKeys:["TASK-1"], reminderMinutes:10, escalationMinutes:40};
  const current = {...seat, adapterConfig:{dsp7Seat:{ownerUserId:ownerAfterLock}, dsp7SeatPolicy:activePolicy}};
  const set = vi.fn(() => ({where:vi.fn()}));
  const values = vi.fn();
  const tx = {
    select:() => ({from:() => ({where:() => ({for:() => [current]})})}),
    update:() => ({set}), insert:() => ({values}),
  };
  const db = {select:() => ({from:() => ({where:() => [seat]})}), transaction:(f:(v:typeof tx)=>unknown) => f(tx)};
  const router = dsp7SeatControlRoutes(db as unknown as Db);
  const route = router.stack.find(layer => layer.route?.path.endsWith("/:id/notifications") && layer.route.stack[0].method === "patch");
  const json = vi.fn();
  const call = (body:unknown) => route!.route!.stack[0].handle({
    params:{companyId,id:seat.id},actor:{type:"board", source:"board_key", userId:"owner", companyIds:[companyId]}, body,
  }, {json});
  return {call, json, set, values, activePolicy};
}

describe("seat notification settings", () => {
  it("merges against the policy inside the row lock and audits the effective policy", async () => {
    const {call,json,set,values,activePolicy} = fixture();
    await call({reminderMinutes:15,dingtalk:null});
    const expected = {...activePolicy,reminderMinutes:15,dingtalk:null};
    expect(json).toHaveBeenCalledWith(expected);
    expect(set).toHaveBeenCalledWith(expect.objectContaining({adapterConfig:expect.objectContaining({dsp7SeatPolicy:expected})}));
    expect(values).toHaveBeenCalledWith(expect.objectContaining({actorId:"owner",details:expected}));
  });
  it("rejects unrelated intake fields and ownership changes", async () => {
    const {call,set} = fixture("new-owner");
    await expect(call({mode:"auto"})).rejects.toThrow("通知设置");
    await expect(call({reminderMinutes:5})).rejects.toThrow("负责人已变化");
    expect(set).not.toHaveBeenCalled();
  });
});
