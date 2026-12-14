import { api } from "./client";
import type {
  DeliveryExtensionCatalogItem,
  DeliveryTemplateDefinition,
  DeliveryTemplateSettings,
  DeliveryTemplateSnapshot,
} from "@paperclipai/shared";
const base = (c: string) => `/companies/${c}/delivery-templates`;
export const deliveryTemplatesApi = {
  extensions: (c: string, projectId?: string) => api.get<DeliveryExtensionCatalogItem[]>(
    base(c) + "/extensions" + (projectId ? "?projectId=" + encodeURIComponent(projectId) : "")),
  grant: (c: string, input: { projectId?: string; pluginId: string; contributionKey: string; digest: string; enabled: boolean; expectedRevision: number }) =>
    api.post(base(c) + "/extension-grants", input),
  get: (c: string, projectId?: string) =>
    api.get<DeliveryTemplateSettings>(
      base(c) +
        (projectId ? `?projectId=${encodeURIComponent(projectId)}` : ""),
    ),
  publish: (
    c: string,
    definition: DeliveryTemplateDefinition,
    expectedRevision: number,
    projectId?: string,
  ) =>
    api.post<DeliveryTemplateSnapshot>(base(c), {
      definition,
      expectedRevision,
      projectId,
    }),
};
