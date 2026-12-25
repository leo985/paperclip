import { Router, type Request } from "express";
import { and, eq } from "drizzle-orm";
import { agents, activityLog, type Db } from "@paperclipai/db";
import { seatModelSaveSchema, seatModelRevisionSchema, seatModelResultSchema, type SeatModelSettings } from "@paperclipai/shared";
import { badRequest, conflict, forbidden } from "../errors.js";
import { canConfigureSeat } from "./dsp7-seat-owners.js";
import { publicModel, readModel, saveModel, scheduleCheck, storeModel } from "../services/seat-model.js";

type Seat = typeof agents.$inferSelect;
type Access = (req: Request) => Promise<Seat>;
export function seatModelRoutes(db: Db, own: Access, board: Access) {
  const router = Router();
  const base = "/companies/:companyId/dsp7-seats/:id/model";
  async function change(req: Request, agent: Seat, revision: number, action: string,
    write: (tx: Db, current: Seat, old: Awaited<ReturnType<typeof readModel>>) => Promise<SeatModelSettings>) {
    return db.transaction(async transaction => {
      const tx = transaction as unknown as Db;
      const [current] = await tx.select().from(agents).where(and(eq(agents.id,agent.id),eq(agents.companyId,agent.companyId))).for("update");
      const seat = current?.adapterConfig.dsp7Seat as Record<string,unknown> | undefined;
      const client = req.actor.type === "agent";
      if (!current || !seat || (client ? seat.machineId !== req.body.machine_id || seat.machineFingerprint !== req.body.machine_fingerprint
        : !canConfigureSeat(req,current.companyId,seat))) throw forbidden("席位授权已变化");
      const old = await readModel(tx,current);
      if (old.revision !== revision) throw conflict("模型配置已变化，请刷新后重试");
      const view = await write(tx,current,old);
      await tx.insert(activityLog).values({companyId:current.companyId,agentId:current.id,actorType:client?"agent":"user",
        actorId:client?current.id:req.actor.userId ?? "local-board",entityType:"agent",entityId:current.id,
        action:"dsp7.seat.model."+action,details:{revision:view.revision,mode:view.mode,checkStatus:view.checkStatus}});
      return view;
    });
  }
  router.get(base, async (req,res) => {
    const seat = await board(req);
    res.setHeader("Cache-Control","no-store");
    res.json(publicModel(await readModel(db,seat)));
  });
  router.put(base, async (req,res) => {
    const seat = await board(req);
    const parsed = seatModelSaveSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("请核对模型、服务地址、密钥与推理强度");
    res.json(await change(req,seat,parsed.data.expectedRevision,"saved",(tx,current,old)=>saveModel(tx,current,old,parsed.data)));
  });
  router.post(base + "/check", async (req,res) => {
    const seat = await board(req);
    const parsed = seatModelRevisionSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("模型配置版本无效");
    res.json(await change(req,seat,parsed.data.expectedRevision,"requested",scheduleCheck));
  });
  router.post("/agents/:id/dsp7-seat-model-result", async (req,res) => {
    const seat = await own(req);
    const parsed = seatModelResultSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("模型测试回执无效");
    await change(req,seat,parsed.data.revision,"checked",async (tx,current,old)=>{
      if (!old.sent || old.checkId !== parsed.data.checkId || publicModel(old).checkStatus !== "pending")
        throw conflict("测试已结束或失效");
      return storeModel(tx,current,{...old,checkStatus:parsed.data.status,checkedAt:new Date().toISOString()});
    });
    res.json({ok:true});
  });
  return router;
}
