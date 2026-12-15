// .base-v2-registry-ix5x9axm/routes.ts
import { Router } from "express";
import { and, eq, inArray, sql } from "drizzle-orm";
import { activityLog, agents, heartbeatRuns } from "@paperclipai/db";

// .base-v2-registry-ix5x9axm/bundles.ts
import { z } from "zod";
var managedIdentitySchema = z.object({ seat_id: z.string().uuid(), machine_id: z.string().uuid(), machine_fingerprint: z.string().regex(/^[a-f0-9]{64}$/) });
var id = z.string().regex(/^[a-z][a-z0-9-]{0,79}$/);
var digest = z.string().regex(/^[a-f0-9]{64}$/);
var packageSchema = z.object({
  id,
  version: z.string().max(32).regex(/^\d+\.\d+\.\d+$/),
  layer: z.enum(["L3", "L4"]),
  manifestDigest: digest,
  skills: z.array(id).max(100)
}).strict();
var harnessBundleInputSchema = z.object({
  protocolVersion: z.literal(1),
  bundleDigest: digest,
  project: id,
  packages: z.array(packageSchema).length(2),
  mode: z.literal("candidate")
}).strict().superRefine((value, ctx) => {
  const skills = value.packages.flatMap((p) => p.skills);
  if (new Set(value.packages.map((p) => p.layer)).size !== 2 || new Set(value.packages.map((p) => p.id)).size !== 2 || new Set(skills).size !== skills.length) {
    ctx.addIssue({ code: "custom", message: "Bundle package or skill conflict" });
  }
});
var harnessBundleRegistrationSchema = managedIdentitySchema.extend({
  expectedRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  bundle: harnessBundleInputSchema
}).strict();

// .base-v2-registry-ix5x9axm/routes.ts
import { assertBoard, assertCompanyAccess } from "./authz.js";
import { canConfigureSeat } from "./dsp7-seat-owners.js";
import { badRequest, conflict, forbidden, notFound } from "../errors.js";
import { z as z3 } from "zod";

// .base-v2-registry-ix5x9axm/rollout.ts
import { z as z2 } from "zod";
var scopeSchema = z2.array(z2.object({
  companyId: z2.string().uuid(),
  seatId: z2.string().uuid()
}).strict()).max(16);
function harnessV2Enabled(feature, companyId, seatId) {
  const flag = feature === "observation" ? "DSP7_HARNESS_OBSERVATION_ENABLED" : "DSP7_HARNESS_BUNDLES_ENABLED";
  if (process.env[flag] !== "true") return false;
  const raw = process.env.DSP7_HARNESS_V2_SEATS;
  if (!raw || raw.length > 8192) return false;
  try {
    const scopes = scopeSchema.safeParse(JSON.parse(raw));
    return scopes.success && scopes.data.some((scope) => scope.companyId === companyId && scope.seatId === seatId);
  } catch {
    return false;
  }
}

// .base-v2-registry-ix5x9axm/routes.ts
var empty = { version: 1, revision: 0, items: [] };
function ownActor(req) {
  if (req.actor.type !== "agent" || req.actor.source !== "agent_key" || req.actor.agentId !== String(req.params.id) || req.actor.keyScope && req.actor.keyScope.kind !== "standard") throw forbidden("Seat credential required");
  assertCompanyAccess(req, req.actor.companyId);
}
function harnessBundleRoutes(db) {
  const router = Router();
  for (const key of ["id", "companyId"]) router.param(key, (_req, _res, next, value) => {
    if (!z3.string().uuid().safeParse(value).success) return next(badRequest("Invalid registry identity"));
    next();
  });
  router.use(["/companies/:companyId/dsp7-seats/:id/harness-bundles", "/agents/:id/dsp7-harness-bundles"], (_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });
  router.get("/companies/:companyId/dsp7-seats/:id/harness-bundles", async (req, res) => {
    const companyId = String(req.params.companyId);
    assertBoard(req);
    assertCompanyAccess(req, companyId);
    const [agent] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, String(req.params.id))));
    const seat = agent?.adapterConfig.dsp7Seat;
    if (!agent || !seat || !canConfigureSeat(req, companyId, seat)) throw notFound("Seat not found or inaccessible");
    res.json({ ...agent.adapterConfig.dsp7HarnessBundles ?? empty, registrationSupported: harnessV2Enabled("bundles", agent.companyId, agent.id) });
  });
  router.get("/agents/:id/dsp7-harness-bundles", async (req, res) => {
    ownActor(req);
    const [agent] = await db.select().from(agents).where(and(eq(agents.companyId, req.actor.companyId), eq(agents.id, String(req.params.id))));
    if (!agent?.adapterConfig.dsp7Seat || agent.status === "terminated") throw notFound("Seat unavailable");
    res.json({ ...agent.adapterConfig.dsp7HarnessBundles ?? empty, registrationSupported: harnessV2Enabled("bundles", agent.companyId, agent.id) });
  });
  router.post("/agents/:id/dsp7-harness-bundles", async (req, res) => {
    ownActor(req);
    if (!harnessV2Enabled("bundles", req.actor.companyId, String(req.params.id))) throw conflict("Bundle registration is not enabled");
    const parsed = harnessBundleRegistrationSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("Invalid bundle registration");
    const data = parsed.data, companyId = req.actor.companyId;
    if (data.seat_id !== req.actor.agentId) throw forbidden("Seat identity mismatch");
    const result = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${data.seat_id + ":seat-commands"},0))`);
      const [agent] = await tx.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, data.seat_id))).for("update");
      const seat = agent?.adapterConfig.dsp7Seat;
      if (!agent || !seat || agent.status === "terminated" || seat.machineId !== data.machine_id || seat.machineFingerprint !== data.machine_fingerprint) throw forbidden("Device identity mismatch");
      const registry = agent.adapterConfig.dsp7HarnessBundles ?? empty;
      if (registry.version !== 1 || registry.revision !== data.expectedRevision) throw conflict("Bundle registry revision changed");
      const bundle = { ...data.bundle, packages: data.bundle.packages.map((p) => ({ ...p, skills: [...p.skills].sort() })).sort((a, b) => a.layer.localeCompare(b.layer)) };
      const prior = registry.items.find((item) => item.bundleDigest === bundle.bundleDigest);
      if (prior) {
        if (Object.entries(bundle).some(([k, v]) => JSON.stringify(prior[k]) !== JSON.stringify(v))) throw conflict("Conflicting descriptor for immutable bundle digest");
        return registry;
      }
      const [active] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agent.id), inArray(heartbeatRuns.status, ["queued", "running", "scheduled_retry"])));
      const presence = agent.adapterConfig.dsp7SeatPresence;
      if (active || presence?.lastSeenAt && Date.now() - Date.parse(presence.lastSeenAt) < 9e4 && presence.state !== "idle") throw conflict("Seat is busy");
      if (registry.items.length >= 16) throw conflict("Bundle registry limit reached");
      const updated = { version: 1, revision: registry.revision + 1, items: [...registry.items, {
        ...bundle,
        checkedAt: (/* @__PURE__ */ new Date()).toISOString(),
        validation: "seat-reported-local-files",
        executionReady: false,
        loadState: "unconfirmed"
      }] };
      await tx.update(agents).set({ adapterConfig: { ...agent.adapterConfig, dsp7HarnessBundles: updated }, updatedAt: /* @__PURE__ */ new Date() }).where(eq(agents.id, agent.id));
      await tx.insert(activityLog).values({
        companyId,
        agentId: agent.id,
        actorType: "agent",
        actorId: agent.id,
        action: "harness.bundle.registered",
        entityType: "agent",
        entityId: agent.id,
        details: { bundleDigest: bundle.bundleDigest, revision: updated.revision, executionGranted: false }
      });
      return updated;
    });
    res.json({ ...result, registrationSupported: true });
  });
  return router;
}
export {
  harnessBundleRoutes
};
