import { and, eq, inArray, sql } from "drizzle-orm";
import { activityLog, deliveryExtensionGrants as grants, plugins, pluginCompanySettings, projects, toolConnections, type Db } from "@paperclipai/db";
import type { DeliveryExtensionCatalogItem, DeliveryTemplateDefinition } from "@paperclipai/shared";
import { conflict, notFound } from "../errors.js";
import { validateInstanceConfig } from "./plugin-config-validator.js";

export type ExtensionBinding = NonNullable<DeliveryTemplateDefinition["extensions"]>[number];

export async function lockExtensionPolicy(db: Db, companyId: string, write = false) {
  const key = companyId + ":delivery-extensions";
  await db.execute(write
    ? sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`
    : sql`select pg_advisory_xact_lock_shared(hashtextextended(${key}, 0))`);
}

async function checkProject(db: Db, companyId: string, projectId?: string) {
  if (!projectId) return;
  const [project] = await db.select({id: projects.id}).from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.companyId, companyId)));
  if (!project) throw notFound("项目不存在");
}

export function effectiveExtensionGrant<T extends { scopeKey: string }>(rows: T[], projectId?: string) {
  return rows.find(row => row.scopeKey === projectId) ?? rows.find(row => row.scopeKey === "organization");
}

export async function extensionCatalog(db: Db, companyId: string, projectId?: string): Promise<DeliveryExtensionCatalogItem[]> {
  await checkProject(db, companyId, projectId);
  const installed = await db.select().from(plugins);
  const permissions = await db.select().from(grants).where(and(eq(grants.companyId, companyId),
    inArray(grants.scopeKey, projectId ? [projectId, "organization"] : ["organization"])));
  const disabled = await db.select().from(pluginCompanySettings).where(and(
    eq(pluginCompanySettings.companyId, companyId), eq(pluginCompanySettings.enabled, false)));
  return installed.flatMap(p =>
    (p.manifestJson.deliveryExtensions ?? []).flatMap(ext => {
      const rows = permissions.filter(g => g.pluginId === p.id && g.contributionKey === ext.key);
      const own = rows.find(g => g.scopeKey === (projectId ?? "organization"));
      const effective = effectiveExtensionGrant(rows, projectId);
      const available = p.status === "ready" && !!p.deliveryArtifactDigest && !disabled.some(s => s.pluginId === p.id);
      if (!available && !effective?.enabled) return [];
      return [{ available, pluginId: p.pluginKey, contributionKey: ext.key, kind: ext.kind, version: p.version,
        digest: available ? p.deliveryArtifactDigest : effective?.artifactDigest ?? null, configSchema: ext.configSchema, revision: own?.revision ?? 0,
        enabled: !!effective?.enabled && (!available || effective.artifactDigest === p.deliveryArtifactDigest) }];
    }));
}

export async function changeExtensionGrant(db: Db, companyId: string, actorId: string, input: {
  pluginId: string; contributionKey: string; projectId?: string; enabled: boolean; expectedRevision: number; digest: string;
}) {
  await db.transaction(async tx => {
    const store = tx as unknown as Db;
    await lockExtensionPolicy(store, companyId, true);
    await checkProject(store, companyId, input.projectId);
    const [plugin] = await tx.select().from(plugins).where(eq(plugins.pluginKey, input.pluginId)).for("share");
    if (!plugin) throw notFound("插件不存在");
    if (input.enabled && (plugin.status !== "ready" || plugin.deliveryArtifactDigest !== input.digest ||
      !plugin.manifestJson.deliveryExtensions?.some(e => e.key === input.contributionKey))) throw conflict("插件版本或扩展声明已变化");
    if (input.enabled) {
      const [disabled] = await tx.select({ id: pluginCompanySettings.pluginId }).from(pluginCompanySettings).where(and(
        eq(pluginCompanySettings.companyId, companyId), eq(pluginCompanySettings.pluginId, plugin.id), eq(pluginCompanySettings.enabled, false))).for("share");
      if (disabled) throw conflict("插件已停用");
    }
    const scopeKey = input.projectId ?? "organization";
    const where = and(eq(grants.companyId, companyId), eq(grants.scopeKey, scopeKey),
      eq(grants.pluginId, plugin.id), eq(grants.contributionKey, input.contributionKey));
    const [previous] = await tx.select().from(grants).where(where);
    if ((previous?.revision ?? 0) !== input.expectedRevision) throw conflict("扩展授权已变化，请刷新");
    const values = { enabled: input.enabled, revision: input.expectedRevision + 1, artifactDigest: input.digest };
    const [grant] = previous ? await tx.update(grants).set(values).where(where).returning() :
      await tx.insert(grants).values({ ...values, companyId, scopeKey, pluginId: plugin.id, contributionKey: input.contributionKey }).returning();
    await tx.insert(activityLog).values({companyId, actorType: "user", actorId, entityType: "delivery_extension_grant",
      entityId: grant.id, action: "delivery.extension.grant.updated", details: { ...input, revision: grant.revision }});
  });
}

// Called inside the workflow or template transaction. Lock policy and registry rows
// through the decision so a completed revocation cannot race a later signature.
export async function resolveExtension(db: Db, companyId: string, projectId: string | undefined, binding: ExtensionBinding) {
  await lockExtensionPolicy(db, companyId);
  const [plugin] = await db.select().from(plugins).where(eq(plugins.pluginKey, binding.pluginId)).for("share");
  const ext = plugin?.manifestJson.deliveryExtensions?.find(e => e.key === binding.contributionKey && e.kind === binding.kind);
  if (!plugin?.deliveryArtifactDigest || plugin.status !== "ready" || !ext) return null;
  const [settings] = await db.select().from(pluginCompanySettings).where(and(
    eq(pluginCompanySettings.companyId, companyId), eq(pluginCompanySettings.pluginId, plugin.id))).for("share");
  if (settings && !settings.enabled) return null;
  const rows = await db.select().from(grants).where(and(eq(grants.companyId, companyId),
    eq(grants.pluginId, plugin.id), eq(grants.contributionKey, ext.key),
    inArray(grants.scopeKey, projectId ? [projectId, "organization"] : ["organization"])));
  const grant = effectiveExtensionGrant(rows, projectId);
  if (!grant?.enabled || grant.artifactDigest !== plugin.deliveryArtifactDigest) return null;
  let connectionIdentity: string | undefined;
  if (binding.connectionRef) {
    const [connection] = await db.select({id: toolConnections.id, updatedAt: toolConnections.updatedAt}).from(toolConnections).where(and(
      eq(toolConnections.companyId, companyId), eq(toolConnections.uid, binding.connectionRef),
      eq(toolConnections.enabled, true), eq(toolConnections.status, "active"), eq(toolConnections.credentialPolicy, "shared"))).for("share");
    if (!connection) return null;
    connectionIdentity = connection.id + ":" + connection.updatedAt.toISOString();
  }
  return { id: plugin.id, version: plugin.version, digest: plugin.deliveryArtifactDigest,
    grantRevision: [grant.id, grant.revision, settings?.updatedAt.toISOString() ?? "", connectionIdentity ?? ""].join(":"), schema: ext.configSchema };
}

export async function validateExtensionBindings(db: Db, companyId: string, projectId: string | undefined,
  definition: DeliveryTemplateDefinition, publishing: boolean) {
  for (const binding of definition.extensions ?? []) {
    if (binding.kind === "check" && !definition.stages["functional-test"].enabled) {
      throw conflict(`扩展 ${binding.bindingId} 需要启用功能测试阶段以提供被测版本`);
    }
    const plugin = await resolveExtension(db, companyId, projectId, binding);
    if (!plugin) {
      if (!publishing && binding.kind === "evidence") continue;
      throw conflict(`扩展 ${binding.bindingId} 未授权、未就绪或连接不可用`);
    }
    if (!publishing && (binding.pin?.version !== plugin.version || binding.pin.digest !== plugin.digest)) {
      if (binding.kind === "evidence") continue;
      throw conflict(`扩展 ${binding.bindingId} 与模板固定版本不一致`);
    }
    if (!validateInstanceConfig(binding.config, plugin.schema).valid) throw conflict(`扩展 ${binding.bindingId} 参数不符合插件声明`);
    if (publishing) binding.pin = {version: plugin.version, digest: plugin.digest};
  }
}
