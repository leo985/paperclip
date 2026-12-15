import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, companies, companyMemberships, companySkills, companySkillVersions, connectionGrantMembers, connectionGrants, createDb, deliveryExtensionGrants, deliveryWorkflowTemplates, pluginCompanySettings,
  environments, instanceSettings, plugins, projects, toolApplications, toolConnections, type Db,
} from "@paperclipai/db";
import { DEFAULT_DELIVERY_TEMPLATE, type DeliveryTemplateDefinition } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase,
} from "../__tests__/helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { focusedManagementGate } from "../middleware/focused-management.js";
import { organizationExtensionRoutes } from "./organization-extensions.js";

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("organization extension directory", () => {
  const companyId = randomUUID();
  const otherCompany = randomUUID();
  const projectA = randomUUID();
  const projectB = randomUUID();
  const foreignProject = randomUUID();
  const pluginId = randomUUID();
  const widgetId = randomUUID();
  const skillId = randomUUID();
  const publicConnection = randomUUID();
  const personalConnection = randomUUID();
  const limitedConnection = randomUUID();
  const environmentId = randomUUID();
  const pluginEnvironment = randomUUID();
  const unlinkedEnvironment = randomUUID();
  const agentId = randomUUID();
  const secondSeatId = randomUUID();
  const harnessId = agentId + ":" + "a".repeat(64);
  const qaCapability = {
    kind: "qa", roles: ["functional-test"], repository: "git.example.test/PRIVATE_HARNESS_GROUP/qa-harness",
    profile: "default", protocolVersion: 1, root: "/PRIVATE_HARNESS_ROOT",
    commit: "a".repeat(40), manifestDigest: "b".repeat(64), executionReady: false,
  };
  const pluginKey = "example.build-report";
  const digest = "sha256:" + "a".repeat(64);
  const base = `/companies/${companyId}/extensions`;
  let db: Db;
  let running: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;

  function app(role: "none" | "agent" | "viewer" | "member" | "admin" | "instance", activeCompany = companyId) {
    const server = express();
    server.use((req, _res, next) => {
      req.actor = role === "none" ? { type: "none", source: "none" } :
        role === "agent" ? { type: "agent", source: "agent_key", companyId: activeCompany } :
          {
            type: "board", source: "session", userId: "extension-user-" + role,
            companyIds: [activeCompany], isInstanceAdmin: role === "instance",
            memberships: [{ companyId: activeCompany, membershipRole: role === "instance" ? "admin" : role, status: "active" }],
          } as typeof req.actor;
      next();
    });
    server.use(focusedManagementGate(db), organizationExtensionRoutes(db), errorHandler);
    return server;
  }

  beforeAll(async () => {
    running = await startEmbeddedPostgresTestDatabase("organization-extensions-");
    db = createDb(running.connectionString);
    await db.insert(companies).values([{ id: companyId, name: "Extensions", issuePrefix: "EXT" }, { id: otherCompany, name: "Another org", issuePrefix: "OTHER" }]);
    await db.insert(companyMemberships).values(["admin", "member", "viewer"].map(role => ({
      companyId, principalType: "user", principalId: "extension-user-" + role, membershipRole: role,
    })));
    await db.insert(projects).values([
      { id: projectA, name: "A", companyId },
      { id: projectB, name: "B", companyId },
      { id: foreignProject, name: "Foreign", companyId: otherCompany },
    ]);
    const contribution = { protocolVersion: 1 as const, anchors: ["beforeAcceptance"] as ["beforeAcceptance"],
      inputContract: "build-artifact/v1" as const, configSchema: { type: "object" } };
    const manifest = {
      id: pluginKey, version: "1.0.0", apiVersion: 1 as const, displayName: "Build report", description: "CI results",
      author: "Paperclip", categories: ["automation" as const], capabilities: [],
      entrypoints: { worker: "worker.js", ui: "ui" },
      ui: { slots: [
        { type: "dashboardWidget" as const, id: "build-widget", displayName: "Build card", exportName: "Card" },
        { type: "page" as const, id: "report-page", displayName: "Reports", exportName: "Page" },
      ] },
      environmentDrivers: [{ driverKey: "quality-sandbox", displayName: "Quality sandbox", configSchema: { type: "object" } }],
      deliveryExtensions: [
        { ...contribution, key: "report", kind: "evidence" as const },
        { ...contribution, key: "check", kind: "check" as const },
      ],
    };
    await db.insert(plugins).values([
      { id: pluginId, pluginKey, packageName: "example-build-report", version: "1.0.0", apiVersion: 1,
        manifestJson: manifest, status: "ready", deliveryArtifactDigest: digest, packagePath: "/private/control-plane" },
      { id: widgetId, pluginKey: "example.global-widget", packageName: "example-global-widget", version: "1.0.0",
        apiVersion: 1, manifestJson: { ...manifest, id: "example.global-widget", displayName: "Global widget", deliveryExtensions: [] },
        status: "ready", lastError: "private-error" },
    ]);
    const definition: DeliveryTemplateDefinition = {
      ...DEFAULT_DELIVERY_TEMPLATE,
      extensions: [
        { bindingId: "quality", pluginId: pluginKey, contributionKey: "check", kind: "check", anchor: "beforeAcceptance",
          scope: "workflow", config: { internal: "private-config" }, pin: { version: "1.0.0", digest } },
        { bindingId: "retired", pluginId: "example.retired", contributionKey: "historical-check", kind: "check",
          anchor: "beforeAcceptance", scope: "workflow", config: {}, pin: { version: "0.1.0", digest } },
      ],
    };
    await db.insert(deliveryWorkflowTemplates).values({
      companyId, scopeKey: "organization", revision: 3, createdBy: "extension-user-admin", definition,
    });
    await db.insert(deliveryExtensionGrants).values([
      { companyId, pluginId, scopeKey: "organization", contributionKey: "check", enabled: true, revision: 1, artifactDigest: digest },
      { companyId, pluginId, scopeKey: projectA, contributionKey: "check", enabled: false, revision: 1, artifactDigest: digest },
    ]);
    await db.insert(pluginCompanySettings).values({ companyId: otherCompany, pluginId, enabled: false });
    await db.insert(companySkills).values({ id: skillId, companyId, key: "quality-guide", slug: "quality-guide",
      name: "Quality guide", markdown: "PRIVATE_SKILL_BODY", sourceType: "catalog", sourceLocator: "/PRIVATE_SKILL_PATH" });
    const [version] = await db.insert(companySkillVersions).values({
      companyId, companySkillId: skillId, revisionNumber: 2, label: "reviewed",
    }).returning();
    await db.update(companySkills).set({ currentVersionId: version.id }).where(eq(companySkills.id, skillId));
    const [application] = await db.insert(toolApplications).values({
      companyId, name: "Quality MCP", type: "mcp_http", pluginId, metadata: { private: "PRIVATE_APP_METADATA" },
    }).returning();
    const connection = { companyId, applicationId: application.id, transport: "mcp_remote" as const, status: "active" as const,
      enabled: true, config: { endpoint: "PRIVATE_CONNECTION_ENDPOINT" }, healthMessage: "PRIVATE_HEALTH_MESSAGE" };
    await db.insert(toolConnections).values([
      { ...connection, id: publicConnection, uid: "shared", name: "Shared reports" },
      { ...connection, id: personalConnection, uid: "private", name: "My reports", credentialPolicy: "per_user", createdByUserId: "extension-user-member" },
      { ...connection, id: limitedConnection, uid: "restricted", name: "Limited reports" },
    ]);
    const grants = await db.insert(connectionGrants).values([
      { companyId, connectionId: publicConnection, kind: "organization" },
      { companyId, connectionId: personalConnection, kind: "user", subjectUserId: "extension-user-member" },
      { companyId, connectionId: limitedConnection, kind: "organization" },
    ]).returning();
    await db.insert(connectionGrantMembers).values({
      companyId, grantId: grants.find(grant => grant.connectionId === limitedConnection)!.id,
      subjectType: "user", subjectId: "extension-user-admin",
    });
    await db.insert(environments).values([
      { id: environmentId, name: "Test execution", driver: "ssh", config: { host: "PRIVATE_ENV_HOST" } },
      { id: unlinkedEnvironment, name: "Unlinked environment", driver: "ssh" },
      { id: pluginEnvironment, name: "Quality sandbox", driver: "plugin",
        config: { pluginKey, driverKey: "quality-sandbox", driverConfig: { host: "PRIVATE_ENV_HOST" } } },
    ]);
    await db.insert(agents).values({
      companyId, name: "Sandbox test agent", adapterType: "http", defaultEnvironmentId: pluginEnvironment,
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "QA seat", adapterType: "process", defaultEnvironmentId: environmentId,
      adapterConfig: {
        dsp7WebJiraIntake: true, dsp7Seat: { ownerUserId: "extension-user-member" },
        dsp7JiraDispatch: { enabled: true, projectId: projectA },
        dsp7HarnessCapabilities: { version: 1, revision: 1, routing: { qa: "a".repeat(64) }, items: [
          { ...qaCapability, id: "a".repeat(64) },
        ] },
      },
    });
  }, 30_000);

  afterAll(async () => { await running?.cleanup(); });

  it("keeps directory read queries constant as the organization adds agents", async () => {
    const member = request(app("member"));
    const select = vi.spyOn(db, "select");
    const extraAgents = Array.from({ length: 40 }, (_, index) => ({
      id: randomUUID(), companyId, name: `Runtime ${index}`, adapterType: "process" as const,
    }));
    try {
      await member.get(base).expect(200);
      const baselineQueries = select.mock.calls.length;
      await db.insert(agents).values(extraAgents);
      select.mockClear();
      await member.get(base).expect(200);
      expect(select.mock.calls.length).toBe(baselineQueries);
      const detail = await member.get(base + "/adapter/process").expect(200);
      expect(detail.body.item.resource).toMatchObject({ agentCount: 41 });
      expect(detail.body.sources).toEqual({ adapter: "ok" });
    } finally {
      select.mockRestore();
      await db.delete(agents).where(inArray(agents.id, extraAgents.map(row => row.id)));
    }
  });

  it("groups contributions and distinguishes a project revocation from inherited authorization", async () => {
    const admin = request(app("admin"));
    const listing = await admin.get(base).query({ q: "build", purpose: "deliveryCheck" }).expect(200);
    expect(listing.body.items).toEqual([expect.objectContaining({ id: pluginKey, contributionCount: 4 })]);
    expect(listing.body.sources).toEqual({ plugin: "ok", delivery: "ok" });
    expect(listing.body.items[0]).not.toHaveProperty("contributions");
    const url = base + "/plugin/" + pluginKey;
    const a = await admin.get(url).query({ projectId: projectA }).expect(200);
    const b = await admin.get(url).query({ projectId: projectB }).expect(200);
    const check = (body: typeof a.body) => body.item.contributions.find((c: { key: string }) => c.key === "check");
    expect(check(a.body)).toMatchObject({
      state: "needsAttention", grant: { state: "revoked", source: "project" },
      bindings: [{ bindingId: "quality", templateScope: "organization", revision: 3, pinState: "matched" }],
    });
    expect(check(b.body)).toMatchObject({
      state: "configured", grant: { state: "granted", source: "organization" },
    });
    expect(b.body.item.actions).toEqual([]);
    expect(b.body.item.contributions).toContainEqual(expect.objectContaining({
      purpose: "dashboardWidget", state: "needsAttention", reason: "surfaceUnavailable",
    }));
  });

  it("returns published bindings to members and omits instance inventory and configuration", async () => {
    const viewer = request(app("viewer"));
    const res = await viewer.get(base + "/plugin/" + pluginKey).expect(200);
    expect(res.body.item.contributions.map((c: { key: string }) => c.key)).toEqual(["check"]);
    expect(res.body.item.contributions[0].action).toMatchObject({ target: "deliveryTemplate", manage: false });
    expect(res.text).not.toMatch(/private-config|private-error|private\/control-plane|sha256:/);
    await viewer.get(base + "/plugin/example.global-widget").expect(404);
    await request(app("admin")).get(base + "/plugin/example.global-widget").expect(404);
    await viewer.get(base + "/plugin/example.retired").expect(200);
    const instance = await request(app("instance")).get(base + "/plugin/example.global-widget").expect(200);
    expect(instance.body.item.actions).toEqual([{ target: "pluginSettings", pluginId: widgetId }]);
    expect(instance.body.item.contributions).toContainEqual(expect.objectContaining({
      purpose: "page", action: { target: "pluginPage", pluginId: widgetId },
    }));
  });

  it("enforces actor, organization and project boundaries and binds pagination to filters", async () => {
    await request(app("none")).get(base).expect(401);
    await request(app("agent")).get(base).expect(403);
    await request(app("member", otherCompany)).get(base).expect(403);
    const admin = request(app("admin"));
    await admin.get(base).query({ projectId: foreignProject }).expect(404);
    const first = await admin.get(base).query({ limit: 1 }).expect(200);
    const next = await admin.get(base).query({ limit: 1, cursor: first.body.nextCursor }).expect(200);
    expect(next.body.items[0].id).not.toEqual(first.body.items[0].id);
    await admin.get(base).query({ q: "new filter", cursor: first.body.nextCursor }).expect(400);
    const foreign = await request(app("viewer", otherCompany)).get(`/companies/${otherCompany}/extensions`).expect(200);
    expect(foreign.body.items).toEqual([]);
  });
  it("lists registered Skills and connects only to authorized Apps and MCP identities", async () => {
    const settingsBefore = await db.select().from(instanceSettings);
    const admin = request(app("admin"));
    const skills = await admin.get(base).query({ kind: "skill" }).expect(200);
    expect(skills.body.items).toEqual([expect.objectContaining({ id: skillId, version: "reviewed" })]);
    expect(skills.body.items[0]).not.toHaveProperty("resource");
    const skill = await admin.get(base + "/skill/" + skillId).expect(200);
    expect(skill.body.item.resource).toEqual({ kind: "skill", source: "catalog" });
    expect(skill.text).not.toMatch(/PRIVATE_SKILL/);
    await request(app("viewer")).get(base + "/skill/" + skillId).expect(404);

    const member = request(app("member"));
    const connected = await member.get(base).query({ kind: "connection", q: "Quality MCP" }).expect(200);
    expect(connected.body.items.map((entry: { id: string }) => entry.id)).toEqual([personalConnection, publicConnection]);
    const personal = await member.get(base + "/connection/" + personalConnection).expect(200);
    expect(personal.body.item.scope).toBe("personal");
    expect(personal.body.item.actions).toEqual([{ target: "extensionPlugin", pluginKey }]);
    expect(personal.text).not.toMatch(/PRIVATE_/);
    await member.get(base + "/connection/" + limitedConnection).expect(404);
    await admin.get(base + "/connection/" + limitedConnection).expect(200);
    await request(app("instance")).get(base + "/connection/" + personalConnection).expect(404);
    await request(app("viewer")).get(base + "/connection/" + publicConnection).expect(404);
    const shared = await request(app("instance")).get(base + "/connection/" + publicConnection).expect(200);
    expect(shared.body.item.actions).toContainEqual({ target: "connection", connectionId: publicConnection });
    expect(shared.body.item.actions).toContainEqual({ target: "extensionPlugin", pluginKey });
    expect(await db.select().from(instanceSettings)).toEqual(settingsBefore);
  });

  it("summarizes only visible runtimes and keeps Harness entries tied to the owner, seat, and project", async () => {
    const member = request(app("member"));
    const adapter = await member.get(base + "/adapter/process").expect(200);
    expect(adapter.body.item.resource).toMatchObject({ kind: "adapter", agentCount: 1 });
    const env = await member.get(base + "/environment/" + environmentId).expect(200);
    expect(env.body.item.resource).toEqual({ kind: "environment", driver: "ssh", agentCount: 1 });
    expect(env.body.item.actions).toEqual([]);
    expect(env.text).not.toContain("PRIVATE_ENV_HOST");
    const sandbox = await member.get(base + "/environment/" + pluginEnvironment).expect(200);
    expect(sandbox.body.item.actions).toEqual([{ target: "extensionPlugin", pluginKey }]);
    expect(sandbox.text).not.toContain("PRIVATE_ENV_HOST");
    await request(app("instance")).get(base + "/environment/" + unlinkedEnvironment).expect(404);
    await request(app("viewer", otherCompany)).get(`/companies/${otherCompany}/extensions/environment/${environmentId}`).expect(404);
    const harness = await member.get(base + "/harness/" + harnessId).query({ projectId: projectA }).expect(200);
    expect(harness.body.item).toMatchObject({
      scope: "project", runtimeState: "registered",
      resource: { kind: "harness", registrations: [{ seatId: agentId, projectName: "A", roles: ["functional-test"], selectedForRouting: true }] },
    });
    expect(harness.text).not.toMatch(/PRIVATE_HARNESS/);
    await member.get(base + "/harness/" + harnessId).query({ projectId: projectB }).expect(404);
    await request(app("viewer")).get(base + "/harness/" + harnessId).expect(404);
    await request(app("admin")).get(base + "/harness/" + harnessId).expect(200);
  });

  it("groups a shared Harness across seats while preserving versions, project scope, and old links", async () => {
    await db.insert(agents).values({
      id: secondSeatId, companyId, name: "Second QA seat", adapterType: "deepseek_seat",
      adapterConfig: {
        dsp7WebJiraIntake: true, dsp7Seat: { ownerUserId: "extension-user-admin" },
        dsp7HarnessCapabilities: { version: 1, revision: 1, routing: { qa: "b".repeat(64) }, items: [
          { ...qaCapability, id: "b".repeat(64), root: "C:\\PRIVATE_HARNESS_ROOT", commit: "c".repeat(40) },
          { ...qaCapability, id: "c".repeat(64), profile: "nightly", roles: ["test-cases"] },
        ] },
      },
    });
    const admin = request(app("admin"));
    const list = await admin.get(base).query({ kind: "harness" }).expect(200);
    const [shared, nightly] = list.body.items;
    expect(list.body.items).toHaveLength(2);
    expect(shared).toMatchObject({ name: "质量验证 · qa-harness · default", seatCount: 2, scope: "mixed" });
    expect(nightly).toMatchObject({ name: "质量验证 · qa-harness · nightly", seatCount: 1 });
    expect(shared).not.toHaveProperty("resource");
    const detailPath = `${base}/harness/${shared.id}`;
    const detail = await admin.get(detailPath).expect(200);
    expect(detail.body.item.resource.registrations).toEqual([
      expect.objectContaining({ seatId: agentId, commit: "a".repeat(12), projectName: "A" }),
      expect.objectContaining({ seatId: secondSeatId, commit: "c".repeat(12), scope: "organization" }),
    ]);
    expect(detail.text).not.toMatch(/PRIVATE_HARNESS|git\.example\.test/);
    const legacy = await admin.get(`${base}/harness/${harnessId}`).expect(200);
    expect(legacy.body.item.id).toBe(shared.id);
    const scoped = await admin.get(detailPath).query({ projectId: projectB }).expect(200);
    expect(scoped.body.item.seatCount).toBe(1);
    expect(scoped.body.item.resource.registrations[0].seatId).toBe(secondSeatId);
    const member = request(app("member"));
    const memberDetail = await member.get(detailPath).expect(200);
    expect(memberDetail.body.item.seatCount).toBe(1);
    expect(memberDetail.text).not.toContain("Second QA seat");
    const viewer = request(app("viewer"));
    const viewerList = await viewer.get(base).query({ kind: "harness", q: "functional-test" }).expect(200);
    expect(viewerList.body.items).toEqual([expect.objectContaining({ id: shared.id, seatCount: 0, scope: "mixed" })]);
    const viewerDetail = await viewer.get(detailPath).query({ projectId: projectB }).expect(200);
    expect(viewerDetail.body.item).toMatchObject({
      seatCount: 0, scope: "organization", resource: { roles: ["functional-test"], registrations: [] }, actions: [],
    });
    expect(viewerDetail.text).not.toMatch(/QA seat|aaaaaaaaaaaa|cccccccccccc|test-cases/);
    await viewer.get(`${base}/harness/${nightly.id}`).expect(404);
    await viewer.get(`${base}/harness/${harnessId}`).expect(404);
    await viewer.get(detailPath).query({ projectId: foreignProject }).expect(404);
    await request(app("viewer", otherCompany)).get(`/companies/${otherCompany}/extensions/harness/${shared.id}`).expect(404);
    await member.get(`${base}/harness/${secondSeatId}:${"b".repeat(64)}`).expect(404);
    const hiddenSearch = await member.get(base).query({ kind: "harness", q: "Second QA seat" }).expect(200);
    expect(hiddenSearch.body.items).toEqual([]);
  });

});
