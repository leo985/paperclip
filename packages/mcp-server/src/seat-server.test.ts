import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createSeatServer } from "./seat-server.js";

const companyId = "11111111-1111-4111-8111-111111111111";
const seatId = "22222222-2222-4222-8222-222222222222";
const invitationId = "33333333-3333-4333-8333-333333333333";
const botId = "44444444-4444-4444-8444-444444444444";
const origin = "http://localhost:3100";
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map(close => close()));
  vi.unstubAllGlobals();
});

async function connect(key?: string) {
  const local = vi.fn(async (_origin: string, action: string, _args: Record<string, unknown>) =>
    action === "inspect" ? {seats:[]} : {companyId, seatId});
  const server = createSeatServer({PAPERCLIP_API_URL:origin, PAPERCLIP_SEAT_BOARD_KEY:key}, local);
  const client = new Client({name:"seat-test",version:"1"});
  const [a,b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  cleanup.push(() => client.close(), () => server.close());
  return { local, client, call:(name:string, args:Record<string,unknown>) => client.callTool({name, arguments:args}) };
}

describe("local seat MCP", () => {
  it("discovers tools before enrollment and requires user authority for notifications", async () => {
    const {client,call} = await connect();
    expect((await client.listTools()).tools).toHaveLength(9);
    expect(await call("seat_inspect", {})).not.toHaveProperty("isError", true);
    expect(await call("seat_configure_notifications", {seatId,dingtalk:null})).toHaveProperty("isError",true);
    expect(await call("seat_enroll", {path:"/repo",name:"Workstation"})).toHaveProperty("isError",true);
  });
  it("keeps issued tokens out of MCP responses and binds enrollment to the selected invitation", async () => {
    const {local,call} = await connect("board");
    const token = "a".repeat(64);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({token,invitationId,expiresAt:"2030-01-01T00:00:00Z"})));
    const result = await call("seat_issue_invite",{companyId,ownerUserId:"owner",name:"Workstation"});
    expect(JSON.stringify(result)).toContain(invitationId);
    expect(JSON.stringify(result)).not.toContain(token);
    expect(await call("seat_enroll",{path:"/repo",name:"Workstation",invitationId:seatId})).toHaveProperty("isError",true);
    await call("seat_enroll",{path:"/repo",name:"Workstation",invitationId});
    expect(local).toHaveBeenCalledWith(origin,"enroll",expect.objectContaining({code:invitationId + ":" + token}));
  });
  it("updates only requested fields on the locally resolved seat", async () => {
    const {call} = await connect("board");
    const fetch = vi.fn(async () => Response.json({mode:"auto",jiraKeys:["TEST-1"],reminderMinutes:5,escalationMinutes:15,dingtalk:null}));
    vi.stubGlobal("fetch", fetch);
    const result = await call("seat_configure_notifications",{seatId,dingtalk:null});
    expect(fetch).toHaveBeenCalledWith(origin + "/api/companies/" + companyId + "/dsp7-seats/" + seatId + "/notifications",
      expect.objectContaining({method:"PATCH",body:'{"dingtalk":null}',redirect:"error"}));
    expect(JSON.stringify(result)).not.toContain("jiraKeys");
    expect(JSON.stringify(result)).toContain("reminderMinutes");
  });
  it("filters contact candidates by the selected robot enterprise", async () => {
    const {call} = await connect("board");
    const person = {externalId:"one",corpId:"corp",name:"Alice",organization:"Example",departments:[],userId:"owner"};
    vi.stubGlobal("fetch", async (url:string) => {
      if (url.endsWith("/notification-contacts")) return Response.json([person,{...person,externalId:"excluded",corpId:"other"}]);
      if (url.endsWith("/notifications")) return Response.json({ownerUserId:"owner"});
      if (url.endsWith("/dsp7-notification-groups")) return Response.json([]);
      return Response.json([{id:botId,name:"Bot",corpId:"corp",enabled:true,appKey:"hidden"}]);
    });
    const result = JSON.stringify(await call("seat_notification_options",{seatId,botId,query:"ali"}));
    expect(result).toContain("Alice");
    expect(result).not.toMatch(/excluded|hidden/);
  });
});
