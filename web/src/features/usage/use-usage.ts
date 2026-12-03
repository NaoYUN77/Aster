import { useQuery } from "@tanstack/react-query";
import { getUsageSummary, type UsageRange, type UsageSource } from "@/api/usage";
import { useAuthStore } from "@/store/auth";
import { useConnectionStore } from "@/store/connection";

export function usageQueryKey(
  range: UsageRange,
  filters: { model?: string; source?: UsageSource } = {},
) {
  return ["usage", range, filters.model ?? "", filters.source ?? ""] as const;
}

export function useUsageQuery(
  range: UsageRange = "1d",
  filters: { model?: string; source?: UsageSource } = {},
  enabled = true,
) {
  const status = useAuthStore((s) => s.status);
  const baseUrl = useConnectionStore((s) => s.baseUrl);

  return useQuery({
    queryKey: usageQueryKey(range, filters),
    queryFn: () => getUsageSummary(range, filters),
    enabled: enabled && status === "authenticated" && baseUrl !== "",
    staleTime: 15_000,
    refetchOnWindowFocus: true,
  });
}
