import { useEffect } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { issuesApi } from "@/api/issues";
import { queryKeys } from "@/lib/queryKeys";

/** Shared compact metadata only; never reads managed conversation bodies. */
export function useManagementIssues(companyId: string, participant?: string, workspace: string[] = [], overview?: {
  scope: "mine" | "company"; projectId: string | null; userId?: string;
}, metadataOnly = false) {
  const query = useInfiniteQuery({
    queryKey: [...queryKeys.issues.list(companyId), "management-compact", participant, workspace.join(","), overview, metadataOnly],
    queryFn: ({ pageParam, signal }) => issuesApi.listCompact(companyId, {
      metadataOnly,
      includeRoutineExecutions: !overview,
      excludeRoutineExecutions: !!overview,
      managementScope: overview?.scope,
      projectId: overview?.projectId && overview.projectId !== "all" ? overview.projectId : undefined, limit: 200, afterId: pageParam || undefined,
      participantAgentId: participant, workspaceId: workspace.length === 1 ? workspace[0] : undefined,
      sortField: "id", sortDir: "asc",
    }, { signal }),
    initialPageParam: "",
    getNextPageParam: last => last.length === 200 ? last[last.length - 1].id : undefined,
    enabled: !!companyId,
    staleTime: metadataOnly ? 30000 : 0,
    refetchInterval: 30000,
  });
  useEffect(() => {
    if (query.hasNextPage && !query.isFetching && !query.isError) void query.fetchNextPage();
  }, [query.hasNextPage, query.isFetching, query.isError, query.dataUpdatedAt]);
  return query;
}
