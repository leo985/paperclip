import { randomUUID } from "node:crypto";
import { hashPassword, verifyPassword } from "better-auth/crypto";
import { eq } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityLog, authAccounts, authSessions, authUsers, companies, companyMemberships, createDb, instanceUserRoles } from "@paperclipai/db";
import { accessRoutes } from "../routes/access.js";
import { errorHandler } from "../middleware/error-handler.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("organization member password reset", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("member-password-reset");
    db = createDb(database.connectionString);
  }, 30_000);
  afterAll(async () => { await database?.cleanup(); });

  it("requires an instance admin session and resets only the selected member credential and sessions", async () => {
    const actorId = randomUUID();
    const targetId = randomUUID();
    const accountId = randomUUID();
    const now = new Date();
    const oldPassword = "fixture-old-password";
    const password = "fixture-new-password";
    await db.insert(authUsers).values([actorId, targetId].map(id => ({
      id, name: id, email: `${id}@example.test`, createdAt: now, updatedAt: now,
    })));
    await db.insert(instanceUserRoles).values({ userId: actorId, role: "instance_admin" });
    const [company, otherCompany] = await db.insert(companies).values([
      { name: "Password reset test", issuePrefix: "RSET" },
      { name: "Other organization", issuePrefix: "RSET2" },
    ]).returning();
    const [member] = await db.insert(companyMemberships).values({
      companyId: company.id, principalId: targetId, principalType: "user", membershipRole: "operator", status: "active",
    }).returning();
    await db.insert(authAccounts).values({
      id: accountId, accountId: targetId, userId: targetId, providerId: "credential", issuer: "local:credential",
      password: await hashPassword(oldPassword), createdAt: now, updatedAt: now,
    });
    await db.insert(authSessions).values([targetId, actorId].map(userId => ({
      id: randomUUID(), token: randomUUID(), userId, expiresAt: new Date(now.getTime() + 60000),
      createdAt: now, updatedAt: now,
    })));

    const appFor = (source: "session" | "board_key", isInstanceAdmin: boolean) => {
      const app = express();
      app.use(express.json(), (req, _res, next) => {
        req.actor = { type: "board", source, userId: actorId, companyIds: [company.id, otherCompany.id], isInstanceAdmin };
        next();
      });
      app.use("/api", accessRoutes(db, {
        deploymentMode: "authenticated", deploymentExposure: "private", bindHost: "127.0.0.1", allowedHostnames: [],
      }));
      app.use(errorHandler);
      return app;
    };
    const base = `/api/companies/${company.id}/members`;
    const endpoint = `${base}/${member.id}/reset-password`;
    const form = { credentials: { password } };
    await request(appFor("board_key", true)).post(endpoint).send(form).expect(403);
    await request(appFor("session", false)).post(endpoint).send(form).expect(403);
    const admin = request(appFor("session", true));
    await admin.post(`/api/companies/${otherCompany.id}/members/${member.id}/reset-password`).send(form).expect(404);
    await admin.get(base).expect(200).expect(({ body }) => {
      expect(body.members.find((row: { id: string }) => row.id === member.id)?.canResetPassword).toBe(true);
    });
    await admin.post(endpoint).send(form).expect(200, { ok: true });

    const [account] = await db.select().from(authAccounts).where(eq(authAccounts.id, accountId));
    expect(await verifyPassword({ hash: account.password!, password })).toBe(true);
    expect(await verifyPassword({ hash: account.password!, password: oldPassword })).toBe(false);
    expect((await db.select().from(authSessions)).map(session => session.userId)).toEqual([actorId]);
    const [audit] = await db.select().from(activityLog).where(eq(activityLog.action, "company_member.password_reset"));
    expect(audit).toMatchObject({ companyId: company.id, actorId, entityId: member.id, details: { userId: targetId } });
    expect(JSON.stringify(audit)).not.toContain(password);
  });
});
