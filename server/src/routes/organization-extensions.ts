import { createHash } from "node:crypto";
import { Router, type Request } from "express";
import { and, eq, isNull } from "drizzle-orm";
import { projects, type Db } from "@paperclipai/db";
import {
  isUuidLike,
  organizationExtensionKinds,
  organizationExtensionListSchema,
  organizationExtensionScopeSchema,
  type OrganizationExtensionKind,
  type OrganizationExtensionSources,
  type OrganizationExtensionSummary,
} from "@paperclipai/shared";
import { badRequest, HttpError, notFound } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { authorizationService } from "../services/authorization.js";
import { readOrganizationExtensionResources } from "../services/organization-extension-resources.js";
import { organizationExtensions } from "../services/organization-extensions.js";
import { getHiddenSettings } from "../services/settings-visibility.js";
import { assertAuthenticated, assertBoard, assertCompanyAccess } from "./authz.js";
import { isSeatManager } from "./dsp7-seat-owners.js";

function sortKey(item: OrganizationExtensionSummary) {
  return item.name.normalize("NFKC").toLowerCase() + "\u0000" + item.kind + "\u0000" + item.id;
}

export function organizationExtensionRoutes(db: Db) {
  const router = Router();
  const base = "/companies/:companyId/extensions";

  async function read(req: Request, scope: {
    projectId?: string;
    kind?: OrganizationExtensionKind;
    detail?: boolean;
  }) {
    assertAuthenticated(req);
    assertBoard(req);
    const companyId = String(req.params.companyId);
    if (!isUuidLike(companyId)) throw badRequest("组织标识无效");
    assertCompanyAccess(req, companyId);
    const { projectId, kind, detail } = scope;
    if (detail && !kind) throw notFound("扩展不存在");
    const access = authorizationService(db, { requestScoped: true });
    if (projectId) {
      const [project] = await db.select({ id: projects.id }).from(projects).where(and(
        eq(projects.companyId, companyId), eq(projects.id, projectId), isNull(projects.archivedAt),
      ));
      if (!project || !(await access.decide({
        actor: req.actor, action: "project:read",
        resource: { type: "project", companyId, projectId: project.id },
      })).allowed) throw notFound("项目不存在");
    }
    const instanceAdmin = req.actor.isInstanceAdmin || req.actor.source === "local_implicit";
    const readPlugins = !kind || kind === "plugin" || (detail && (kind === "environment" || kind === "connection"));
    const [pluginResult, resources] = await Promise.all([readPlugins ? organizationExtensions(db, {
      companyId, projectId,
      canManageTemplates: isSeatManager(req, companyId),
      canManagePlugins: instanceAdmin && !getHiddenSettings().has("instance.plugins"),
      // focusedManagementGate restricts plugin UI discovery and bridge calls to these actors.
      canOpenPluginPages: instanceAdmin,
      canSeeInstanceInventory: instanceAdmin,
    }).catch((err: unknown) => {
      logger.warn({ err, companyId, projectId }, "organization extension directory unavailable");
      return null;
    }) : null, readOrganizationExtensionResources(db, req, { companyId, projectId, kind, access })]);
    const pluginItems = pluginResult?.items ?? [];
    if (detail && (kind === "environment" || kind === "connection")) {
      const visiblePluginKeys = new Set(pluginItems.map(item => item.id));
      for (const item of resources.items) {
        item.actions = item.actions.filter(action =>
          action.target !== "extensionPlugin" || visiblePluginKeys.has(action.pluginKey));
      }
    }
    const sources: OrganizationExtensionSources = { ...resources.sources };
    if (readPlugins) {
      sources.delivery = pluginResult?.sources.delivery ?? "unavailable";
      sources.plugin = pluginResult ? "ok" : "unavailable";
    }
    return {
      items: kind && kind !== "plugin" ? resources.items : [...pluginItems, ...resources.items],
      harnessAliases: resources.harnessAliases,
      sources,
    };
  }

  router.get(base, async (req, res) => {
    const parsed = organizationExtensionListSchema.safeParse(req.query);
    if (!parsed.success) throw badRequest("扩展筛选参数无效");
    const { cursor, limit, ...filters } = parsed.data;
    const context = createHash("sha256").update(JSON.stringify([
      req.params.companyId, req.actor.userId, filters,
    ])).digest("base64url");
    const { items, sources } = await read(req, {
      projectId: filters.projectId, kind: filters.kind ?? (filters.purpose ? "plugin" : undefined),
    });
    let after = "";
    if (cursor) {
      const [scope, encoded, extra] = cursor.split(".");
      if (scope !== context || !encoded || extra !== undefined || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
        throw badRequest("分页游标无效");
      }
      after = Buffer.from(encoded, "base64url").toString("utf8");
    }
    const term = filters.q?.normalize("NFKC").toLowerCase();
    const matches = items.filter(item => {
      if (filters.kind && item.kind !== filters.kind) return false;
      const matchesContribution = item.contributions.some(c =>
        (!filters.purpose || filters.purpose === c.purpose) && (!filters.state || filters.state === c.state));
      if (filters.purpose && !matchesContribution) return false;
      if (filters.state && !item.states.includes(filters.state)) return false;
      return !term || [item.name, item.description, item.id, ...item.contributions.flatMap(c => [c.name, c.key]),
        ...(item.resource?.kind === "connection" ? [item.resource.application, item.resource.transport] : []),
        ...(item.resource?.kind === "environment" ? [item.resource.driver] : []),
        ...(item.resource?.kind === "harness" ? [
          ...(item.resource.roles ?? []),
          ...item.resource.registrations.flatMap(row => [row.seatName, row.adapterType, row.projectName, ...row.roles]),
        ] : [])]
        .some(value => value?.normalize("NFKC").toLowerCase().includes(term));
    }).map(item => ({ key: sortKey(item), item }))
      .sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
      .filter(row => row.key > after);
    const page = matches.slice(0, limit);
    // Explicit projection prevents detail fields from appearing in list responses.
    const summaries = page.map(({ item: { contributions, actions, resource, ...summary } }) => summary);
    if (Object.values(sources).every(status => status === "unavailable")) {
      throw new HttpError(503, "扩展中心暂时无法读取");
    }
    res.setHeader("Cache-Control", "no-store");
    res.json({
      items: summaries,
      sources,
      nextCursor: matches.length > limit ?
        context + "." + Buffer.from(page[page.length - 1].key).toString("base64url") : null,
      evaluatedAt: new Date().toISOString(),
    });
  });

  router.get(base + "/:kind/:id", async (req, res) => {
    const parsed = organizationExtensionScopeSchema.safeParse(req.query);
    if (!parsed.success) throw badRequest("项目参数无效");
    const kind = organizationExtensionKinds.find(value => value === req.params.kind);
    const { items, sources, harnessAliases } = await read(req, { projectId: parsed.data.projectId, kind, detail: true });
    const requestedId = String(req.params.id);
    const id = kind === "harness" ? harnessAliases.get(requestedId) ?? requestedId : requestedId;
    const item = items.find(row => row.kind === kind && row.id === id);
    if (!item && kind && sources[kind] === "unavailable") throw new HttpError(503, "此类扩展暂时无法读取");
    if (!item) throw notFound("扩展不存在");
    res.setHeader("Cache-Control", "no-store");
    res.json({ item, sources });
  });

  return router;
}
