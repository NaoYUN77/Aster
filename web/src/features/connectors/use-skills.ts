import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { toApiError, userFacingMessage } from "@/api/errors";
import {
  SKILLS_QUERY_ROOT,
  deleteSkill,
  getSkill,
  listSkills,
  reloadSkills,
  type SkillDetail,
} from "@/api/skills";
import { playCue } from "@/lib/sound";
import { useAuthStore } from "@/store/auth";
import { useConnectionStore } from "@/store/connection";

export function skillsQueryKey(baseUrl: string) {
  return [SKILLS_QUERY_ROOT, baseUrl] as const;
}

export function useSkills(enabled = true) {
  const status = useAuthStore((state) => state.status);
  const baseUrl = useConnectionStore((state) => state.baseUrl);

  return useQuery({
    queryKey: skillsQueryKey(baseUrl),
    queryFn: listSkills,
    enabled: enabled && status === "authenticated" && baseUrl !== "",
    staleTime: 15_000,
    retry: 1,
  });
}

export function useSkillDetail(name: string | null) {
  const baseUrl = useConnectionStore((state) => state.baseUrl);

  return useQuery<SkillDetail>({
    queryKey: [...skillsQueryKey(baseUrl), "detail", name],
    queryFn: () => getSkill(name as string),
    enabled: name !== null && baseUrl !== "",
    staleTime: 10_000,
    retry: 1,
  });
}

export function useReloadSkills() {
  const queryClient = useQueryClient();
  const baseUrl = useConnectionStore((state) => state.baseUrl);

  return useMutation({
    mutationFn: reloadSkills,
    onSuccess: (result) => {
      playCue("success");
      toast.success(`技能索引已刷新（${result.items.length} 项）`);
      void queryClient.invalidateQueries({ queryKey: skillsQueryKey(baseUrl) });
    },
    onError: (error) => {
      playCue("error");
      const apiError = toApiError(error);
      toast.error(userFacingMessage(apiError));
    },
  });
}

export function useDeleteSkill() {
  const queryClient = useQueryClient();
  const baseUrl = useConnectionStore((state) => state.baseUrl);

  return useMutation({
    mutationFn: (name: string) => deleteSkill(name),
    onSuccess: (result) => {
      playCue("success");
      toast.success(`技能 ${result.name} 已移除`);
      void queryClient.invalidateQueries({ queryKey: skillsQueryKey(baseUrl) });
    },
    onError: (error) => {
      playCue("error");
      const apiError = toApiError(error);
      toast.error(userFacingMessage(apiError));
    },
  });
}
