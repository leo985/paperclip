import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { formatTextResponse } from "./format.js";

const seatId = z.string().uuid();
const path = z.string().refine(isAbsolute, "请提供本机绝对路径");
const kind = z.enum(["development", "analysis", "qa"]);
const profile = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).default("default");
const localSeat = z.object({ seatId, companyId: z.string().uuid() });
const invitation = z.object({ invitationId: seatId, token: z.string().regex(/^[a-f0-9]{64}$/), expiresAt: z.string().datetime() });
const bot = z.object({id:seatId, name:z.string(), corpId:z.string(), enabled:z.boolean()});
const group = bot.extend({botId:seatId});
const contact = z.object({externalId:z.string(), corpId:z.string(), name:z.string(), organization:z.string(), departments:z.array(z.string()), userId:z.string().nullable()});
const target = z.object({botId:seatId, userId:z.string().regex(/^[A-Za-z0-9_-]{1,100}$/), groupId:seatId.optional()});
const notifications = z.object({
  dingtalk:target.nullable().optional(),
  reminderMinutes:z.number().int().min(1).max(1440).optional(),
  escalationMinutes:z.number().int().min(2).max(10080).optional(),
});

function worker(origin: string, action: string, args: Record<string, unknown>): Promise<unknown> {
  const env: NodeJS.ProcessEnv = { ...process.env, PYTHONUTF8: "1" };
  for (const key of ["PAPERCLIP_SEAT_BOARD_KEY", "PAPERCLIP_SEAT_INVITE", "PAPERCLIP_API_KEY"]) {
    delete env[key];
  }
  return new Promise((resolve, reject) => {
    const python = process.env.PAPERCLIP_SEAT_PYTHON || (process.platform === "win32" ? "python.exe" : "python3");
    const child = execFile(python, [fileURLToPath(new URL("./seat/worker.py", import.meta.url))], {
      env, timeout: 600_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true, encoding: "utf8",
    }, (error, stdout) => {
      if (error) return reject(new Error("席位客户端退出或超时，请检查 Python 环境，并用 seat_inspect 核对本机状态"));
      try {
        const reply = JSON.parse(stdout);
        if (reply.error) throw new Error(reply.error);
        resolve(reply.result);
      } catch (cause) { reject(cause); }
    });
    child.stdin!.on("error", () => { /* execFile reports worker startup failures */ });
    child.stdin!.end(JSON.stringify({ ...args, origin, action }));
  });
}

export function createSeatServer(env = process.env, local = worker) {
  if (!env.PAPERCLIP_API_URL) throw new Error("请设置 PAPERCLIP_API_URL");
  const url = new URL(env.PAPERCLIP_API_URL);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
      !["/", "/api", "/api/"].includes(url.pathname)) throw new Error("PAPERCLIP_API_URL 应为平台地址");
  const origin = url.origin;
  const server = new McpServer({ name: "paperclip-seat", version: "0.1.0" });
  let inviteCode = env.PAPERCLIP_SEAT_INVITE;
  let issuedHere = false;
  async function board(route: string, method = "GET", body?: unknown) {
    if (!env.PAPERCLIP_SEAT_BOARD_KEY) throw new Error("此操作需要席位负责人或管理员的 PAPERCLIP_SEAT_BOARD_KEY");
    const response = await fetch(origin + "/api" + route, {
      method, redirect: "error", signal: AbortSignal.timeout(30000),
      headers: { Authorization: "Bearer " + env.PAPERCLIP_SEAT_BOARD_KEY, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`平台请求失败 HTTP ${response.status}（${route}）`);
    return response.json() as Promise<unknown>;
  }
  async function routes(id: string) {
    const { companyId } = localSeat.parse(await local(origin, "identity", { seatId: id }));
    const company = "/companies/" + companyId;
    return { company, seat: company + "/dsp7-seats/" + id };
  }
  function tool<S extends z.ZodRawShape>(name: string, description: string, schema: z.ZodObject<S>, run: (args: z.infer<typeof schema>) => Promise<unknown>) {
    const shape: z.ZodRawShape = schema.shape;
    server.tool(name, description, shape, async (input: Record<string, unknown>) => {
      try { return formatTextResponse(await run(schema.parse(input))); }
      catch (error) { return { ...formatTextResponse(error instanceof Error ? error.message : "席位操作失败"), isError: true }; }
    });
  }
  tool("seat_inspect", "列出本机在当前平台的席位；提供仓库绝对路径时校验指定类型的 Harness。", z.object({ path:path.optional(), kind:kind.default("development"), profile }), args => local(origin, "inspect", args));
  tool("seat_owner_options", "查询可见组织；指定 companyId 后查询可指定的席位负责人。", z.object({ companyId:seatId.optional() }), async ({companyId}) => {
    const choices = z.array(z.object({id:z.string(), name:z.string()}));
    if (!companyId) return {companies:choices.parse(await board("/companies"))};
    return {owners:choices.parse(await board("/companies/" + companyId + "/dsp7-seat-owner-candidates"))};
  });
  tool("seat_issue_invite", "管理员为本机签发邀请，供同一 MCP 会话的 seat_enroll 使用。", z.object({
    companyId:seatId, ownerUserId:z.string().min(1).max(200), name:z.string().trim().min(1).max(100), runtimeKind:z.enum(["claude","deepseek"]).default("claude"),
  }), async ({companyId, ...args}) => {
    const result = invitation.parse(await board("/companies/" + companyId + "/dsp7-quick-enrollments", "POST", { ...args, requestId:randomUUID() }));
    issuedHere = true;
    inviteCode = result.invitationId + ":" + result.token;
    return { companyId, expiresAt:result.expiresAt, invitationId:result.invitationId };
  });
  tool("seat_enroll", "开始本机接入，立即返回 operationId。调用 seat_enrollment_status 跟进至终态。默认安装登录后自动上线服务。", z.object({
    path, name:z.string().trim().min(1).max(100), autoOnline:z.boolean().default(true), seatId:seatId.optional(),
    invitationId:seatId.optional().describe("使用 seat_issue_invite 返回的编号，防止误用被替换的邀请"),
  }), async args => {
    if (!args.seatId && !inviteCode) throw new Error("请配置 PAPERCLIP_SEAT_INVITE 或先调用 seat_issue_invite");
    if (!args.seatId && issuedHere && !args.invitationId) throw new Error("请传入签发时返回的 invitationId");
    if (args.invitationId && (args.seatId || args.invitationId !== inviteCode?.split(":")[0])) throw new Error("当前邀请与预期不符");
    return local(origin, "enroll", {...args, code:args.seatId ? undefined : inviteCode});
  });
  tool("seat_enrollment_status", "查询本机接入操作。失败或中断后可用 retry 重试；MCP 重启后编号仍有效。", z.object({
    operationId:seatId, retry:z.boolean().default(false),
  }), args => local(origin, "enrollment_status", args));
  tool("seat_register_harness", "校验本机仓库并登记能力，返回服务端登记回执。", z.object({seatId, path, kind, profile}), args => local(origin, "register", args));
  tool("seat_notification_options", "列出启用的通知机器人。指定 botId 后列出匹配企业的接收人和群，可按姓名或部门搜索。", z.object({
    seatId, botId:seatId.optional(), query:z.string().trim().max(100).default(""),
  }), async ({seatId:id, botId, query}) => {
    const r = await routes(id);
    const bots = z.array(bot).parse(await board(r.company + "/dsp7-notification-bots")).filter(b => b.enabled);
    if (!botId) return {bots};
    const selected = bots.find(b => b.id === botId);
    if (!selected) throw new Error("通知机器人未启用或不属于当前组织");
    const [people, groups, policy] = await Promise.all([board(r.seat + "/notification-contacts"), board(r.company + "/dsp7-notification-groups"), board(r.seat + "/notifications")]);
    const {ownerUserId} = z.object({ownerUserId:z.string().nullable()}).parse(policy);
    const matches = z.array(contact).parse(people).filter(p => p.corpId === selected.corpId &&
      [p.name,p.externalId,p.organization,...p.departments].some(x => x.toLowerCase().includes(query.toLowerCase())));
    return { bot:selected, ownerUserId, contacts:matches.slice(0,100), totalMatches:matches.length,
      groups:z.array(group).parse(groups).filter(g => g.botId === botId && g.enabled && g.corpId === selected.corpId) };
  });
  tool("seat_configure_notifications", "修改指定通知字段。dingtalk 为 null 表示停用；返回平台保存的设置。", notifications.extend({seatId}), async ({seatId:id,...changes}) => {
    if (!Object.keys(changes).length) throw new Error("请指定需要修改的通知设置");
    const r = await routes(id);
    const saved = await board(r.seat + "/notifications", "PATCH", changes);
    return notificationView.parse(saved);
  });
  tool("seat_status", "查询本机席位的平台心跳与 Harness 登记；配置了负责人凭证时同时读取通知设置。", z.object({seatId}), async ({seatId:id}) => {
    const machine = await local(origin, "status", {seatId:id});
    const {companyId} = localSeat.parse(machine);
    if (!env.PAPERCLIP_SEAT_BOARD_KEY) return {machine, notificationsAvailable:false};
    try {
      const policy = await board("/companies/" + companyId + "/dsp7-seats/" + id + "/notifications");
      return { machine, notifications:notificationView.parse(policy) };
    } catch (error) {
      return { machine, notificationsAvailable:false, notificationError:error instanceof Error ? error.message : "通知读取失败" };
    }
  });
  return server;
}

// Older web policies can still carry a personal profile without a botId.
const notificationView = notifications.extend({dingtalk:z.object({
  userId:z.string(), botId:seatId.optional(), groupId:seatId.optional(), profile:z.string().optional(),
}).nullable().optional()});
