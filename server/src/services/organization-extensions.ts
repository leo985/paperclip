import { and, eq, inArray } from "drizzle-orm";
import {
  deliveryExtensionGrants, pluginCompanySettings, plugins, toolConnections, type Db,
} from "@paperclipai/db";
import type {
  OrganizationExtensionBinding, OrganizationExtensionContribution, OrganizationExtensionDetail,
  OrganizationExtensionSources,
} from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { effectiveExtensionGrant, type ExtensionBinding } from "./delivery-extension-grants.js";
import { deliveryTemplateSettings } from "./delivery-templates.js";

type Scope = {
  companyId: string;
  projectId?: string;
  canManageTemplates: boolean;
  canManagePlugins: boolean;
  canOpenPluginPages: boolean;
  canSeeInstanceInventory: boolean;
};

function groupBy<T>(rows: T[], keyOf: (row: T) => string) {
  const grouped = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const group = grouped.get(key);
    if (group) group.push(row);
    else grouped.set(key, [row]);
  }
  return grouped;
}

function addBinding(
  binding: ExtensionBinding,
  template: { scope: "organization" | "project"; revision: number },
  pinState: OrganizationExtensionBinding["pinState"],
  connectionState: OrganizationExtensionBinding["connectionState"],
): OrganizationExtensionBinding {
  return {
    bindingId: binding.bindingId,
    templateScope: template.scope,
    revision: template.revision,
    pinnedVersion: binding.pin?.version,
    pinState,
    connectionState,
  };
}

export async function organizationExtensions(db: Db, scope: Scope) {
  const { companyId, projectId } = scope;
  const [installed, settings, delivery] = await Promise.all([
    db.select({
      id: plugins.id, key: plugins.pluginKey, version: plugins.version,
      digest: plugins.deliveryArtifactDigest, status: plugins.status, manifest: plugins.manifestJson,
    }).from(plugins),
    db.select({ id: pluginCompanySettings.pluginId, enabled: pluginCompanySettings.enabled }).from(pluginCompanySettings)
      .where(eq(pluginCompanySettings.companyId, companyId)),
    readDeliveryScope(db, companyId, projectId).catch((err: unknown) => {
      logger.warn({ err, companyId, projectId }, "extension directory could not read delivery configuration");
      return null;
    }),
  ]);
  const sources: OrganizationExtensionSources = { delivery: delivery?.connections ? "ok" : "unavailable" };
  const companySettings = new Map(settings.map(row => [row.id, row.enabled]));
  const installedByKey = new Map(installed.map(plugin => [plugin.key, plugin]));
  const bindingsByPlugin = groupBy(delivery?.template.definition.extensions ?? [], binding => binding.pluginId);
  const keys = new Set([...installedByKey.keys(), ...bindingsByPlugin.keys()]);
  const items: OrganizationExtensionDetail[] = [];

  for (const key of keys) {
    const plugin = installedByKey.get(key);
    const runtimeState = !plugin ? "missing" : companySettings.get(plugin.id) === false ? "organizationDisabled" : plugin.status;
    const ready = runtimeState === "ready";
    const contributions: OrganizationExtensionContribution[] = [];
    const slots = plugin?.manifest.ui?.slots ?? [];
    const bound = bindingsByPlugin.get(key) ?? [];
    const availableForDelivery = ready && !!plugin?.digest && !!plugin.manifest.deliveryExtensions?.length;
    const hasCompanySettings = !!plugin && companySettings.has(plugin.id);
    const showUi = scope.canSeeInstanceInventory || (scope.canManageTemplates && (hasCompanySettings || availableForDelivery || bound.length > 0));
    if (plugin && showUi) {
      const firstPage = slots.find(slot => slot.type === "page");
      for (const slot of slots) {
        if (slot.type !== "page" && slot.type !== "dashboardWidget") continue;
        const canOpen = slot === firstPage && scope.canOpenPluginPages && ready;
        contributions.push({
          key: slot.id, name: slot.displayName, purpose: slot.type,
          state: canOpen ? "available" : "needsAttention",
          reason: !ready ? "pluginUnavailable" : slot.type === "dashboardWidget" ? "surfaceUnavailable" :
            !scope.canOpenPluginPages ? "accessRestricted" : slot !== firstPage ? "noPageEntry" : undefined,
          action: canOpen ? { target: "pluginPage", pluginId: plugin.id } : undefined,
        });
      }
    }

    const bindingsByKey = groupBy(bound,
      binding => binding.kind + ":" + binding.contributionKey);
    const definitions = new Map((plugin?.manifest.deliveryExtensions ?? []).map(ext => [ext.kind + ":" + ext.key, ext]));
    const visibleDeliveryKeys = new Set(bindingsByKey.keys());
    if (scope.canSeeInstanceInventory || (scope.canManageTemplates && availableForDelivery)) {
      for (const id of definitions.keys()) visibleDeliveryKeys.add(id);
    }

    for (const id of visibleDeliveryKeys) {
      const declared = definitions.get(id);
      const bindings = bindingsByKey.get(id) ?? [];
      const ext = declared ?? { key: bindings[0].contributionKey, kind: bindings[0].kind };
      const grant = plugin && delivery ? effectiveExtensionGrant(delivery.grantsByContribution.get(
        plugin.id + ":" + ext.key,
      ) ?? [], projectId) : undefined;
      const grantState = !delivery ? "unknown" : !grant ? "missing" : !grant.enabled ? "revoked" :
        !plugin?.digest || grant.artifactDigest !== plugin.digest ? "digestMismatch" : "granted";
      const template = delivery?.template;
      const templateScope = template?.scope === "project" ? "project" : "organization";
      const views = template && template.scope !== "builtin" ? bindings.map(binding => addBinding(
        binding,
        { scope: templateScope, revision: template.revision },
        !ready || !declared || !plugin?.digest ? "unavailable" :
          binding.pin?.version === plugin.version && binding.pin.digest === plugin.digest ? "matched" : "mismatch",
        !binding.connectionRef ? "none" : delivery?.connections === null ? "unknown" :
          delivery?.connections.has(binding.connectionRef) ? "available" : "unavailable",
      )) : [];
      const available = ready && !!declared && !!plugin?.digest && grantState === "granted";
      const configured = views.length > 0 && views.every(view =>
        view.pinState === "matched" && ["available", "none"].includes(view.connectionState));
      contributions.push({
        key: ext.key, name: ext.key, purpose: ext.kind === "check" ? "deliveryCheck" : "deliveryEvidence",
        state: !available || (views.length && !configured) ? "needsAttention" : configured ? "configured" : "available",
        reason: !delivery ? "deliveryStatusUnavailable" : !declared ? "contributionMissing" :
          !ready || !plugin?.digest ? "pluginUnavailable" : undefined,
        grant: { state: grantState, source: grant ? grant.scopeKey === "organization" ? "organization" : "project" : undefined },
        bindings: views,
        action: { target: "deliveryTemplate", projectId, manage: scope.canManageTemplates },
      });
    }

    if (!scope.canSeeInstanceInventory && !(scope.canManageTemplates && hasCompanySettings) && contributions.length === 0) continue;
    items.push({
      kind: "plugin", id: key, name: plugin?.manifest.displayName ?? key,
      description: plugin?.manifest.description, version: plugin?.version, runtimeState,
      contributionCount: contributions.length,
      configuredCount: contributions.filter(item => item.state === "configured").length,
      states: contributions.length ? [...new Set(contributions.map(item => item.state))] :
        [ready ? "available" : "needsAttention"],
      contributions,
      actions: plugin && scope.canManagePlugins ? [{ target: "pluginSettings", pluginId: plugin.id }] : [],
    });
  }
  return { items, sources };
}

async function readDeliveryScope(db: Db, companyId: string, projectId?: string) {
  const [{ effective: template }, grants] = await Promise.all([
    deliveryTemplateSettings(db, companyId, projectId),
    db.select().from(deliveryExtensionGrants).where(and(
      eq(deliveryExtensionGrants.companyId, companyId),
      inArray(deliveryExtensionGrants.scopeKey, projectId ? [projectId, "organization"] : ["organization"]),
    )),
  ]);
  const refs = (template.definition.extensions ?? []).flatMap(b => b.connectionRef ? [b.connectionRef] : []);
  const connections = refs.length ? await db.select({ uid: toolConnections.uid }).from(toolConnections).where(and(
    eq(toolConnections.companyId, companyId), inArray(toolConnections.uid, refs),
    eq(toolConnections.enabled, true), eq(toolConnections.status, "active"), eq(toolConnections.credentialPolicy, "shared"),
  )).then(rows => new Set(rows.map(r => r.uid))).catch((err: unknown) => {
    logger.warn({ err, companyId, projectId }, "extension directory could not read connection status");
    return null;
  }) : new Set<string>();
  return { template, grantsByContribution: groupBy(grants, grant => grant.pluginId + ":" + grant.contributionKey), connections };
}
