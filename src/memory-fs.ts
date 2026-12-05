import { createMemoryFs, type MemoryFs } from "./memory/integration.js";

export { createMemoryFs, type MemoryFs } from "./memory/integration.js";

export async function ensureMemoryFs(
  settings: { readonly enabled: boolean; readonly dir: string },
): Promise<MemoryFs | undefined> {
  if (!settings.enabled) return undefined;
  const memoryFs = createMemoryFs({ dir: settings.dir });
  await memoryFs.ensure();
  return memoryFs;
}
