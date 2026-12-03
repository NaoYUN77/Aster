import { apiRequest } from "./browser";

export const SKILLS_QUERY_ROOT = "skills";

export type SkillSummary = {
  name: string;
  description: string;
  files: string[];
  updatedAt: string | null;
};

export type SkillDetail = {
  name: string;
  description: string;
  body: string;
  files: string[];
  updatedAt: string | null;
};

export type SkillsListResponse = {
  enabled: boolean;
  dir: string;
  items: SkillSummary[];
};

export async function listSkills(): Promise<SkillsListResponse> {
  const data = await apiRequest<Partial<SkillsListResponse>>("/api/v1/skills");
  return {
    enabled: data?.enabled === true,
    dir: typeof data?.dir === "string" ? data.dir : "",
    items: Array.isArray(data?.items) ? data.items : [],
  };
}

export async function getSkill(name: string): Promise<SkillDetail> {
  return apiRequest<SkillDetail>(`/api/v1/skills/${encodeURIComponent(name)}`);
}

export async function reloadSkills(): Promise<SkillsListResponse> {
  const data = await apiRequest<Partial<SkillsListResponse>>(
    "/api/v1/skills/reload",
    { method: "POST", body: JSON.stringify({}) },
  );
  return {
    enabled: data?.enabled === true,
    dir: typeof data?.dir === "string" ? data.dir : "",
    items: Array.isArray(data?.items) ? data.items : [],
  };
}

export async function deleteSkill(
  name: string,
): Promise<{ deleted: boolean; name: string; items: SkillSummary[] }> {
  return apiRequest<{ deleted: boolean; name: string; items: SkillSummary[] }>(
    `/api/v1/skills/${encodeURIComponent(name)}`,
    { method: "DELETE" },
  );
}
