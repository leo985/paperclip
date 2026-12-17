import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { HARNESS_REPOSITORY_MANAGEMENT_CAPABILITY } from "@paperclipai/shared";
import { activityLog, agents, companies, createDb, heartbeatRuns, issues, projects } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { platformAuthorization } from "../routes/dsp7-jira-dispatch.js";
import { assertUniqueAutoIntake, createSeatJiraIntakeScheduler, matchesAutoIntake, verifyAutoIntakeStart } from "./seat-jira-auto-intake.js";
import { findJiraReservation, findTaskJiraReservation } from "./seat-jira-identity.js";
import { dsp7SeatRoutes } from "../routes/dsp7-seats.js";
import { errorHandler } from "../middleware/error-handler.js";

vi.mock("./secrets.js", () => ({secretService: () => ({resolveSecretValue:async () => "mock-token"})}));
const fixtureProjectId: string = randomUUID();
const rule = {enabled:true,autoIntake:true,revision:1,ownerUserId:"human-owner",projectId:fixtureProjectId,jiraProjectKey:"TEST",
  jiraBaseUrl:"http://jira.fingard.com:6001",jiraAssignee:"server-account",jiraSecretId:randomUUID(),readyStatuses:["待编码"],issueTypes:["编码"]};
const ticket = {key:"TEST-1",fields:{assignee:{name:"server-account"},status:{name:"待编码",statusCategory:{key:"new"}},issuetype:{name:"编码"}}};

it("matches the Jira account and allowed scope independently of the seat owner", () => {
  expect(matchesAutoIntake(rule,ticket)).toBe(true);
  expect(matchesAutoIntake(rule,{...ticket,fields:{...ticket.fields,assignee:{name:rule.ownerUserId}}})).toBe(false);
  expect(matchesAutoIntake(rule,{...ticket,fields:{...ticket.fields,status:{name:"待编码",statusCategory:{key:"done"}}}})).toBe(false);
  expect(matchesAutoIntake(rule,{...ticket,key:"OTHER-1"})).toBe(false);
});

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("seat Jira auto intake", () => {
  let database:Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>, db:ReturnType<typeof createDb>;
  beforeAll(async () => {database=await startEmbeddedPostgresTestDatabase("seat-auto-intake-"); db=createDb(database.connectionString);});
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
  afterAll(async () => {await database?.cleanup();});
  it("queues once across scans and workers, skips existing work and checks reassignment before start", async () => {
    const companyId=randomUUID();
    await db.insert(companies).values({id:companyId,name:"Test",issuePrefix:"AUTO"});
    await db.insert(projects).values({id:rule.projectId,companyId,name:"基础平台"});
    const [seat] = await db.insert(agents).values({companyId,name:"服务器",role:"engineer",adapterType:"claude_local",
      adapterConfig:{dsp7Seat:{intakeUserIds:[rule.ownerUserId]},dsp7SeatPresence:{capabilities:["platform-dispatch-v1",HARNESS_REPOSITORY_MANAGEMENT_CAPABILITY]},dsp7JiraDispatch:rule}}).returning();
    await db.insert(activityLog).values({companyId,agentId:seat.id,entityType:"agent",entityId:seat.id,actorId:rule.ownerUserId,actorType:"user",action:"dsp7.jira.dispatch.configured",details:rule});
    await db.insert(issues).values({companyId,title:"交付链任务",description:'<!-- DELIVERY-WORKFLOW {"jira_key":"TEST-2"} -->'});
    const fetcher=vi.fn(async (url:string) => {
      const offset = new URL(url).searchParams.get("startAt");
      return Response.json(offset===null?{...ticket,fields:{...ticket.fields,assignee:{name:"other"}}}:
        {startAt:Number(offset),total:2,issues:[{...ticket,key:offset==="0"?"TEST-1":"TEST-2"}]});
    });
    vi.stubGlobal("fetch",fetcher);
    await Promise.all([1,2].map(()=>createSeatJiraIntakeScheduler(db)(()=>false)));
    const tasks=await db.select().from(issues).where(eq(issues.companyId,companyId));
    expect(tasks).toHaveLength(2);
    const task=tasks.find(t=>t.title.includes("TEST-1"))!;
    expect(task).toMatchObject({status:"backlog",createdByUserId:rule.ownerUserId});
    const grants=await db.select().from(activityLog).where(eq(activityLog.entityId,task.id));
    expect(grants.filter(g=>g.action==="dsp7.platform.dispatch.changed")).toHaveLength(1);
    await expect(platformAuthorization(db,seat,task)).resolves.toMatchObject({autoIntake:true});
    await expect(platformAuthorization(db,{...seat,adapterConfig:{...seat.adapterConfig,dsp7JiraDispatch:{...rule,autoIntake:false}}},task)).rejects.toThrow("自动接单规则");
    await expect(platformAuthorization(db,seat,task,{start:true})).rejects.toThrow("经办人");
    fetcher.mockClear();
    const pausedSeat = {...seat,adapterConfig:{...seat.adapterConfig,dsp7JiraDispatch:{...rule,intakePaused:true}}};
    await expect(platformAuthorization(db,pausedSeat,task,{start:true})).rejects.toMatchObject({status:409,details:{code:"jira_intake_deferred"}});
    expect(fetcher).not.toHaveBeenCalled();
    fetcher.mockRejectedValueOnce(new TypeError("Jira connection timed out"));
    await expect(platformAuthorization(db,seat,task,{start:true})).rejects.toMatchObject({status:503});
    await expect(assertUniqueAutoIntake(db,{...seat,id:randomUUID()},rule)).rejects.toThrow("其他自动接单席位");
  });

  async function seedCompany(prefix: string) {
    const [company] = await db.insert(companies).values({name:prefix,issuePrefix:prefix}).returning();
    const [project] = await db.insert(projects).values({companyId:company.id,name:"项目"}).returning();
    return { companyId:company.id, projectId:project.id };
  }

  async function seedSeat(companyId: string, seatRule: typeof rule) {
    const machineId = randomUUID();
    const machineFingerprint = "a".repeat(64);
    const [seat] = await db.insert(agents).values({companyId,name:seatRule.jiraAssignee,role:"engineer",adapterType:"claude_local",
      adapterConfig:{dsp7WebJiraIntake:true,dsp7Seat:{machineId,machineFingerprint,intakeUserIds:[seatRule.ownerUserId]},
        dsp7SeatPresence:{capabilities:["platform-dispatch-v1",HARNESS_REPOSITORY_MANAGEMENT_CAPABILITY]},dsp7JiraDispatch:seatRule}}).returning();
    await db.insert(activityLog).values({companyId,agentId:seat.id,entityType:"agent",entityId:seat.id,actorId:seatRule.ownerUserId,actorType:"user",action:"dsp7.jira.dispatch.configured",details:seatRule});
    return {...seat,machineId,machineFingerprint};
  }

  it("rechecks the original seat, run and assignee when a started Jira ticket is in progress", async () => {
    const { companyId, projectId } = await seedCompany("CONTINUE");
    const seatRule = { ...rule, projectId, readyStatuses: ["待受理"] };
    const seat = await seedSeat(companyId, seatRule);
    const [task] = await db.insert(issues).values({ companyId, projectId, title: "原任务" }).returning();
    const current = { ...ticket, fields: { ...ticket.fields, status: { name: "处理中", statusCategory: { key: "indeterminate" } } } };
    vi.stubGlobal("fetch", async () => Response.json(current));
    expect(matchesAutoIntake(seatRule, current)).toBe(false);
    const start = () => verifyAutoIntakeStart(db, seat, ticket.key, task.id, "original");
    await db.insert(activityLog).values({
      companyId, agentId: seat.id, actorType: "agent", actorId: seat.id, entityType: "dsp7_jira_claim",
      entityId: ticket.key, action: "dsp7.jira.reserved",
      details: { taskId: task.id, seatId: seat.id, request: "original", jiraBaseUrl: rule.jiraBaseUrl },
    });
    await expect(start()).rejects.toThrow("不能自动开工");
    await db.insert(heartbeatRuns).values({
      companyId, agentId: seat.id, contextSnapshot: { issueId: task.id }, startedAt: new Date(), status: "cancelled",
    });
    await expect(start()).resolves.toBeUndefined();
    current.fields.assignee = { name: "other" };
    await expect(start()).rejects.toThrow("不能自动开工");
  });

  it("replaces only an unregistered request for a former assignee, even when a worker reads a stale search page", async () => {
    const { companyId, projectId } = await seedCompany("REASSIGN");
    const oldRule = {...rule,projectId,jiraAssignee:"old-account"};
    const newRule = {...rule,projectId,jiraAssignee:"new-account"};
    const oldSeat = await seedSeat(companyId,oldRule);
    const newSeat = await seedSeat(companyId,newRule);
    const jiraBaseUrl = rule.jiraBaseUrl;
    const jiraKey = "TEST-30";
    let liveAssignee = oldRule.jiraAssignee;
    const jiraTicket = (name: string) => ({key:jiraKey,fields:{...ticket.fields,assignee:{name}}});
    vi.stubGlobal("fetch",vi.fn(async (url: string) => {
      const jql = new URL(url).searchParams.get("jql");
      if (!jql) return Response.json(jiraTicket(liveAssignee));
      const matches = [oldRule.jiraAssignee,newRule.jiraAssignee].find(name => jql.includes(`assignee = "${name}"`));
      const candidates = matches && (matches === liveAssignee || liveAssignee === newRule.jiraAssignee) ? [jiraTicket(matches)] : [];
      return Response.json({startAt:0,total:candidates.length,issues:candidates});
    }));
    const scan = () => createSeatJiraIntakeScheduler(db)(()=>false);
    await scan();
    const [original] = await db.select().from(issues).where(eq(issues.companyId,companyId));
    expect(original.description).toContain(oldSeat.id);
    liveAssignee = newRule.jiraAssignee;
    await Promise.all([scan(),scan()]);
    const tasks = await db.select().from(issues).where(eq(issues.companyId,companyId));
    expect(tasks).toHaveLength(2);
    expect(tasks.find(task => task.id === original.id)?.status).toBe("cancelled");
    const replacement = tasks.find(task => task.status === "backlog")!;
    expect(replacement.description).toContain(newSeat.id);

    await db.insert(activityLog).values({companyId,agentId:newSeat.id,entityType:"dsp7_jira_claim",entityId:jiraKey,
      actorType:"agent",actorId:newSeat.id,action:"dsp7.jira.reserved",details:{taskId:replacement.id,jiraBaseUrl}});
    liveAssignee = oldRule.jiraAssignee;
    await scan();
    expect(await db.select().from(issues).where(eq(issues.companyId,companyId))).toHaveLength(2);
  });

  it("isolates equal Jira keys from distinct sources and fences source-less legacy reservations", async () => {
    const { companyId, projectId } = await seedCompany("SOURCES");
    const firstSource = rule.jiraBaseUrl;
    const secondSource = "https://other-jira.example";
    vi.stubEnv("PAPERCLIP_JIRA_ALLOWED_ORIGINS",`${firstSource},${secondSource}`);
    const firstSeat = await seedSeat(companyId,{...rule,projectId});
    const secondSeat = await seedSeat(companyId,{...rule,projectId,jiraBaseUrl:secondSource});
    const jiraKey = "TEST-50";
    const legacyKey = "TEST-51";
    const [firstIssue] = await db.insert(issues).values({companyId,title:"已有工单",originId:`${firstSource}:${jiraKey}`}).returning();
    await db.insert(activityLog).values([
      {companyId,agentId:firstSeat.id,entityType:"dsp7_jira_claim",entityId:jiraKey,actorType:"agent",actorId:firstSeat.id,
        action:"dsp7.jira.reserved",details:{taskId:firstIssue.id}},
      {companyId,agentId:firstSeat.id,entityType:"dsp7_jira_claim",entityId:legacyKey,actorType:"agent",actorId:firstSeat.id,
        action:"dsp7.jira.reserved",details:{}},
    ]);
    vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json(new URL(url).pathname.endsWith("/search")
      ? {startAt:0,total:2,issues:[{...ticket,key:jiraKey},{...ticket,key:legacyKey}]}
      : {...ticket,key:jiraKey})));
    await createSeatJiraIntakeScheduler(db)(()=>false);
    const tasks = await db.select().from(issues).where(eq(issues.companyId,companyId));
    expect(tasks.map(task => task.originId)).toEqual(expect.arrayContaining([`${firstSource}:${jiraKey}`,`${secondSource}:${jiraKey}`]));
    expect(tasks).toHaveLength(2);
    const secondIssue = tasks.find(task => task.id !== firstIssue.id)!;
    const app = express();
    app.use(express.json());
    app.use((req,_res,next) => { req.actor={type:"agent",source:"agent_key",agentId:secondSeat.id,companyId}; next(); });
    app.use(dsp7SeatRoutes(db));
    app.use(errorHandler);
    const identity = {seat_id:secondSeat.id,machine_id:secondSeat.machineId,machine_fingerprint:secondSeat.machineFingerprint};
    const reserve = () => request(app).post(`/issues/${secondIssue.id}/dsp7-reservation`).send(identity);
    const response = await reserve();
    expect(response.body).toMatchObject({taskId:secondIssue.id,jiraBaseUrl:secondSource});
    expect(response.status).toBe(200);
    expect((await reserve()).body).toEqual(response.body);
    await expect(findJiraReservation(db,companyId,jiraKey,firstSource)).resolves.toMatchObject({details:{taskId:firstIssue.id}});
    await expect(findJiraReservation(db,companyId,jiraKey,secondSource)).resolves.toMatchObject({details:{taskId:secondIssue.id}});
    await expect(findTaskJiraReservation(db,companyId,jiraKey,secondIssue.id)).resolves.toMatchObject({details:{taskId:secondIssue.id}});
  });
});
