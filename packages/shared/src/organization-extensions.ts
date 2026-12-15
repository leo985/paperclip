import { z } from "zod";
import type { PluginStatus, ToolConnectionHealthStatus } from "./constants.js";
import type { HarnessCapabilityInput } from "./harness-capabilities.js";
import type { ToolConnectionTransport } from "./types/tool-access.js";

export const organizationExtensionKinds = ["plugin", "skill", "connection", "adapter", "environment", "harness"] as const;
export type OrganizationExtensionKind = typeof organizationExtensionKinds[number];

export const organizationExtensionPurposes = ["page", "dashboardWidget", "deliveryEvidence", "deliveryCheck"] as const;
export const organizationExtensionStates = ["available", "configured", "needsAttention"] as const;
export const organizationExtensionScopeSchema = z.object({ projectId: z.string().uuid().optional() }).strict();
export const organizationExtensionListSchema = organizationExtensionScopeSchema.extend({
  q: z.string().trim().max(120).optional(),
  kind: z.enum(organizationExtensionKinds).optional(),
  purpose: z.enum(organizationExtensionPurposes).optional(),
  state: z.enum(organizationExtensionStates).optional(),
  cursor: z.string().min(1).max(2048).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

export type OrganizationExtensionQuery = z.input<typeof organizationExtensionListSchema>;
export type OrganizationExtensionState = typeof organizationExtensionStates[number];
export type OrganizationExtensionPurpose = typeof organizationExtensionPurposes[number];

export type OrganizationExtensionAction =
  | { target: "pluginPage" | "pluginSettings"; pluginId: string }
  | { target: "deliveryTemplate"; projectId?: string; manage: boolean }
  | { target: "skill"; skillId: string }
  | { target: "connection"; connectionId: string }
  | { target: "agents" | "adapterSettings" }
  | { target: "environment"; environmentId: string }
  | { target: "seat"; seatId: string }
  | { target: "extensionPlugin"; pluginKey: string };

export type OrganizationExtensionBinding = {
  bindingId: string;
  templateScope: "organization" | "project";
  revision: number;
  pinnedVersion?: string;
  pinState: "matched" | "mismatch" | "unavailable";
  connectionState: "unavailable" | "available" | "none" | "unknown";
};

type ExtensionContributionBase = { key: string; name: string; state: OrganizationExtensionState };

export type OrganizationExtensionContribution =
  | (ExtensionContributionBase & {
    purpose: "page" | "dashboardWidget";
    reason?: "surfaceUnavailable" | "accessRestricted" | "pluginUnavailable" | "noPageEntry";
    action?: OrganizationExtensionAction;
  })
  | (ExtensionContributionBase & {
    purpose: "deliveryEvidence" | "deliveryCheck";
    reason?: "pluginUnavailable" | "contributionMissing" | "deliveryStatusUnavailable";
    grant: {
      state: "granted" | "revoked" | "missing" | "digestMismatch" | "unknown";
      source?: "organization" | "project";
    };
    bindings: OrganizationExtensionBinding[];
    action?: OrganizationExtensionAction;
  });

export interface OrganizationExtensionSummary {
  kind: OrganizationExtensionKind;
  id: string;
  name: string;
  description?: string;
  version?: string;
  runtimeState: PluginStatus | "missing" | "organizationDisabled" | "registered" | "active" |
    "archived" | "draft" | "restricted" | "attention" | "incompatible";
  scope?: "organization" | "personal" | "project" | "mixed";
  seatCount?: number;
  contributionCount: number;
  configuredCount: number;
  states: OrganizationExtensionState[];
}

export type OrganizationExtensionResource =
  | { kind: "skill"; source: "catalog" | "organization" }
  | { kind: "connection"; application: string; transport: ToolConnectionTransport; health: ToolConnectionHealthStatus }
  | { kind: "adapter"; adapterType: string; agentCount: number }
  | { kind: "environment"; driver: string; agentCount: number }
  | { kind: "harness"; domain: HarnessCapabilityInput["kind"]; repositoryName?: string; profile?: string;
      roles?: HarnessCapabilityInput["roles"]; registrations: OrganizationExtensionHarnessRegistration[] };

export interface OrganizationExtensionHarnessRegistration {
  id: string;
  seatId: string;
  seatName: string;
  adapterType: string;
  scope: "organization" | "project";
  projectName?: string;
  roles: HarnessCapabilityInput["roles"];
  commit?: string;
  manifestDigest?: string;
  selectedForRouting: boolean;
}

export interface OrganizationExtensionDetail extends OrganizationExtensionSummary {
  resource?: OrganizationExtensionResource;
  contributions: OrganizationExtensionContribution[];
  actions: OrganizationExtensionAction[];
}

export interface OrganizationExtensionSources {
  delivery?: "ok" | "unavailable";
  plugin?: "ok" | "unavailable";
  skill?: "ok" | "unavailable";
  connection?: "ok" | "unavailable";
  adapter?: "ok" | "unavailable";
  environment?: "ok" | "unavailable";
  harness?: "ok" | "unavailable";
}

export interface OrganizationExtensionList {
  items: OrganizationExtensionSummary[];
  nextCursor: string | null;
  sources: OrganizationExtensionSources;
  evaluatedAt: string;
}

export interface OrganizationExtensionDetails {
  item: OrganizationExtensionDetail;
  sources: OrganizationExtensionSources;
}
