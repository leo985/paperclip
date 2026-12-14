import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issues, seatExecutionPermits, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { dsp7SeatRoutes } from "./dsp7-seats.js";

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("DSP7 seat connection evidence", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("seat-connection-");
    db = createDb(database.connectionString);
  }, 30_000);
  afterAll(async () => { await database?.cleanup(); });

  it("only projects a renewed, current-machine running permit when the seat heartbeat is stale", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), machineId = randomUUID(), taskId = randomUUID();
    const issuedAt = new Date(Date.now() - 120_000);
    const renewedAt = new Date(Date.now() - 5_000);
    const expiresAt = new Date(Date.now() + 50_000);
    await db.insert(companies).values({ id: companyId, name: "Seat connection tests" });
    const adapterConfig = {
      dsp7WebJiraIntake: true, dsp7Transport: "outbound",
      dsp7Seat: { ownerUserId: "owner", machineId },
      dsp7SeatPresence: { lastSeenAt: issuedAt.toISOString(), state: "busy" },
    };
    await db.insert(agents).values({ id: agentId, companyId, name: "Seat", role: "engineer", adapterType: "claude_local", adapterConfig });
    await db.insert(issues).values({ id: taskId, companyId, title: "Task", assigneeAgentId: agentId });
    async function permit(overrides: Partial<typeof seatExecutionPermits.$inferInsert> = {}, status: "running" | "failed" = "running") {
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status, finishedAt: status === "failed" ? renewedAt : null });
      await db.insert(seatExecutionPermits).values({
        companyId, agentId, machineId, taskId, runId, issuedAt, renewedAt, expiresAt, leaseHash: "test", ...overrides,
      });
      return runId;
    }
    const runId = await permit();
    await permit({ revokedAt: renewedAt });
    await permit({ processExitObservedAt: renewedAt });
    await permit({ machineId: randomUUID() });
    await permit({ renewedAt: issuedAt });
    await permit({ expiresAt: renewedAt });
    await permit({}, "failed");

    const app = express();
    app.use((req, _res, next) => { req.actor = { type: "board", source: "session", userId: "owner", companyIds: [companyId] }; next(); });
    app.use(dsp7SeatRoutes(db));
    const list = () => request(app).get(`/companies/${companyId}/dsp7-seats`).expect(200);
    expect((await list()).body).toMatchObject([{
      agentId, online: false, executionConnections: [{ taskId, runId, renewedAt: renewedAt.toISOString() }],
    }]);
    await db.update(agents).set({ adapterConfig: {
      ...adapterConfig, dsp7SeatPresence: { lastSeenAt: new Date().toISOString(), state: "busy" },
    } }).where(eq(agents.id, agentId));
    expect((await list()).body).toMatchObject([{ agentId, online: true, executionConnections: [] }]);
    await db.update(agents).set({ adapterConfig }).where(eq(agents.id, agentId));
    await db.update(seatExecutionPermits).set({ expiresAt: new Date() }).where(eq(seatExecutionPermits.runId, runId));
    expect((await list()).body).toMatchObject([{ agentId, online: false, executionConnections: [] }]);
  });
});
