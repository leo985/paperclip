import { createHash } from "node:crypto";
import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import type { Request } from "express";
import {
  agents, companySkills, companySkillVersions, connectionGrantMembers, connectionGrants,
  environments, plugins, projects, toolApplications, toolConnections, type Db,
} from "@paperclipai/db";
import {
  HARNESS_ROLES, harnessCapabilityInputSchema, isToolConnectionAttentionHealth, isUuidLike,
  type HarnessCapabilityRegistry, type OrganizationExtensionDetail, type OrganizationExtensionHarnessRegistration,
  type OrganizationExtensionKind,
  type OrganizationExtensionResource, type OrganizationExtensionSources,
} from "@paperclipai/shared";
import { listEnabledServerAdapters, listServerAdapters } from "../adapters/registry.js";
import { logger } from "../middleware/logger.js";
import { canConfigureSeat, isSeatManager } from "../routes/dsp7-seat-owners.js";
import type { authorizationService } from "./authorization.js";
import { instanceSettingsService } from "./instance-settings.js";
import { canBrowseProjectRepositoryGrant } from "./project-repositories.js";
import { seatDisplayName } from "./seat-presentation.js";
import { getHiddenSettings } from "./settings-visibility.js";

type ResourceSource = OrganizationExtensionResource["kind"];
type DirectoryItem = OrganizationExtensionDetail;
type HarnessResource = Extract<OrganizationExtensionResource, { kind: "harness" }>;
const harnessLabels = { analysis: "需求分析", development: "研发", qa: "质量验证" };

function item(input: Pick<DirectoryItem, "id" | "name" | "description" | "version" | "runtimeState"> & {
  resource: OrganizationExtensionResource;
  state: DirectoryItem["states"][number];
  scope?: DirectoryItem["scope"];
  actions: DirectoryItem["actions"];
}): DirectoryItem {
  const { state, ...rest } = input;
  return {
    ...rest, kind: input.resource.kind, scope: input.scope ?? "organization",
    states: [state], contributions: [], contributionCount: 0, configuredCount: 0,
  };
}

export async function readOrganizationExtensionResources(db: Db, req: Request, scope: {
  companyId: string;
  projectId?: string;
  kind?: OrganizationExtensionKind;
  access: ReturnType<typeof authorizationService>;
}) {
  const { companyId, projectId, kind, access } = scope;
  const instanceAdmin = req.actor.isInstanceAdmin === true || req.actor.source === "local_implicit";
  const manager = isSeatManager(req, companyId);
  const userId = req.actor.userId ?? null;
  const member = req.actor.memberships?.find(row => row.companyId === companyId && row.status === "active");
  const hidden = getHiddenSettings();
  const loadHostSettings = () => instanceSettingsService(db).readEnvironmentAndAppsSettings();
  let hostSettings: ReturnType<typeof loadHostSettings> | undefined;
  const readHostSettings = () => hostSettings ??= loadHostSettings();
  const loadOrganizationAgents = () => db.select({
    id: agents.id, name: agents.name, adapterType: agents.adapterType,
    config: !kind || kind === "harness" ? sql<Record<string, unknown>>`jsonb_build_object(
      'dsp7WebJiraIntake', ${agents.adapterConfig}->'dsp7WebJiraIntake',
      'dsp7Seat', ${agents.adapterConfig}->'dsp7Seat',
      'dsp7HarnessCapabilities', ${agents.adapterConfig}->'dsp7HarnessCapabilities',
      'dsp7JiraDispatch', ${agents.adapterConfig}->'dsp7JiraDispatch'
    )` : sql<Record<string, unknown>>`'{}'::jsonb`,
    defaultEnvironmentId: agents.defaultEnvironmentId,
  }).from(agents).where(and(eq(agents.companyId, companyId), ne(agents.status, "terminated"))).execute();
  let organizationAgents: ReturnType<typeof loadOrganizationAgents> | undefined;
  const readOrganizationAgents = () => organizationAgents ??= loadOrganizationAgents();
  let visibleAgents: ReturnType<typeof loadOrganizationAgents> | undefined;
  const readVisibleAgents = () => visibleAgents ??= readOrganizationAgents().then(async rows => {
    const decisions = await Promise.all(rows.map(row => access.decide({
      actor: req.actor, action: "agent:read", resource: { type: "agent", companyId, agentId: row.id },
    })));
    return rows.filter((_, index) => decisions[index].allowed);
  });
  const sources: Partial<Record<ResourceSource, NonNullable<OrganizationExtensionSources[ResourceSource]>>> = {};
  const harnessAliases = new Map<string, string>();
  async function read(source: ResourceSource, operation: () => Promise<DirectoryItem[]>) {
    if (kind && kind !== source) return [];
    try {
      const items = await operation();
      sources[source] = "ok";
      return items;
    } catch (err) {
      sources[source] = "unavailable";
      logger.warn({ err, companyId, source }, "extension directory source unavailable");
      return [];
    }
  }
  const groups = await Promise.all([
    read("skill", async () => manager ? readSkills(db, companyId) : []),
    read("connection", async () => {
      if (!instanceAdmin && (!member?.membershipRole || member.membershipRole === "viewer")) return [];
      const { enableApps } = await readHostSettings();
      return readConnections(db, { companyId, instanceAdmin, manager, userId, enableApps });
    }),
    read("adapter", async () => {
      const counts = countBy((await readVisibleAgents()).map(row => row.adapterType));
      const registered = new Set(listServerAdapters().map(adapter => adapter.type));
      const enabled = new Set(listEnabledServerAdapters().map(adapter => adapter.type));
      return [...counts].map(([adapterType, agentCount]) => {
        const runtimeState = !registered.has(adapterType) ? "missing" : enabled.has(adapterType) ? "registered" : "restricted";
        return item({
          id: adapterType, name: adapterType, runtimeState,
          state: runtimeState === "registered" ? "available" : "needsAttention",
          resource: { kind: "adapter", adapterType, agentCount },
          actions: [{ target: "agents" }, ...(instanceAdmin && !hidden.has("instance.adapters") ? [{ target: "adapterSettings" } as const] : [])],
        });
      });
    }),
    read("environment", async () => {
      const [rows, settings] = await Promise.all([readVisibleAgents(), readHostSettings()]);
      const counts = countBy(rows.flatMap(row => {
        const id = row.defaultEnvironmentId ?? settings.defaultEnvironmentId;
        return id ? [id] : [];
      }));
      if (!counts.size) return [];
      const configured = await db.select({
        id: environments.id, name: environments.name, driver: environments.driver, status: environments.status,
        pluginKey: sql<string | null>`${environments.config}->>'pluginKey'`,
        hasDriver: sql<boolean>`exists (
          select 1 from jsonb_array_elements(coalesce(${plugins.manifestJson}->'environmentDrivers', '[]'::jsonb)) as entry(value)
          where (entry.value->>'driverKey') = (${environments.config}->>'driverKey')
        )`,
      }).from(environments).leftJoin(plugins, and(
        eq(environments.driver, "plugin"), sql`${plugins.pluginKey} = (${environments.config}->>'pluginKey')`,
      )).where(inArray(environments.id, [...counts.keys()]));
      return configured.filter(env => env.driver !== "local" || !settings.enableManagedSandboxOnly).map(env => {
        const archived = env.status === "archived";
        const actions: DirectoryItem["actions"] = instanceAdmin && !hidden.has("instance.environments") ?
          [{ target: "environment", environmentId: env.id }] : [];
        // A plugin driver declaration binds both the provider and the driver explicitly.
        if (env.pluginKey && env.hasDriver) {
          actions.push({ target: "extensionPlugin", pluginKey: env.pluginKey });
        }
        return item({
          id: env.id, name: env.name, runtimeState: archived ? "archived" : "registered",
          state: archived ? "needsAttention" : "available",
          resource: { kind: "environment", driver: env.driver, agentCount: counts.get(env.id)! }, actions,
        });
      });
    }),
    read("harness", async () => {
      const [allAgents, permittedAgents] = await Promise.all([readOrganizationAgents(), readVisibleAgents()]);
      const visibleIds = new Set(permittedAgents.map(agent => agent.id));
      const registrations = allAgents.flatMap(agent => {
        if (agent.config.dsp7WebJiraIntake !== true) return [];
        const seat = agent.config.dsp7Seat as Record<string, unknown> | undefined;
        if (!seat) return [];
        const canSeeSeat = visibleIds.has(agent.id) && canConfigureSeat(req, companyId, seat);
        const registry = agent.config.dsp7HarnessCapabilities as HarnessCapabilityRegistry | undefined;
        if (registry?.version !== 1 || !Array.isArray(registry.items)) return [];
        const dispatch = agent.config.dsp7JiraDispatch as { enabled?: boolean; projectId?: string } | undefined;
        const seatProject = dispatch?.enabled === true && typeof dispatch.projectId === "string" ? dispatch.projectId : undefined;
        if (projectId && seatProject && seatProject !== projectId) return [];
        return registry.items.flatMap(capability => {
          if (!capability || typeof capability.id !== "string" || !["analysis", "development", "qa"].includes(capability.kind) ||
            !Array.isArray(capability.roles)) return [];
          const selected = registry.routing?.[capability.kind];
          const routable = selected ? selected === capability.id :
            registry.items.filter(entry => entry?.kind === capability.kind).length === 1;
          if (!routable && !canSeeSeat) return [];
          return [{ capability, seatProject, seatId: agent.id, adapterType: agent.adapterType, canSeeSeat, routable,
            seatName: seatDisplayName(agent.name, seat), selectedForRouting: selected === capability.id }];
        });
      });
      const seatProjectIds = [...new Set(registrations.flatMap(row =>
        row.seatProject && isUuidLike(row.seatProject) ? [row.seatProject] : [],
      ))];
      const projectNames = new Map<string, string>();
      if (seatProjectIds.length) {
        const rows = await db.select({ id: projects.id, name: projects.name }).from(projects).where(and(
          eq(projects.companyId, companyId), isNull(projects.archivedAt), inArray(projects.id, seatProjectIds),
        ));
        await Promise.all(rows.map(async project => {
          if ((await access.decide({ actor: req.actor, action: "project:read",
            resource: { type: "project", companyId, projectId: project.id } })).allowed) {
            projectNames.set(project.id, project.name);
          }
        }));
      }

      const groups = new Map<string, { resource: HarnessResource; scopes: Set<OrganizationExtensionHarnessRegistration["scope"]>;
        states: Set<DirectoryItem["states"][number]>; sharedRoles: Set<OrganizationExtensionHarnessRegistration["roles"][number]> }>();
      const fields = harnessCapabilityInputSchema.shape;
      for (const { capability, seatProject, seatId, seatName, adapterType, canSeeSeat, routable, selectedForRouting } of registrations) {
        if (seatProject && !projectNames.has(seatProject)) continue;
        const registrationId = `${seatId}:${capability.id}`;
        const repository = fields.repository.safeParse(capability.repository).data;
        const repositoryName = repository?.split("/").slice(1).filter(Boolean).at(-1);
        const profile = fields.profile.safeParse(capability.profile).data;
        const hasIdentity = !!(repositoryName && profile);
        if (!hasIdentity && !canSeeSeat) continue;
        const id = hasIdentity
          ? "group-" + createHash("sha256").update(JSON.stringify([companyId, repository, capability.kind, profile])).digest("hex")
          : registrationId;
        const scope = seatProject ? "project" : "organization";
        const roles = HARNESS_ROLES.filter(role => capability.roles.includes(role));
        let group = groups.get(id);
        if (!group) {
          group = { resource: { kind: "harness", domain: capability.kind, repositoryName,
            profile, roles: [], registrations: [] }, scopes: new Set(), states: new Set(), sharedRoles: new Set() };
          groups.set(id, group);
        }
        group.scopes.add(scope);
        group.states.add(routable ? "configured" : "available");
        if (routable) for (const role of roles) group.sharedRoles.add(role);
        if (canSeeSeat) {
          group.resource.registrations.push({
            id: registrationId, seatId, seatName, adapterType, selectedForRouting, scope, roles,
            projectName: seatProject ? projectNames.get(seatProject) : undefined,
            commit: fields.commit.safeParse(capability.commit).data?.slice(0, 12),
            manifestDigest: fields.manifestDigest.safeParse(capability.manifestDigest).data?.slice(0, 12),
          });
          harnessAliases.set(registrationId, id);
        }
      }

      return [...groups].map(([id, { resource, scopes, states, sharedRoles }]): DirectoryItem => {
        const rows = resource.registrations.sort((a, b) => a.seatName.localeCompare(b.seatName, "zh-CN") || a.id.localeCompare(b.id));
        resource.roles = HARNESS_ROLES.filter(role => states.has("configured") ? sharedRoles.has(role) : rows.some(row => row.roles.includes(role)));
        const seatCount = new Set(rows.map(row => row.seatId)).size;
        const name = resource.repositoryName && resource.profile
          ? `${harnessLabels[resource.domain]} · ${resource.repositoryName} · ${resource.profile}`
          : `${harnessLabels[resource.domain]} · ${rows[0]!.seatName}`;
        return {
          ...item({ id, name, runtimeState: "registered", state: states.has("configured") ? "configured" : "available",
            scope: scopes.size > 1 ? "mixed" : scopes.has("project") ? "project" : "organization", resource, actions: [] }),
          seatCount, states: [...states],
        };
      });
    }),
  ]);
  return { sources, items: groups.flat(), harnessAliases };
}

function countBy(keys: string[]) {
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return counts;
}

async function readSkills(db: Db, companyId: string) {
  const rows = await db.select({
    id: companySkills.id, name: companySkills.name, description: companySkills.description,
    sourceType: companySkills.sourceType, compatibility: companySkills.compatibility,
    revision: companySkillVersions.revisionNumber, label: companySkillVersions.label,
  }).from(companySkills).leftJoin(companySkillVersions, and(
    eq(companySkillVersions.id, companySkills.currentVersionId),
    eq(companySkillVersions.companyId, companySkills.companyId),
    eq(companySkillVersions.companySkillId, companySkills.id),
  )).where(eq(companySkills.companyId, companyId));
  return rows.map(row => item({
    id: row.id, name: row.name, description: row.description ?? undefined,
    version: row.label ?? (row.revision === null ? undefined : "r" + row.revision),
    runtimeState: row.compatibility === "invalid" ? "incompatible" : "registered",
    state: row.compatibility === "invalid" ? "needsAttention" : "available",
    resource: { kind: "skill", source: row.sourceType === "catalog" ? "catalog" : "organization" },
    actions: [{ target: "skill", skillId: row.id }],
  }));
}

async function readConnections(db: Db, context: {
  companyId: string; instanceAdmin: boolean; manager: boolean; userId: string | null; enableApps: boolean;
}) {
  const { companyId, userId } = context;
  const [connections, grants, audience] = await Promise.all([
    db.select({
      id: toolConnections.id, name: toolConnections.name, creator: toolConnections.createdByUserId,
      status: toolConnections.status, enabled: toolConnections.enabled, transport: toolConnections.transport,
      policy: toolConnections.credentialPolicy, health: toolConnections.healthStatus, application: toolApplications.name,
      pluginKey: plugins.pluginKey,
    }).from(toolConnections).innerJoin(toolApplications, and(
      eq(toolApplications.id, toolConnections.applicationId), eq(toolApplications.companyId, toolConnections.companyId),
    )).leftJoin(plugins, eq(plugins.id, toolApplications.pluginId))
      .where(and(eq(toolConnections.companyId, companyId), ne(toolConnections.status, "archived"))),
    db.select({
      id: connectionGrants.id, connectionId: connectionGrants.connectionId, kind: connectionGrants.kind,
      status: connectionGrants.status, subjectUserId: connectionGrants.subjectUserId,
    }).from(connectionGrants).where(eq(connectionGrants.companyId, companyId)),
    db.select({ grantId: connectionGrantMembers.grantId, subjectId: connectionGrantMembers.subjectId })
      .from(connectionGrantMembers).where(and(
        eq(connectionGrantMembers.companyId, companyId), eq(connectionGrantMembers.subjectType, "user"),
      )),
  ]);
  const audienceByGrant = new Map<string, string[]>();
  for (const row of audience) {
    const members = audienceByGrant.get(row.grantId);
    if (members) members.push(row.subjectId);
    else audienceByGrant.set(row.grantId, [row.subjectId]);
  }
  const grantsByConnection = new Map<string, typeof grants>();
  for (const grant of grants) {
    const list = grantsByConnection.get(grant.connectionId);
    if (list) list.push(grant);
    else grantsByConnection.set(grant.connectionId, [grant]);
  }
  return connections.flatMap(row => {
    if (row.policy === "per_agent") return [];
    const applicable = grantsByConnection.get(row.id) ?? [];
    const isCreator = !!userId && row.creator === userId;
    const shared = row.policy === "shared" || row.policy === "per_user_with_fallback";
    const accessibleGrants = applicable.filter(grant => (grant.kind !== "organization" || shared) &&
      canBrowseProjectRepositoryGrant({ grant, userId, activeMember: true, audience: audienceByGrant.get(grant.id) ?? [] }));
    const orgAudience = accessibleGrants.some(grant => grant.kind === "organization");
    const personalGrant = accessibleGrants.some(grant => grant.kind === "user");
    const legacy = row.policy === "shared" && applicable.length === 0;
    if (row.status === "draft" ? !isCreator && !(context.manager && legacy) :
      !orgAudience && !personalGrant && !legacy && !(row.policy === "per_user" && isCreator && !applicable.length)) return [];
    const runtimeState = row.status === "draft" ? "draft" : !row.enabled || row.status === "disabled" ? "disabled" :
      isToolConnectionAttentionHealth(row.health) ? "attention" : "active";
    // The DSP7 Apps APIs used by the native detail page are instance-admin routes.
    const actions: DirectoryItem["actions"] = context.instanceAdmin && context.enableApps ?
      [{ target: "connection", connectionId: row.id }] : [];
    if (row.pluginKey) actions.push({ target: "extensionPlugin", pluginKey: row.pluginKey });
    return [item({
      id: row.id, name: row.name, runtimeState, scope: orgAudience || legacy ? "organization" : "personal",
      state: runtimeState === "active" ? "available" : "needsAttention",
      resource: { kind: "connection", application: row.application, transport: row.transport, health: row.health },
      actions,
    })];
  });
}
