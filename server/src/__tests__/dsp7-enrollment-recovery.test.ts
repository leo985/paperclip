import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityLog, agentApiKeys, agents, authUsers, companies, companyMemberships, createDb, environments, instanceUserRoles } from "@paperclipai/db";
import { errorHandler } from "../middleware/error-handler.js";
import { dsp7QuickSeatRoutes } from "../routes/dsp7-quick-seats.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("recover a committed machine enrollment", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  beforeAll(async () => { database = await startEmbeddedPostgresTestDatabase("seat-claim-"); }, 60000);
  afterAll(async () => { await database?.cleanup(); });
  it("returns the same active credential after response loss and rejects changed ownership or proof", async () => {
    const db = createDb(database.connectionString);
    const companyId = randomUUID();
    const owner = randomUUID();
    await db.insert(companies).values({id:companyId, name:"seat recovery", issuePrefix:"REC", requireBoardApprovalForNewAgents:false});
    await db.insert(authUsers).values({id:owner, name:"Owner", email:"owner@example.test", createdAt:new Date(), updatedAt:new Date()});
    await db.insert(instanceUserRoles).values({userId:owner, role:"instance_admin"});
    await db.insert(companyMemberships).values({companyId, principalType:"user", principalId:owner, membershipRole:"owner"});
    await db.insert(environments).values({name:"test local"}).onConflictDoNothing();
    const app = express();
    app.use(express.json(), (req, _res, next) => {
      req.actor = {type:"board",source:"board_key",userId:owner,companyIds:[companyId],isInstanceAdmin:true};
      next();
    }, dsp7QuickSeatRoutes(db), errorHandler);
    const invitationId = randomUUID();
    const invite = await request(app).post(`/companies/${companyId}/dsp7-quick-enrollments`)
      .send({requestId:invitationId,name:"Test",ownerUserId:owner}).expect(201);
    const claim = {invitationId, token:invite.body.token, machine_id:randomUUID(), machine_fingerprint:"a".repeat(64),
      recoverySecret:"b".repeat(64), profile:{name:"Test",bridgeRoot:"/bridge",harnessRoot:"/repo",settingsFile:null,claudeCommand:"/claude"}};
    const submit = (body:unknown) => request(app).post("/dsp7-quick-enroll").send(body as object);
    const [first, retry] = await Promise.all([submit(claim).expect(201),submit(claim).expect(201)]);
    expect(retry.body).toEqual(first.body);
    const agentId = first.body.agentId;
    const inspect = () => request(app).post("/dsp7-quick-enroll/inspect").send({invitationId, token:claim.token, existingSeatId:agentId});
    await inspect().expect(200);
    const [agent] = await db.select().from(agents).where(eq(agents.id,agentId));
    await db.update(agents).set({adapterConfig:{...agent.adapterConfig,dsp7Seat:{...agent.adapterConfig.dsp7Seat as object,ownerUserId:"changed"}}}).where(eq(agents.id,agentId));
    await inspect().expect(409);
    await submit(claim).expect(409);
    await db.update(agents).set({adapterConfig:agent.adapterConfig}).where(eq(agents.id,agentId));
    const [inviteRow] = (await db.select().from(activityLog).where(eq(activityLog.entityId,invitationId))).filter(row => row.action === "dsp7.quick.invited");
    await db.update(activityLog).set({details:{...inviteRow.details,expiresAt:new Date(0).toISOString()}}).where(eq(activityLog.id,inviteRow.id));
    expect((await submit(claim).expect(201)).body).toEqual(first.body);
    await submit({...claim,recoverySecret:"c".repeat(64)}).expect(403);
    await submit({...claim,machine_id:randomUUID()}).expect(409);
    expect(await db.select().from(agentApiKeys).where(eq(agentApiKeys.agentId,agentId))).toHaveLength(1);
    await db.update(agentApiKeys).set({revokedAt:new Date()}).where(eq(agentApiKeys.agentId,agentId));
    await submit(claim).expect(403);
  });
});
