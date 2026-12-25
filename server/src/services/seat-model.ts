import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { instanceSettings, agents, type Db } from "@paperclipai/db";
import type { SeatModelSave, SeatModelSettings } from "@paperclipai/shared";
import { badRequest, conflict } from "../errors.js";
import { getSecretProvider } from "../secrets/provider-registry.js";

type Seat = typeof agents.$inferSelect;
type Stored = SeatModelSettings & Record<string,unknown> & {
  material?: Record<string, unknown>;
  checkId?: string;
  sent?: boolean;
};
const vault = getSecretProvider("local_encrypted");
export const modelCapability = "seat-model-v1";
const key = (seat: Seat) => `seat-model:${seat.companyId}:${seat.id}`;
const runtime = (seat: Seat): SeatModelSettings["runtime"] => seat.adapterType === "deepseek_seat" ? "deepseek" : "claude";
export async function readModel(db: Db, seat: Seat): Promise<Stored> {
  const [row] = await db.select({general: instanceSettings.general}).from(instanceSettings)
    .where(eq(instanceSettings.singletonKey, key(seat)));
  return row?.general as Stored | undefined ?? {
    mode:"local", runtime:runtime(seat), revision:0, hasKey:false, checkStatus:"none",
  };
}

export function publicModel(value: Stored): SeatModelSettings {
  const { runtime, mode, revision, model, baseUrl, effort, hasKey, checkStatus, checkedAt } = value;
  const view: SeatModelSettings = {
    runtime, mode, revision, model, baseUrl, effort, hasKey, checkStatus, checkedAt,
  };
  if (view.checkStatus === "pending" && Date.now() - Date.parse(view.checkedAt!) > 120000)
    view.checkStatus = "timeout";
  return view;
}

// All writes serialize on the owning agent row, including credential rotation.
async function persistModel(tx: Db, seat: Seat, value: Stored) {
  await tx.insert(instanceSettings).values({singletonKey:key(seat),general:value})
    .onConflictDoUpdate({target:instanceSettings.singletonKey,set:{general:value,updatedAt:new Date()}});
}

export async function storeModel(tx: Db, seat: Seat, value: Stored) {
  await persistModel(tx,seat,value);
  const presence = seat.adapterConfig.dsp7SeatPresence as {capabilities?:string[],modelError?:string} | undefined;
  if (presence) {
    const modelError = await modelReadinessError(tx,seat,presence.capabilities,value);
    if (presence.modelError !== modelError) {
      await tx.update(agents).set({adapterConfig:{...seat.adapterConfig,
        dsp7SeatPresence:{...presence,modelError}}}).where(and(eq(agents.id,seat.id),eq(agents.companyId,seat.companyId)));
    }
  }
  return publicModel(value);
}

export function requireModelBridge(seat: Seat) {
  const presence = seat.adapterConfig.dsp7SeatPresence as {capabilities?:string[]} | undefined;
  if (seat.adapterConfig.dsp7Transport !== "outbound" || !presence?.capabilities?.includes(modelCapability))
    throw conflict("请更新主动连接的席位客户端并等待心跳，再配置执行模型");
}

export async function saveModel(tx: Db, seat: Seat, old: Stored, input: SeatModelSave) {
  const next = {runtime:runtime(seat),revision:old.revision+1,checkStatus:"none" as const};
  if (input.mode === "local") return storeModel(tx,seat,{...next,mode:"local",hasKey:false});
  requireModelBridge(seat);
  if (next.runtime === "deepseek" && input.effort && !["high","max"].includes(input.effort))
    throw badRequest("DeepSeek 使用 x-api-key 认证，推理强度支持 high 或 max");
  if (!input.apiKey && (!old.material || old.baseUrl !== input.baseUrl || old.runtime !== next.runtime))
    throw badRequest("首次配置或更改地址时请重新输入密钥");
  const material = input.apiKey ? (await vault.createSecret({value:input.apiKey})).material : old.material;
  return storeModel(tx,seat,{...next,mode:"custom",model:input.model,baseUrl:input.baseUrl,
    effort:input.effort,material,hasKey:true});
}

export async function modelForBridge(db: Db, seat: Seat, protocol: unknown, value?: Stored) {
  const current = value ?? await readModel(db,seat);
  if (current.mode === "local") return undefined;
  if (protocol !== 1 || current.runtime !== runtime(seat) || !current.material)
    throw conflict("席位模型配置与客户端不匹配，请检查运行器和版本");
  const apiKey = await vault.resolveVersion({material:current.material,externalRef:null});
  if (!apiKey) throw conflict("席位模型密钥不可用，请重新保存");
  return {runtime:current.runtime, revision:current.revision, model:current.model, baseUrl:current.baseUrl,
    effort:current.effort,apiKey};
}

export async function modelReadinessError(db: Db, seat: Seat, capabilities: string[] = [], value?: Stored) {
  if (seat.adapterConfig.dsp7Transport !== "outbound") return;
  const current = value ?? await readModel(db,seat);
  if (current.mode === "local") {
    return capabilities.includes("platform-model-required-v1") ? "模型未配置，请在设备与诊断中保存执行模型" : undefined;
  }
  if (!capabilities.includes(modelCapability)) return "请更新接入桥以使用独立模型";
  try {
    await modelForBridge(db,seat,1,current);
  } catch {
    return "模型凭据或运行器不可用，请重新配置执行模型";
  }
}

// Called under the same agent lock as owner assignment. Keep the revision monotonic.
export async function resetOwnerModel(tx: Db, seat: Seat, config: Seat["adapterConfig"]) {
  const previous = await readModel(tx,seat);
  if (previous.mode === "local") return false;
  const reset: Stored = {runtime:runtime(seat),mode:"local",revision:previous.revision+1,hasKey:false,checkStatus:"none"};
  await persistModel(tx,seat,reset);
  const presence = config.dsp7SeatPresence as {capabilities?:string[],modelError?:string} | undefined;
  if (presence) config.dsp7SeatPresence = {...presence,modelError:await modelReadinessError(tx,seat,presence.capabilities,reset)};
  return true;
}

export async function scheduleCheck(tx: Db, seat: Seat, value: Stored) {
  requireModelBridge(seat);
  if (value.mode !== "custom") throw badRequest("请先保存独立模型配置");
  if (publicModel(value).checkStatus === "pending") throw conflict("正在等待席位测试结果");
  return storeModel(tx,seat,{...value,checkId:randomUUID(),sent:false,checkStatus:"pending",checkedAt:new Date().toISOString()});
}

// Only the authenticated seat receives this single-use check, never the board.
export async function modelCheckOrder(db: Db, seat: Seat) {
  if (seat.adapterConfig.dsp7Transport !== "outbound" || ["paused","terminated","pending_approval"].includes(seat.status)) return;
  const value = await readModel(db,seat);
  if (value.sent || publicModel(value).checkStatus !== "pending") return;
  const model = await modelForBridge(db,seat,1,value);
  const [claimed] = await db.update(instanceSettings).set({general:{...value,sent:true}})
    .where(and(eq(instanceSettings.singletonKey,key(seat)),sql`${instanceSettings.general}->>'checkId' = ${value.checkId}`,
      sql`${instanceSettings.general}->>'sent' = 'false'`)).returning({id:instanceSettings.id});
  if (claimed) return {checkId:value.checkId, ...model};
}
