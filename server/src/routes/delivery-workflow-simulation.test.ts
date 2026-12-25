/** Fast isolated rehearsal: real workflow routes, planner, scheduler and PostgreSQL;
 * only Jira I/O and the external seat process boundary are simulated. */
import { createHash, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import express from "express";
import request from "supertest";
import { eq, and } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, analysisExecutions, companies, companyMemberships, companySecrets, deliveryConnections, projects, deliverySnapshots, deliveryWorkflowTemplates, deliveryWorkflows, heartbeatRuns, seatExecutionPermits, issues, activityLog, createDb, type Db } from "@paperclipai/db";
import { DEFAULT_DELIVERY_TEMPLATE, type AnalysisDelivery, type DeliveryPlan, type DeliveryStageRecord, type DeliveryStageReceipt, type DeliveryTemplateDefinition } from "@paperclipai/shared";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
const external = vi.hoisted(() => ({
  wake: vi.fn(),
  cancel: vi.fn(),
  source: vi.fn(),
  sync: vi.fn(),
  assignments: vi.fn(),
  jira: vi.fn()
}));
vi.mock("../services/heartbeat.js", () => ({
  heartbeatService: () => ({
    wakeup: external.wake,
    cancelRun: external.cancel
  })
}));
vi.mock("../services/delivery-automatic-source.js", () => ({
  readAutomaticDeliverySource: external.source
}));
vi.mock("../services/delivery-source-operations.js", async original => ({
  ...(await original<typeof import("../services/delivery-source-operations.js")>()),
  createDeliverySourceOperations: () => ({ sync: external.sync }),
}));
vi.mock("../services/delivery-seat-assignment.js", async original => ({
  ...(await original<typeof import("../services/delivery-seat-assignment.js")>()),
  readDeliveryJiraAssignments: external.assignments
}));
vi.mock("../services/delivery-repair-jira.js", async original => ({
  ...(await original<typeof import("../services/delivery-repair-jira.js")>()),
  repairJiraClient: external.jira
}));
import { deliveryWorkflowRoutes } from "./delivery-workflows.js";
import { deliveryTemplateRoutes } from "./delivery-templates.js";
import { analysisExecutionRoutes } from "./analysis-executions.js";
import { sweepPublishedAnalysisDelivery } from "../services/delivery-analysis-handoff.js";
import { JiraAssigneeReadError } from "../services/delivery-seat-assignment.js";
import { seatPermitService } from "../services/seat-execution-permits.js";
import { assertDeliveryRun, deliveryDigest, reconcileDeliveryWorkflow, startDeliveryRepair } from "../services/delivery-workflows.js";
const support = await getEmbeddedPostgresTestSupport();
const reports: Array<{
  name: string;
  status: string;
  elapsedMs: number;
  events: Array<Record<string, unknown>>;
}> = [];
const origin = "http://jira.fingard.com:6001",
  fingerprint = "f".repeat(64);
const hash = (v: string) => createHash("sha256").update(v).digest("hex");
(support.supported ? describe.sequential : describe.skip)("delivery chain mock rehearsal", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>, db: Db;
  beforeAll(async () => {
    vi.stubEnv("PAPERCLIP_DEPLOYMENT_MODE", "local_trusted");
    // Any accidentally unmocked external request makes the rehearsal fail closed.
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw Error("External network is forbidden during delivery simulation");
    }));
    database = await startEmbeddedPostgresTestDatabase("delivery-simulation-");
    db = createDb(database.connectionString);
  }, 30000);
  afterAll(async () => {
    try {
      if (process.env.PAPERCLIP_DELIVERY_SIMULATION_REPORT) await writeFile(process.env.PAPERCLIP_DELIVERY_SIMULATION_REPORT, JSON.stringify({
        schemaVersion: 1,
        generatedAt: new Date().toISOString(),
        simulated: true,
        productionModified: false,
        real: ["PostgreSQL", "automatic planner", "dependency scheduler", "Jira-account seat selection", "HTTP callbacks", "human inbox", "rework", "acceptance", "audit"],
        mocked: ["Jira source (creation forbidden)", "seat process execution and exit attestation", "human decisions", "artifact content"],
        scenarios: reports
      }, null, 2));
    } finally {
      await database?.cleanup();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });
  async function fixture(name: string, options: {
    repair?: boolean;
    agentReviews?: boolean;
    roleDispatch?: boolean;
    sharedReviewer?: boolean;
    brokenCoder?: boolean;
    designConfirmation?: boolean;
    humanWork?: boolean;
    codingRejection?: "automatic_rework" | "pause";
    busy?: boolean;
    offline?: boolean;
    fromAnalysisPublication?: boolean;
  } = {}) {
    const started = performance.now(),
      report = {
        name,
        status: "running",
        elapsedMs: 0,
        events: [] as Array<Record<string, unknown>>
      };
    reports.push(report);
    const event = (kind: string, details: Record<string, unknown> = {}) => report.events.push({
      kind,
      elapsedMs: Math.round(performance.now() - started),
      ...details
    });
    const companyId = randomUUID(),
      projectId = randomUUID(),
      snapshotId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "SIMULATION " + name,
      issuePrefix: "S" + companyId.slice(0, 6)
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "SIMULATION DSP"
    });
    const seats = new Map<string, {
      id: string;
      machineId: string;
      lease: string;
      config: Record<string, any>;
    }>();
    for (const [account, kind, roles] of [["dev-a", "development", ["system-design", "coding", "bug-fix"]], ["dev-b", "development", ["coding"]], ["reviewer", "development", ["code-review", "design-review"]], ["qa", "qa", ["test-cases", "functional-test"]], ["qa-review", "qa", ["test-case-review"]]] as const) {
      const id = randomUUID(),
        machineId = randomUUID(),
        lease = randomUUID();
      const config = {
        dsp7Transport: "outbound",
        dsp7WebJiraIntake: true,
        dsp7JiraDispatch: {
          enabled: true,
          projectId,
          jiraBaseUrl: origin,
          jiraAssignee: options.roleDispatch ? "server-" + account : account
        },
        dsp7Seat: {
          machineId,
          machineFingerprint: fingerprint,
          ownerUserId: "local-board"
        },
        dsp7HarnessCapabilities: {
          version: 1,
          revision: 1,
          items: [{
            id: kind,
            kind,
            roles: [...roles, ...(options.sharedReviewer && account === "dev-b" ? ["code-review"] : [])],
            root: "/simulation/" + account,
            repository: "git.example/simulation",
            profile: "dsp",
            commit: "a".repeat(40),
            manifestDigest: "b".repeat(64),
            protocolVersion: 1,
            validation: "local-files",
            executionReady: false,
            checkedAt: new Date().toISOString()
          }]
        },
        dsp7SeatPresence: {
          lastSeenAt: options.offline && account === "dev-a" ? new Date(0).toISOString() : new Date().toISOString(),
          state: options.brokenCoder && account === "dev-b" ? "config_error" : options.busy && account === "dev-a" ? "busy" : "idle",
          acceptingWork: true,
          capabilities: ["delivery-flow-v1", "delivery-work-review-v1", "delivery-executor-v1", "delivery-rework-v1", "delivery-auto-repair-v1", "delivery-reuse-repair-v1"]
        }
      };
      await db.insert(agents).values({
        id,
        companyId,
        name: "MOCK " + account,
        role: "engineer",
        status: "idle",
        adapterType: "claude_local",
        adapterConfig: config
      });
      seats.set(account, {
        id,
        machineId,
        lease,
        config
      });
    }
    const definition = structuredClone(DEFAULT_DELIVERY_TEMPLATE);
    for (const policy of Object.values(definition.stages)) policy.entryChecks = ["title"];
    definition.stages["functional-test"].start = "confirmation";
    if (options.humanWork) Object.assign(definition.stages["test-cases"], {
      workExecution: "human",
      workExecutorUserId: "local-board"
    });
    if (options.codingRejection) definition.stages.coding.rejectionHandling = options.codingRejection;
    if (options.agentReviews) {
      Object.assign(definition.stages.design, {
        reviewExecution: "agent",
        review: "none"
      });
      Object.assign(definition.stages["test-cases"], {
        reviewExecution: "agent",
        review: "none"
      });
    }
    if (options.roleDispatch) {
      const id = (account: string) => seats.get(account)!.id;
      definition.stages.design.workSeatIds = [id("dev-a")];
      definition.stages.design.reviewSeatIds = [id("reviewer")];
      definition.stages.coding.workSeatIds = [id("dev-b"), id("dev-a")];
      definition.stages.coding.reviewSeatIds = [id(options.sharedReviewer ? "dev-b" : "reviewer")];
      definition.stages["test-cases"].workSeatIds = [id("qa")];
      definition.stages["test-cases"].reviewSeatIds = [id("qa-review")];
      definition.stages["functional-test"].workSeatIds = [id("qa")];
    }
    if (options.designConfirmation) definition.stages.design.seatReviewConfirmation = { mode: "seat_owner" };
    if (options.repair) definition.automaticRepair = {
      maxCycles: 2,
      jiraProjectKey: "SIM",
      defectIssueTypeId: "1",
      fixIssueTypeId: "2",
      reviewIssueTypeId: "3",
      retestIssueTypeId: "4",
      buildObservationUrl: "https://env.example/simulation/version",
      routes: [{
        module: "payments",
        developmentSeatId: seats.get("dev-a")!.id,
        reviewSeatId: seats.get("reviewer")!.id,
        qaSeatId: seats.get("qa")!.id
      }]
    };
    const environmentReference = "https://env.example/simulation";
    if (options.fromAnalysisPublication) {
      definition.stages.analysis.enabled = true;
      definition.stages["functional-test"].start = "automatic";
      definition.startAfterAnalysisPublication = true;
    }
    const [occupiedRun] = options.busy ? await db.insert(heartbeatRuns).values({
      companyId,
      agentId: seats.get("dev-a")!.id,
      status: "running",
      triggerDetail: "mock occupied seat"
    }).returning() : [];
    const rows = [["系统设计", "dev-a"], ["设计评审", options.agentReviews ? "reviewer" : "dev-a"], ["编码", "dev-a"], ["前端编码", "dev-b"], ["代码评审", "reviewer"], ["详细测试用例编写", "qa"], ["测试用例评审", options.agentReviews ? "qa-review" : "qa"], ["功能测试", "qa"]];
    if (options.repair) rows.push(["功能测试", "qa"]);
    const accounts = new Map(rows.map(([, a], i) => [`SIM-${i + 1}`, a]));
    const source: DeliveryPlan = {
      demandId: snapshotId,
      demandNo: "SIM-" + name,
      title: "模拟付款需求",
      status: "开发中",
      roles: [],
      mains: [{
        key: "SIM-100",
        sourceId: "100",
        title: "模拟主工单"
      }],
      items: rows.map(([type, account], i) => ({
        key: `SIM-${i + 1}`,
        parentKey: "SIM-100",
        title: type,
        type,
        status: "待受理",
        assignee: account,
        scheduled: true
      })),
      scheduleCount: rows.length,
      differences: [],
      fingerprint,
      sourceMode: "online_readonly",
      executionAllowed: false
    };
    const [snapshot] = await db.insert(deliverySnapshots).values({
      id: snapshotId,
      companyId,
      projectId,
      demandNo: source.demandNo,
      sourceOrigin: "https://proj.fingard.com:1888",
      fingerprint,
      collectedAt: new Date(),
      createdByUserId: "local-board",
      plan: source
    }).returning();
    external.sync.mockResolvedValue({ snapshot });
    external.source.mockImplementation(async () => ({
      origin,
      parents: ["SIM-100"],
      items: source.items.map(item => ({
        ...item,
        account: accounts.get(item.key),
        updated: "simulated-v1",
        reviewLinks: []
      }))
    }));
    external.assignments.mockImplementation(async (_db, _c, _p, keys: string[]) => new Map(keys.map(key => [key, {
      account: accounts.get(key),
      displayName: accounts.get(key),
      origin
    }])));
    const dispatches: Array<{
        taskId: string;
        seatId: string;
        runId: string;
        key: string;
      }> = [],
      dispatchByKey = new Map<string, typeof heartbeatRuns.$inferSelect>();
    external.wake.mockImplementation(async (seatId: string, input: any) => {
      if (dispatchByKey.has(input.idempotencyKey)) return dispatchByKey.get(input.idempotencyKey);
      const seat = [...seats.values()].find(s => s.id === seatId)!;
      expect(seat).toBeTruthy();
      const [run] = await db.insert(heartbeatRuns).values({
        companyId,
        agentId: seatId,
        status: "running",
        contextSnapshot: input.contextSnapshot
      }).returning();
      await db.insert(seatExecutionPermits).values({
        companyId,
        agentId: seatId,
        taskId: input.contextSnapshot.taskId,
        runId: run.id,
        machineId: seat.machineId,
        leaseHash: hash(seat.lease),
        expiresAt: new Date(Date.now() + 600000)
      });
      dispatchByKey.set(input.idempotencyKey, run);
      dispatches.push({
        taskId: input.contextSnapshot.taskId,
        seatId,
        runId: run.id,
        key: input.idempotencyKey
      });
      event("seat-dispatched", {
        taskId: input.contextSnapshot.taskId,
        seat: [...seats].find(([, s]) => s.id === seatId)![0]
      });
      return run;
    });
    const jiraSpecs: Array<any> = [],
      jiraByMarker = new Map<string, string>();
    external.jira.mockImplementation(async () => ({
      origin,
      find: async (spec: any) => jiraByMarker.get(spec.marker) ?? null,
      create: async (spec: any) => {
        const key = "SIM-" + (200 + jiraSpecs.length);
        jiraSpecs.push(spec);
        jiraByMarker.set(spec.marker, key);
        accounts.set(key, spec.account);
        event("mock-jira-created", {
          key,
          account: spec.account
        });
        return key;
      }
    }));
    function app(userId = "local-board", seatId?: string) {
      const a = express();
      a.use(express.json());
      a.use((req, _res, next) => {
        req.actor = seatId ? {
          type: "agent",
          source: "agent_key",
          agentId: seatId,
          companyId,
          companyIds: [companyId]
        } : {
          type: "board",
          source: "session",
          userId,
          companyIds: [companyId],
          memberships: userId === "local-board" ? [{
            companyId,
            membershipRole: "admin",
            status: "active"
          }] : []
        };
        next();
      });
      a.use(deliveryTemplateRoutes(db));
      a.use(deliveryWorkflowRoutes(db));
      a.use(analysisExecutionRoutes(db));
      a.use((err: any, _req: any, res: any, _next: any) => res.status(err.status ?? 500).json({
        error: err.message
      }));
      return a;
    }
    const base = `/companies/${companyId}/delivery-workflows`;
    const published = await request(app()).post(`/companies/${companyId}/delivery-templates`).send({
      projectId,
      expectedRevision: 0,
      definition
    });
    expect(published.status, published.text).toBe(201);
    let id: string;
    if (options.fromAnalysisPublication) {
      const analysisId = randomUUID();
      const delivery = { inputDigest: hash("analysis-input"), handoffDigest: hash("analysis-handoff") } as AnalysisDelivery;
      await db.insert(issues).values({ id: analysisId, companyId, projectId, title: "模拟分析" });
      await db.insert(analysisExecutions).values({
        id: analysisId, companyId, projectId, demandNo: source.demandNo,
        seatId: seats.get("dev-a")!.id, ownerUserId: "local-board", createdBy: "local-board",
        requestId: randomUUID(), title: "模拟分析", brief: "正式发布后启动", state: "local_completed", delivery,
      });
      const [secret] = await db.insert(companySecrets).values({ companyId, name: "Simulation source", key: "simulation_source" }).returning();
      await db.insert(deliveryConnections).values({ companyId, projectId, organizationId: "1", credentialSecretId: secret.id });
      await db.insert(companyMemberships).values({
        companyId, principalType: "user", principalId: "local-board", membershipRole: "admin", status: "active",
      });
      const registered = await request(app()).post(`/companies/${companyId}/analysis-executions/${analysisId}/publication`).send({
        url: origin + "/browse/SIM-100", note: "已核验当前分析版本及正式交付材料",
        inputDigest: delivery.inputDigest, handoffDigest: delivery.handoffDigest, attest: true,
      });
      expect(registered.status, registered.text).toBe(200);
      await sweepPublishedAnalysisDelivery(db);
      const pending = (await db.select().from(analysisExecutions).where(eq(analysisExecutions.id, analysisId)))[0].publication!;
      if (pending.deliveryStart?.state !== "pending") throw new Error("Expected a pending analysis delivery start");
      expect(pending.deliveryStart.message).toContain("项目模板授权");
      expect(await db.select().from(deliveryWorkflows).where(eq(deliveryWorkflows.companyId, companyId))).toHaveLength(0);
      const blockers = await request(app()).get(base + "/pending-actions?scope=company");
      expect(blockers.status, blockers.text).toBe(200);
      expect(blockers.body.analysisStartBlockers).toEqual([expect.objectContaining({ taskId: analysisId, reason: pending.deliveryStart.message })]);
      const nonAdmin = await request(app("member")).get(base + "/pending-actions?scope=company");
      expect(nonAdmin.status).toBe(403);

      definition.analysisPublicationRepairGrant = { environmentReference };
      const organizationGrant = await request(app()).post(`/companies/${companyId}/delivery-templates`).send({
        expectedRevision: 0, definition,
      });
      expect(organizationGrant.status, organizationGrant.text).toBe(400);
      const authorized = await request(app()).post(`/companies/${companyId}/delivery-templates`).send({
        projectId, expectedRevision: 1, definition,
      });
      expect(authorized.status, authorized.text).toBe(201);
      await db.update(analysisExecutions).set({ publication: {
        ...pending, deliveryStart: { ...pending.deliveryStart, nextAttemptAt: 0 },
      } }).where(eq(analysisExecutions.id, analysisId));
      await Promise.all([sweepPublishedAnalysisDelivery(db), sweepPublishedAnalysisDelivery(db)]);
      const [started] = await db.select().from(analysisExecutions).where(eq(analysisExecutions.id, analysisId));
      expect(started.publication?.deliveryStart, JSON.stringify(started.publication?.deliveryStart)).toMatchObject({ state: "started" });
      const workflows = await db.select().from(deliveryWorkflows).where(eq(deliveryWorkflows.companyId, companyId));
      expect(workflows).toHaveLength(1);
      const [created] = workflows;
      id = created.id;
      expect(created.config).toMatchObject({ automaticRepairAuthorized: true, environmentReference, template: { revision: 2 } });
      expect(created.stages[0]).toMatchObject({ stage: "analysis", state: "done" });
      expect((await request(app()).get(base + "/pending-actions?scope=company")).body.analysisStartBlockers).toEqual([]);
      const audit = await db.select().from(activityLog).where(and(eq(activityLog.companyId, companyId), eq(activityLog.entityId, id)));
      expect(audit).toContainEqual(expect.objectContaining({
        action: "delivery.workflow.started", details: expect.objectContaining({ automaticRepairAuthorization: "project_template" }),
      }));
    } else {
      const input = { snapshotId, environmentReference };
      const preview = await request(app()).post(base + "/plan").send(input);
      expect(preview.status, preview.text).toBe(200);
      expect(preview.body.ready, JSON.stringify(preview.body.blockers)).toBe(true);
      expect(preview.body.nodes).toHaveLength(rows.length);
      for (const node of preview.body.nodes.filter((n: any) => n.mode === "seat")) {
        const coding = options.roleDispatch && node.stage === "coding" && !node.reviewWorkKeys;
        const account = options.sharedReviewer && node.stage === "coding" ? (coding ? "dev-a" : "dev-b")
          : coding ? (!options.brokenCoder && node.jiraKey === "SIM-3" ? "dev-b" : "dev-a") : accounts.get(node.jiraKey)!;
        expect(node.seatId).toBe(seats.get(account)!.id);
      }
      const created = await request(app()).post(base + "/automatic-start").send({
        requestId: randomUUID(), plan: input, expectedDigest: preview.body.digest,
        authorized: true, automaticRepairAuthorized: !!options.repair,
      });
      expect(created.status, created.text).toBe(201);
      id = created.body.id;
    }
    const flow = async () => (await db.select().from(deliveryWorkflows).where(eq(deliveryWorkflows.id, id)))[0]!;
    const initialTaskCount = options.repair
      ? (await db.select({ id: issues.id }).from(issues).where(eq(issues.companyId, companyId))).length
      : 0;
    const tick = async () => {
      await reconcileDeliveryWorkflow(db, id);
      return flow();
    };
    const inbox = async () => {
      const r = await request(app()).get(base + "/pending-actions");
      expect(r.status, r.text).toBe(200);
      return r.body.actions.filter((a: any) => a.workflowId === id);
    };
    const machine = (s: DeliveryStageRecord) => {
      const seat = [...seats.values()].find(seat => seat.id === s.seatId)!;
      return {
        seat_id: s.seatId,
        machine_id: seat.machineId,
        machine_fingerprint: fingerprint,
        lease: seat.lease
      };
    };
    const callback = (s: DeliveryStageRecord, suffix: string, body: object = {}) => request(app("local-board", s.seatId)).post(`/agents/${s.seatId}/delivery-runs/${s.runId}/${suffix}`).send({
      ...machine(s),
      ...body
    });
    async function context(s: DeliveryStageRecord) {
      const r = await callback(s, "context");
      expect(r.status, r.text).toBe(200);
      return r.body;
    }
    async function complete(s: DeliveryStageRecord, extra: Partial<DeliveryStageReceipt> = {}, exit = true) {
      expect(s.runId).toBeTruthy();
      const round = s.reworkHistory?.length ?? 0,
        digest = hash(`${s.taskId}:${s.runId}:${round}`);
      const artifact = {
        path: "result.md",
        sha256: digest,
        downloadUrl: `${origin}/secure/attachment/1/${s.taskId}-${round}.md`
      };
      const receipt: DeliveryStageReceipt = {
        protocolVersion: 1,
        taskId: s.taskId,
        runId: s.runId!,
        stage: s.stage,
        jiraKey: s.jiraKey!,
        inputDigest: s.inputDigest,
        stateDigest: digest,
        trackerReceiptId: "mock-" + s.taskId,
        jiraReference: origin + "/browse/" + s.jiraKey,
        artifacts: [artifact],
        ...extra
      };
      if (s.intent === "code-review" && !extra.codeReview) receipt.codeReview = {
        decision: "passed",
        reviewedVersionDigest: deliveryDigest({
          inputDigest: s.inputDigest,
          workKeys: s.reviewWorkKeys
        }),
        sourcePath: artifact.path,
        sourceSha256: artifact.sha256
      };
      if (s.intent === "design-review" || s.intent === "test-case-review") receipt.domainReview = {
        decision: "passed",
        reviewedVersionDigest: deliveryDigest({
          inputDigest: s.inputDigest,
          workKeys: s.reviewWorkKeys
        }),
        sourcePath: artifact.path,
        sourceSha256: artifact.sha256
      };
      if (s.stage === "functional-test" && !extra.testResults) {
        receipt.artifacts = [{
          ...artifact,
          path: "execution-records.md"
        }];
        receipt.testResults = {
          total: 2,
          passed: 2,
          failed: 0,
          blocked: 0,
          skipped: 0,
          testedVersion: s.expectedBuild?.version ?? "mock-build-1",
          sourcePath: "execution-records.md",
          sourceSha256: digest
        };
      }
      const r = await callback(s, "delivery", {
        receipt
      });
      expect(r.status, r.text).toBe(200);
      expect((await callback(s, "delivery", {
        receipt
      })).status).toBe(200);
      await db.update(heartbeatRuns).set({
        status: "succeeded"
      }).where(eq(heartbeatRuns.id, s.runId!));
      await tick();
      expect((await flow()).stages.find(n => n.taskId === s.taskId)!.state).not.toBe("done");
      if (exit) await db.update(seatExecutionPermits).set({
        treeStopVerifiedAt: new Date()
      }).where(eq(seatExecutionPermits.runId, s.runId!));
      event("mock-result", {
        node: s.jiraKey,
        intent: s.intent ?? "work",
        round,
        result: receipt.testResults?.failed ? "failed" : receipt.codeReview?.decision ?? "passed"
      });
      return receipt;
    }
    async function human(s: DeliveryStageRecord, decision: "approve" | "reject" = "approve", note = "已核对当前模拟交付") {
      const body = {
        taskId: s.taskId,
        digest: s.inputDigest,
        decision,
        reference: origin + "/browse/" + s.jiraKey,
        note,
        ...(!s.reviewWorkKeys ? {
          manualDelivery: {
            version: "mock-human-" + (s.reworkHistory?.length ?? 0),
            artifactReferences: [origin + "/secure/attachment/1/mock.md"]
          }
        } : {})
      };
      const r = await request(app()).post(base + `/${id}/review`).send(body);
      expect(r.status, r.text).toBe(200);
      expect((await inbox()).some((a: any) => a.taskId === s.taskId)).toBe(false);
      event("mock-human-decision", {
        node: s.jiraKey,
        decision,
        note
      });
      return body;
    }
    async function finish() {
      for (let i = 0; i < 40; i++) {
        const f = await tick();
        if (f.state === "acceptance") return f;
        expect(f.state, f.message ?? "").toBe("active");
        for (const s of f.stages.filter(s => s.state !== "done")) {
          const actions = await inbox();
          const confirm = actions.find((a: any) => a.taskId === s.taskId && a.kind === "confirm-start");
          if (confirm) {
            const current = (await flow()).stages.find(node => node.taskId === s.taskId)!;
            expect(current.inputDigest).toMatch(/^[a-f0-9]{64}$/);
            const r = await request(app()).post(base + `/${id}/confirm-start`).send({
              taskId: s.taskId,
              inputDigest: current.inputDigest
            });
            expect(r.status, r.text).toBe(200);
            event("mock-start-confirmed", {
              node: s.jiraKey
            });
          } else if (s.executionMode === "human" && s.state === "review") await human(s);else if (s.runId && !s.receipt) {
            const ctx = await context(s);
            expect(ctx.upstream.length).toBeGreaterThanOrEqual(s.dependsOn?.length ?? 0);
            await complete(s);
          }
        }
      }
      throw Error("Simulation exceeded 40 scheduler ticks: " + JSON.stringify(await flow()));
    }
    async function accept() {
      const f = await flow();
      expect(f.state).toBe("acceptance");
      expect(f.stages.every(s => s.state === "done")).toBe(true);
      expect((await inbox()).map((a: any) => a.kind)).toEqual(["accept"]);
      const r = await request(app()).post(base + `/${id}/accept`).send({
        fingerprint: f.config.entryScope?.acceptanceDigest ?? fingerprint,
        reference: "https://formal.example/simulation/accepted",
        note: "MOCK 正式验收通过"
      });
      expect(r.status, r.text).toBe(200);
      expect((await flow()).state).toBe("completed");
      expect(await inbox()).toEqual([]);
      const before = dispatches.length;
      await Promise.all([tick(), tick()]);
      expect(dispatches).toHaveLength(before);
      const tasks = await db.select().from(issues).where(eq(issues.companyId, companyId));
      expect(tasks.filter(t => f.stages.some(s => s.taskId === t.id)).every(t => t.status === "done")).toBe(true);
      if (options.repair) {
        expect(tasks).toHaveLength(initialTaskCount);
        expect(f.stages).toHaveLength(rows.length + Number(!!options.fromAnalysisPublication));
      }
      const [template] = await db.select().from(deliveryWorkflowTemplates).where(eq(deliveryWorkflowTemplates.id, f.config.template!.id));
      expect(template.definition).toEqual(definition);
      const audit = await db.select().from(activityLog).where(and(eq(activityLog.companyId, companyId), eq(activityLog.action, "delivery.workflow.accepted")));
      expect(audit).toHaveLength(1);
      expect(vi.mocked(fetch)).not.toHaveBeenCalled();
      event("accepted", {
        nodeCount: f.stages.length,
        dispatchCount: dispatches.length,
        jiraWrites: jiraSpecs.length
      });
      finishReport();
    }
    function finishReport() {
      report.status = "passed";
      report.elapsedMs = Math.round(performance.now() - started);
    }
    event("planned-and-started", {
      nodes: rows.length,
      seats: seats.size
    });
    return {
      id,
      companyId,
      projectId,
      snapshotId,
      app,
      base,
      flow,
      tick,
      inbox,
      context,
      callback,
      complete,
      human,
      finish,
      finishReport,
      accept,
      seats,
      dispatches,
      jiraSpecs,
      event,
      definition,
      occupiedRun
    };
  }
  async function presence(f: Awaited<ReturnType<typeof fixture>>, online: boolean) {
    const seat = f.seats.get("dev-a")!;
    await db.update(agents).set({
      adapterConfig: {
        ...seat.config,
        dsp7SeatPresence: {
          ...seat.config.dsp7SeatPresence,
          lastSeenAt: online ? new Date().toISOString() : new Date(0).toISOString(),
          state: online ? "idle" : "offline"
        }
      }
    }).where(eq(agents.id, seat.id));
    f.event(online ? "seat-online" : "seat-offline", {
      seat: "dev-a"
    });
  }
  it("waits for an offline seat before dispatch and automatically continues on the same seat after reconnect", async () => {
    const f = await fixture("offline-before-dispatch", {
      offline: true
    });
    const initial = (await f.flow()).stages[0];
    await f.tick();
    await f.tick();
    expect(f.dispatches).toHaveLength(0);
    expect((await f.flow()).stages[0].runId).toBeNull();
    expect(await f.inbox()).toEqual([]);
    await presence(f, true);
    await f.tick();
    await f.tick();
    const resumed = (await f.flow()).stages[0];
    expect(resumed.taskId).toBe(initial.taskId);
    expect(resumed.seatId).toBe(initial.seatId);
    expect(resumed.runId).toBeTruthy();
    expect(f.dispatches).toHaveLength(1);
    f.event("offline-queue-resumed-on-original-seat");
    await f.finish();
    await f.accept();
  }, 30000);
  it("renews the original permit during Jira outages and stops on verified reassignment", async () => {
    const f = await fixture("unavailable-assignee");
    await f.tick();
    const stage = (await f.flow()).stages[0];
    const seat = [...f.seats.values()].find(s => s.id === stage.seatId)!;
    const identity = { companyId: f.companyId, runId: stage.runId!, agentId: seat.id, machineId: seat.machineId, lease: seat.lease };
    const service = seatPermitService(db);
    const previous = external.assignments.getMockImplementation()!;
    try {
      for (const upstreamStatus of [401, 403, 404, 429, 503, undefined]) {
        const error = new JiraAssigneeReadError(origin, 503, "lookup failed", upstreamStatus);
        external.assignments.mockRejectedValue(error);
        await expect(assertDeliveryRun(db, f.companyId, seat.id, stage.runId!, "initial")).rejects.toBe(error);
        expect(await service.renew(identity)).toMatchObject({alive: true});
        expect((await f.callback(stage, "context")).status).toBe(200);
      }
      external.assignments.mockResolvedValue(new Map([[stage.jiraKey, {origin, account:"another-owner", displayName:"other"}]]));
      expect(await service.renew(identity)).toMatchObject({alive: false, reason: "execution_configuration_changed"});
      expect(f.dispatches).toHaveLength(1);
    } finally {
      external.assignments.mockImplementation(previous);
    }
    f.event("permit-stopped-after-verified-reassignment");
    f.finishReport();
  });
  it("preserves a live run and its answered question across a connection loss without duplicate dispatch", async () => {
    const f = await fixture("offline-live-run");
    await f.tick();
    const original = (await f.flow()).stages[0];
    expect(original.runId).toBeTruthy();
    const question = {
      text: "断线前确认付款重试范围",
      digest: hash("offline-question")
    };
    expect((await f.callback(original, "question", question)).status).toBe(200);
    await presence(f, false);
    const before = f.dispatches.length;
    for (let i = 0; i < 3; i++) await f.tick();
    expect(f.dispatches).toHaveLength(before);
    expect((await f.flow()).stages[0].runId).toBe(original.runId);
    expect((await f.flow()).stages.slice(1).every(s => !s.runId)).toBe(true);
    const answer = await request(f.app()).post(f.base + `/${f.id}/answer`).send({
      taskId: original.taskId,
      digest: question.digest,
      answer: "按原流水号幂等重试"
    });
    expect(answer.status, answer.text).toBe(200);
    expect((await f.flow()).stages[0]).toMatchObject({ state: "waiting", message: "已保存答复，等待原席位领取" });
    expect(await f.inbox()).toEqual([]);
    await presence(f, true);
    await f.tick();
    expect((await f.callback(original, "question", { ...question, awaitReceipt: true })).body.answer).toBe("按原流水号幂等重试");
    expect((await f.flow()).stages[0].state).toBe("waiting");
    expect((await f.callback(original, "question", { ...question, received: true, digest: hash("obsolete") })).status).toBe(409);
    for (let attempt = 0; attempt < 2; attempt++)
      expect((await f.callback(original, "question", { ...question, received: true })).status).toBe(200);
    const continued = (await f.flow()).stages[0];
    expect(continued.state).toBe("running");
    expect(continued.question?.receivedByRunId).toBe(original.runId);
    expect(continued.waitingSince).toBeUndefined();
    expect(continued.runId).toBe(original.runId);
    expect(continued.dispatchId).toBe(original.dispatchId);
    await f.complete(continued);
    f.event("original-run-continued-with-persisted-answer");
    await f.finish();
    await f.accept();
  }, 30000);
  it("requires verified old-process exit and administrator retry after an offline run terminates", async () => {
    const f = await fixture("offline-terminated-run");
    await f.tick();
    const original = (await f.flow()).stages[0];
    const question = { text: "继续 P5？", digest: hash("P5") };
    expect((await f.callback(original, "question", question)).status).toBe(200);
    expect((await request(f.app()).post(f.base + "/" + f.id + "/answer").send({taskId:original.taskId, digest:question.digest, answer:"A"})).status).toBe(200);
    await presence(f, false);
    await db.update(heartbeatRuns).set({
      status: "failed",
      finishedAt: new Date(),
    }).where(eq(heartbeatRuns.id, original.runId!));
    await f.tick();
    expect((await f.flow()).stages[0].state).toBe("interrupted");
    expect((await f.inbox()).map((action: any) => action.kind)).toEqual(["recovery"]);
    await presence(f, true);
    const before = f.dispatches.length;
    await f.tick();
    expect(f.dispatches).toHaveLength(before);
    const retry = () => request(f.app()).post(f.base + `/${f.id}/retry`).send({
      taskId: original.taskId
    });
    expect((await retry()).status).toBe(409);
    await db.update(seatExecutionPermits).set({
      treeStopVerifiedAt: new Date()
    }).where(eq(seatExecutionPermits.runId, original.runId!));
    // A previous client retry cleared the presentation message. This legacy row
    // still holds the original authenticated answer and has no receipt field.
    const legacy = await f.flow();
    legacy.stages[0].message = null;
    delete legacy.stages[0].question!.receivedByRunId;
    await db.update(deliveryWorkflows).set({stages:legacy.stages}).where(eq(deliveryWorkflows.id,f.id));
    const restored = await retry();
    expect(restored.status, restored.text).toBe(200);
    await f.tick();
    await f.tick();
    const resumed = (await f.flow()).stages[0];
    expect(resumed.taskId).toBe(original.taskId);
    expect(resumed.seatId).toBe(original.seatId);
    expect(resumed.runId).not.toBe(original.runId);
    expect(resumed.dispatchId).not.toBe(original.dispatchId);
    expect(resumed.resumeCount).toBe(1);
    expect((await f.callback(resumed, "question", {...question, awaitReceipt:true})).body.answer).toBe("A");
    const stale = await f.callback(original, "context");
    expect([404, 409]).toContain(stale.status);
    f.event("terminated-run-recovered-with-new-grant");
    await f.finish();
    await f.accept();
  }, 30000);
  it("completes mixed human/Agent nodes with questions, busy-seat waiting, parallel join and design rework", async () => {
    const f = await fixture("mixed", {
      humanWork: true,
      busy: true
    });
    expect(await f.inbox()).toEqual([]);
    expect((await request(f.app()).post(f.base + `/${f.id}/accept`).send({
      fingerprint,
      reference: "https://formal.example/early",
      note: "too early"
    })).status).toBe(409);
    const seat = f.seats.get("dev-a")!;
    await db.update(agents).set({
      adapterConfig: {
        ...seat.config,
        dsp7SeatPresence: {
          ...seat.config.dsp7SeatPresence,
          state: "busy"
        }
      }
    }).where(eq(agents.id, seat.id));
    await f.tick();
    expect(f.dispatches).toHaveLength(0);
    expect(await f.inbox()).toEqual([]);
    f.event("busy-seat-waited");
    await db.update(heartbeatRuns).set({
      status: "succeeded"
    }).where(eq(heartbeatRuns.id, f.occupiedRun!.id));
    await db.update(agents).set({
      adapterConfig: {
        ...seat.config,
        dsp7SeatPresence: {
          ...seat.config.dsp7SeatPresence,
          state: "idle"
        }
      }
    }).where(eq(agents.id, seat.id));
    await f.tick();
    await f.tick();
    expect(f.dispatches).toHaveLength(1);
    let s = (await f.flow()).stages[0];
    const initialDesign = structuredClone(s);
    const q = {
      text: "付款失败后是否需要幂等重试？",
      digest: hash("mock-question")
    };
    expect((await f.callback(s, "question", q)).body.answer).toBeNull();
    expect((await f.inbox()).map((a: any) => a.kind)).toEqual(["answer"]);
    expect((await request(f.app("other")).post(f.base + `/${f.id}/answer`).send({
      taskId: s.taskId,
      digest: q.digest,
      answer: "invalid"
    })).status).toBe(403);
    expect((await request(f.app()).post(f.base + `/${f.id}/answer`).send({
      taskId: s.taskId,
      digest: hash("stale"),
      answer: "invalid"
    })).status).toBe(409);
    const answer = "需要按业务流水号幂等重试，避免重复付款";
    expect((await request(f.app()).post(f.base + `/${f.id}/answer`).send({
      taskId: s.taskId,
      digest: q.digest,
      answer
    })).status).toBe(200);
    expect((await f.callback(s, "question", q)).body.answer).toBe(answer);
    expect(await f.inbox()).toEqual([]);
    f.event("question-round-trip", {
      question: q.text,
      answer
    });
    await f.complete(s);
    await f.tick();
    await f.tick();
    let flow = await f.flow();
    s = flow.stages.find(s => s.jiraKey === "SIM-2")!;
    expect(s.state).toBe("review");
    expect(flow.stages.filter(s => s.stage === "coding").every(s => !s.runId)).toBe(true);
    const rejected = await f.human(s, "reject", "设计缺少付款幂等处理，请研发补充异常与重试设计");
    await f.tick();
    await f.tick();
    flow = await f.flow();
    const rework = flow.stages[0];
    expect(rework.taskId).toBe(initialDesign.taskId);
    expect(rework.seatId).toBe(seat.id);
    expect(rework.runId).not.toBe(initialDesign.runId);
    expect((await f.context(rework)).stage.reworkHistory[0].rejection.note).toContain("幂等");
    f.event("rejection-delivered-to-original-seat");
    expect((await request(f.app()).post(f.base + `/${f.id}/review`).send({
      ...rejected,
      decision: "approve"
    })).status).toBe(409);
    await f.complete(rework);
    await f.tick();
    await f.tick();
    await f.human((await f.flow()).stages.find(s => s.jiraKey === "SIM-2")!);
    await f.tick();
    flow = await f.flow();
    const coding = flow.stages.filter(s => s.stage === "coding" && !s.intent);
    expect(coding).toHaveLength(2);
    expect(coding.every(s => s.runId)).toBe(true);
    expect(new Set(coding.map(s => s.seatId)).size).toBe(2);
    await f.complete(coding[0]);
    await f.tick();
    expect((await f.flow()).stages.find(s => s.intent === "code-review")!.runId).toBeNull();
    await f.complete(coding[1]);
    await f.tick();
    await f.tick();
    const review = (await f.flow()).stages.find(s => s.intent === "code-review")!;
    expect(review.runId).toBeTruthy();
    expect(coding.every(s => s.seatId !== review.seatId)).toBe(true);
    expect((await f.context(review)).upstream.filter((s: any) => s.stage === "coding")).toHaveLength(2);
    f.event("parallel-join-and-independent-review");
    await f.finish();
    await f.accept();
  }, 30000);
  it("routes a full chain to independent seats on one machine despite distinct source assignees", async () => {
    const f = await fixture("role-dispatch", {agentReviews:true, roleDispatch:true});
    await f.finish();
    await f.accept();
  }, 30000);
  it("skips a fresh heartbeat with configuration errors for both preview and startup", async () => {
    const f = await fixture("broken-coder", {agentReviews:true, roleDispatch:true, brokenCoder:true});
    const coding = (await f.flow()).stages.filter(stage => stage.stage === "coding" && !stage.reviewWorkKeys);
    expect(coding.map(stage => stage.seatId)).toEqual([f.seats.get("dev-a")!.id, f.seats.get("dev-a")!.id]);
  }, 30000);
  it("reserves the only independent reviewer across both coding tickets", async () => {
    const f = await fixture("reserve-review", {agentReviews:true, roleDispatch:true, sharedReviewer:true});
    const coding = (await f.flow()).stages.filter(stage => stage.stage === "coding");
    expect(coding.filter(stage => !stage.reviewWorkKeys).map(stage => stage.seatId))
      .toEqual([f.seats.get("dev-a")!.id, f.seats.get("dev-a")!.id]);
    expect(coding.find(stage => stage.reviewWorkKeys)?.seatId).toBe(f.seats.get("dev-b")!.id);
  }, 30000);
  it("completes all Agent review nodes and human final acceptance", async () => {
    const f = await fixture("agent-reviews", {
      agentReviews: true
    });
    await f.finish();
    expect((await f.flow()).stages.filter(s => s.executionMode === "human")).toHaveLength(0);
    await f.accept();
  }, 30000);
  it("gates coding on confirmation of the current seat review, including after rework", async () => {
    const f = await fixture("seat-result-confirmation", { agentReviews: true, designConfirmation: true });
    const design = (await f.tick()).stages.find(stage => stage.jiraKey === "SIM-1")!;
    await f.complete(design);
    await f.tick();
    const review = (await f.tick()).stages.find(stage => stage.jiraKey === "SIM-2")!;
    expect(review).toMatchObject({ seatReviewConfirmation: true, reviewerUserId: "local-board" });
    await f.complete(review);
    const waiting = await f.tick();
    const reviewed = waiting.stages.find(stage => stage.taskId === review.taskId)!;
    expect(reviewed.state).toBe("review");
    expect(waiting.stages.filter(stage => stage.stage === "coding").every(stage => !stage.runId)).toBe(true);
    expect(await f.inbox()).toContainEqual(expect.objectContaining({
      taskId: review.taskId, kind: "review", actionLabel: "确认席位评审结果",
    }));
    const endpoint = f.base + `/${f.id}/review`;
    const reject = { taskId: review.taskId, digest: reviewed.receiptDigest, decision: "reject", note: "请补齐超时重试设计" };
    expect((await request(f.app()).post(endpoint).send(reject)).status).toBe(200);
    await f.tick();
    const reopened = (await f.tick()).stages.find(stage => stage.taskId === design.taskId)!;
    expect(reopened.runId).not.toBe(design.runId);
    expect(reopened.seatId).toBe(design.seatId);
    await f.complete(reopened);
    await f.tick();
    const rereview = (await f.tick()).stages.find(stage => stage.taskId === review.taskId)!;
    await f.complete(rereview);
    const current = (await f.tick()).stages.find(stage => stage.taskId === review.taskId)!;
    const approve = { ...reject, decision: "approve", note: "已确认当前席位评审结果" };
    expect((await request(f.app()).post(endpoint).send(approve)).status).toBe(409);
    expect((await request(f.app()).post(endpoint).send({ ...approve, digest: current.receiptDigest })).status).toBe(200);
    await f.tick();
    const coding = (await f.tick()).stages.filter(stage => stage.stage === "coding" && !stage.intent);
    expect(coding.every(stage => !!stage.runId)).toBe(true);
    await f.finish();
    await f.accept();
  }, 30000);
  it("returns live coding to an already approved original design and waits for the new approval", async () => {
    const f = await fixture("coding-design-rework", { agentReviews: true, designConfirmation: true });
    async function stage(key: string) {
      return (await f.flow()).stages.find(node => node.jiraKey === key)!;
    }
    async function confirm() {
      const review = await stage("SIM-2");
      const approved = await request(f.app()).post(f.base + `/${f.id}/review`).send({
        taskId: review.taskId, digest: review.receiptDigest, decision: "approve", note: "确认当前设计评审",
      });
      expect(approved.status, approved.text).toBe(200);
    }
    await f.tick();
    const originalDesign = await stage("SIM-1");
    await f.complete(originalDesign);
    await f.tick();
    await f.tick();
    await f.complete(await stage("SIM-2"));
    await f.tick();
    await confirm();
    const originalReview = await stage("SIM-2");
    await f.tick();
    await f.tick();
    const coding = await stage("SIM-3");
    const parallelCoding = await stage("SIM-4");
    expect(coding.runId).toBeTruthy();
    expect(parallelCoding.runId).toBeTruthy();
    const { designReworkTargets } = await f.context(coding);
    expect(designReworkTargets).toEqual([{
      designTaskId: originalDesign.taskId, jiraKey: "SIM-1",
      designDigest: (await stage("SIM-1")).receiptDigest,
    }]);
    const input = {
      designTaskId: originalDesign.taskId, designDigest: designReworkTargets[0].designDigest,
      inputDigest: coding.inputDigest, note: "现有设计遗漏重复付款回滚，请补齐幂等和回滚边界",
    };
    const wrong = await f.callback(coding, "design-rework", { request: { ...input, designDigest: "0".repeat(64) } });
    expect(wrong.status).toBe(409);
    const accepted = await f.callback(coding, "design-rework", { request: input });
    expect(accepted.status, accepted.text).toBe(200);
    expect((await stage("SIM-3")).pendingDesignRework?.designTaskId).toBe(originalDesign.taskId);
    expect((await f.callback(coding, "design-rework", { request: input })).status).toBe(409);
    expect((await f.callback(parallelCoding, "context")).status).toBe(409);

    external.cancel.mockImplementation(async (runId: string) => {
      await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date() })
        .where(eq(heartbeatRuns.id, runId));
    });
    try {
      await f.tick();
      expect(external.cancel).toHaveBeenCalledWith(coding.runId, "Delivery paused for upstream design rework", { suppressImmediateRecovery: true });
      expect(external.cancel).toHaveBeenCalledWith(parallelCoding.runId, "Delivery paused for upstream design rework", { suppressImmediateRecovery: true });
      await f.tick();
      expect((await stage("SIM-1")).runId).toBe(originalDesign.runId);
      for (const runId of [coding.runId!, parallelCoding.runId!])
        await db.update(seatExecutionPermits).set({ treeStopVerifiedAt: new Date() }).where(eq(seatExecutionPermits.runId, runId));
      await f.tick();
      expect((await stage("SIM-3")).pendingDesignRework).toBeUndefined();
      const reopened = await stage("SIM-1");
      expect(reopened).toMatchObject({ taskId: originalDesign.taskId, seatId: originalDesign.seatId });
      expect(reopened.reworkHistory?.[0]).toMatchObject({ kind: "upstream_design", designTaskId: originalDesign.taskId, rejection: { note: input.note } });
      expect((await stage("SIM-2")).reworkHistory?.[0].previous.review?.decision).toBe("approve");
      expect((await stage("SIM-2")).review).toBeNull();
      expect((await stage("SIM-3")).runId).toBeNull();

      await f.tick();
      await f.complete(await stage("SIM-1"));
      await f.tick();
      await f.tick();
      await f.complete(await stage("SIM-2"));
      await f.tick();
      expect((await stage("SIM-3")).runId).toBeNull();
      expect((await request(f.app()).post(f.base + `/${f.id}/review`).send({
        taskId: originalReview.taskId, digest: originalReview.receiptDigest, decision: "approve", note: "旧轮确认请求",
      })).status).toBe(409);
      await confirm();
      await f.tick();
      await f.tick();
      const resumed = await stage("SIM-3");
      expect(resumed).toMatchObject({ taskId: coding.taskId, seatId: coding.seatId });
      expect(resumed.runId).toBeTruthy();
      expect(resumed.runId).not.toBe(coding.runId);
      expect((await f.context(resumed)).stage.reworkHistory[0].rejection.note).toBe(input.note);
      await f.finish();
      await f.accept();
    } finally {
      external.cancel.mockReset();
    }
  }, 30000);
  it.each(["automatic_rework", "pause"] as const)("handles normal code review rejection with %s and preserves the original coding seats", async policy => {
    const f = await fixture("code-review-" + policy, {
      codingRejection: policy
    });
    let review: DeliveryStageRecord | undefined;
    for (let i = 0; i < 25; i++) {
      const flow = await f.tick();
      review = flow.stages.find(s => s.intent === "code-review");
      if (review?.runId) break;
      for (const s of flow.stages.filter(s => s.state !== "done")) {
        if (s.executionMode === "human" && s.state === "review") await f.human(s);else if (s.runId && !s.receipt) await f.complete(s);
      }
    }
    expect(review?.runId).toBeTruthy();
    const before = (await f.flow()).stages.filter(s => s.stage === "coding" && !s.intent);
    const sha = hash("normal-review-rejection");
    await f.complete(review!, {
      artifacts: [{
        path: "review.md",
        sha256: sha
      }],
      codeReview: {
        decision: "rejected",
        note: "付款异常重试缺少幂等校验，请补充流水号去重",
        reviewedVersionDigest: deliveryDigest({
          inputDigest: review!.inputDigest,
          workKeys: review!.reviewWorkKeys
        }),
        sourcePath: "review.md",
        sourceSha256: sha
      }
    });
    if (policy === "pause") {
      await f.tick();
      const paused = await f.flow();
      expect(paused.state).toBe("blocked");
      expect((await f.inbox()).map((action: any) => action.kind)).toEqual(["recovery"]);
      const rejected = paused.stages.find(s => s.taskId === review!.taskId)!;
      const resumed = await request(f.app()).post(f.base + `/${f.id}/rework`).send({
        taskId: rejected.taskId,
        digest: rejected.receiptDigest
      });
      expect(resumed.status, resumed.text).toBe(200);
      f.event("manual-rework-authorized");
    }
    for (let i = 0; i < 3; i++) await f.tick();
    const flow = await f.flow();
    expect(flow.state, flow.message ?? "").toBe("active");
    for (const original of before) {
      const reopened = flow.stages.find(s => s.taskId === original.taskId)!;
      expect(reopened.seatId).toBe(original.seatId);
      expect(reopened.runId).not.toBe(original.runId);
      expect((await f.context(reopened)).stage.reworkHistory[0].rejection.note).toContain("流水号去重");
    }
    f.event("agent-review-rejection-delivered-to-coding");
    await f.finish();
    await f.accept();
  }, 30000);
  it("passes QA defects to the original development/review/QA seats and accepts only the repaired build", async () => {
    const f = await fixture("qa-repair", {
      repair: true,
      fromAnalysisPublication: true,
    });
    // Drive the complete normal prefix, stopping at the real QA callback.
    for (let i = 0; i < 30; i++) {
      const flow = await f.tick(),
        qa = flow.stages.find(s => s.stage === "functional-test")!;
      if (qa.runId) break;
      for (const s of flow.stages.filter(s => s.state !== "done")) {
        if ((await f.inbox()).some((a: any) => a.taskId === s.taskId && a.kind === "confirm-start")) {
          expect((await request(f.app()).post(f.base + `/${f.id}/confirm-start`).send({
            taskId: s.taskId,
            inputDigest: s.inputDigest
          })).status).toBe(200);
        } else if (s.executionMode === "human" && s.state === "review") await f.human(s);else if (s.runId && !s.receipt) await f.complete(s);
      }
    }
    const originalNodes = (await f.flow()).stages.map(s => ({
      taskId: s.taskId,
      jiraKey: s.jiraKey,
      intent: s.intent
    }));
    const qa = (await f.flow()).stages.find(s => s.stage === "functional-test")!;
    const failure = {
      caseId: "PAY-1",
      module: "payments",
      kind: "product" as const,
      summary: "重复请求造成重复付款",
      steps: "对同一业务流水提交两次付款",
      expected: "只支付一次",
      actual: "发生两次支付"
    };
    const sha = hash("qa-failed"),
      failuresSha = hash("failure-report");
    await f.complete(qa, {
      artifacts: [{
        path: "execution-records.md",
        sha256: sha
      }, {
        path: "delivery-failures.json",
        sha256: failuresSha,
        downloadUrl: origin + "/secure/attachment/2/delivery-failures.json"
      }],
      testResults: {
        total: 2,
        passed: 1,
        failed: 1,
        blocked: 0,
        skipped: 0,
        testedVersion: "mock-build-1",
        sourcePath: "execution-records.md",
        sourceSha256: sha
      },
      failureReport: {
        sourcePath: "delivery-failures.json",
        sourceSha256: failuresSha,
        defects: [failure]
      }
    });
    await f.tick();
    expect((await f.flow()).stages.find(s => s.taskId === qa.taskId)?.branchBlocked).toBe(true);
    const invalidReplacement = await request(f.app()).post(f.base + `/${f.id}/repair`).send({
      expectedReceiptDigest: (await f.flow()).stages.find(s => s.taskId === qa.taskId)!.receiptDigest,
      defectKey: "NEW-1",
      reviewKey: "NEW-2",
      retestKey: "NEW-3",
      developmentSeatId: f.seats.get("dev-a")!.id,
      reviewSeatId: f.seats.get("reviewer")!.id,
      qaSeatId: f.seats.get("qa")!.id
    });
    expect(invalidReplacement.status, invalidReplacement.text).toBe(409);
    expect(invalidReplacement.body.error).toContain("复用");
    const blocked = await f.flow();
    const failed = blocked.stages.find(stage => stage.taskId === qa.taskId)!;
    const otherTest = { ...failed, taskId: randomUUID(), jiraKey: "SIM-999", seatId: f.seats.get("qa-review")!.id };
    const stages = [...blocked.stages, otherTest];
    await db.update(deliveryWorkflows).set({ stages }).where(eq(deliveryWorkflows.id, f.id));
    await expect(startDeliveryRepair(db, f.companyId, "local-board", f.id, {
      expectedReceiptDigest: failed.receiptDigest!, defectKey: "SIM-3", reviewKey: "SIM-5", retestKey: failed.jiraKey!,
      developmentSeatId: f.seats.get("dev-a")!.id, reviewSeatId: f.seats.get("reviewer")!.id, qaSeatId: failed.seatId,
    }, true)).rejects.toThrow("原回归测试席位未获自动返工授权");
    expect((await f.flow()).stages).toEqual(stages);
    await db.update(deliveryWorkflows).set({ stages: blocked.stages }).where(eq(deliveryWorkflows.id, f.id));
    for (let i = 0; i < 7; i++) await f.tick();
    let flow = await f.flow();
    expect(flow.state, flow.message ?? "").toBe("active");
    expect(flow.stages).toHaveLength(originalNodes.length);
    expect(flow.stages.map(s => s.jiraKey)).toEqual(originalNodes.map(s=>s.jiraKey));
    expect(f.jiraSpecs).toHaveLength(0);
    expect(external.jira).not.toHaveBeenCalled();
    const fix = flow.stages.find(s => s.jiraKey === "SIM-3")!;
    expect(flow.stages.find(s => s.jiraKey === "SIM-4")!.state).toBe("done");
    expect(fix.repairReused).toBe(true);
    expect(fix.intent).toBeUndefined();
    expect(fix.seatId).toBe(f.seats.get("dev-a")!.id);
    const ctx = await f.context(fix);
    expect(ctx.stage.repairFailure.receipt.failureReport.defects).toEqual([failure]);
    expect(ctx.stage.reworkHistory.at(-1).rejection.note).toContain(failure.actual);
    f.event("qa-defect-delivered-to-development", {
      summary: failure.summary
    });
    const buildSha = hash("repaired-build");
    await f.complete(fix, {
      artifacts: [{
        path: "delivery-build.json",
        sha256: buildSha,
        downloadUrl: origin + "/secure/attachment/3/delivery-build.json"
      }],
      build: {
        version: "mock-build-2",
        environmentReference: "https://env.example/simulation",
        observationUrl: "https://env.example/simulation/version",
        sourcePath: "delivery-build.json",
        sourceSha256: buildSha
      }
    });
    await f.tick();
    await f.tick();
    flow = await f.flow();
    const review = flow.stages.find(s => s.intent === "code-review" && s.repairReused)!;
    expect(review.seatId).toBe(f.seats.get("reviewer")!.id);
    expect(review.seatId).not.toBe(fix.seatId);
    await f.complete(review);
    await f.tick();
    await f.tick();
    const retest = (await f.flow()).stages.find(s => s.stage === "functional-test" && s.repairReused)!;
    expect(retest.seatId).toBe(f.seats.get("qa")!.id);
    expect(retest.expectedBuild?.version).toBe("mock-build-2");
    const staleSha = hash("stale-retest");
    const stale = await f.callback(retest, "delivery", {
      receipt: {
        protocolVersion: 1,
        taskId: retest.taskId,
        runId: retest.runId,
        stage: retest.stage,
        jiraKey: retest.jiraKey,
        inputDigest: retest.inputDigest,
        stateDigest: staleSha,
        trackerReceiptId: "mock-stale",
        jiraReference: origin + "/browse/" + retest.jiraKey,
        artifacts: [{
          path: "execution-records.md",
          sha256: staleSha
        }],
        testResults: {
          total: 2,
          passed: 2,
          failed: 0,
          blocked: 0,
          skipped: 0,
          testedVersion: "mock-build-1",
          sourcePath: "execution-records.md",
          sourceSha256: staleSha
        }
      }
    });
    expect(stale.status, stale.text).toBe(409);
    f.event("stale-retest-build-rejected");
    // A second QA failure must reopen exactly the same three tasks again.
    const secondSha = hash("second-failed-run"),
      secondReportSha = hash("second-failure-report");
    await f.complete(retest, {
      artifacts: [{
        path: "execution-records.md",
        sha256: secondSha,
        downloadUrl: origin + "/secure/attachment/4/execution-records.md"
      }, {
        path: "delivery-failures.json",
        sha256: secondReportSha,
        downloadUrl: origin + "/secure/attachment/5/delivery-failures.json"
      }],
      testResults: {
        total: 2,
        passed: 1,
        failed: 1,
        blocked: 0,
        skipped: 0,
        testedVersion: "mock-build-2",
        sourcePath: "execution-records.md",
        sourceSha256: secondSha
      },
      failureReport: {
        sourcePath: "delivery-failures.json",
        sourceSha256: secondReportSha,
        defects: [failure]
      }
    });
    await f.tick();
    for (let i = 0; i < 7; i++) await f.tick();
    const secondFix = (await f.flow()).stages.find(s => s.jiraKey === "SIM-3")!;
    expect(secondFix.taskId).toBe(fix.taskId);
    expect(secondFix.runId).not.toBe(fix.runId);
    const nextBuildSha = hash("repaired-build-3");
    await f.complete(secondFix, {
      artifacts: [{
        path: "delivery-build.json",
        sha256: nextBuildSha,
        downloadUrl: origin + "/secure/attachment/6/delivery-build.json"
      }],
      build: {
        version: "mock-build-3",
        environmentReference: "https://env.example/simulation",
        observationUrl: "https://env.example/simulation/version",
        sourcePath: "delivery-build.json",
        sourceSha256: nextBuildSha
      }
    });
    await f.tick();
    await f.tick();
    await f.complete((await f.flow()).stages.find(s => s.jiraKey === "SIM-5")!);
    await f.tick();
    await f.tick();
    const finalTest = (await f.flow()).stages.find(s => s.taskId === qa.taskId)!;
    expect(finalTest.expectedBuild?.version).toBe("mock-build-3");
    expect(finalTest.repairHistory).toHaveLength(2);
    expect(f.jiraSpecs).toHaveLength(0);
    f.event("second-qa-cycle-reused-same-tasks");
    await f.finish();
    expect(f.jiraSpecs).toHaveLength(0);
    await f.accept();
    expect((await f.flow()).stages.map(s => ({
      taskId: s.taskId,
      jiraKey: s.jiraKey,
      intent: s.intent
    }))).toEqual(originalNodes);
  }, 30000);
});
