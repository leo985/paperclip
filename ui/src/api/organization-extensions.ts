import type { OrganizationExtensionDetails, OrganizationExtensionList, OrganizationExtensionQuery } from "@paperclipai/shared";
import { api } from "./client";

const base = (companyId: string) => `/companies/${encodeURIComponent(companyId)}/extensions`;

export const organizationExtensionsApi = {
  list(companyId: string, filters: OrganizationExtensionQuery, signal?: AbortSignal) {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(filters)) {
      if (value !== undefined && value !== "") query.set(key, String(value));
    }
    return api.get<OrganizationExtensionList>(`${base(companyId)}?${query}`, { signal });
  },
  detail(companyId: string, kind: string, id: string, projectId?: string, signal?: AbortSignal) {
    const query = projectId ? `?projectId=${encodeURIComponent(projectId)}` : "";
    return api.get<OrganizationExtensionDetails>(
      `${base(companyId)}/${encodeURIComponent(kind)}/${encodeURIComponent(id)}${query}`, { signal },
    );
  },
};
