import type { Api, Model } from "@earendil-works/pi-ai";

export type SelectableSupplier = "opencode" | "commandcode" | "other";

const SUPPLIER_PREFIXES: readonly (readonly [string, SelectableSupplier])[] = [
  ["opencode-go/", "opencode"],
  ["commandcode/", "commandcode"],
];

export function supplierOf(modelId: string): SelectableSupplier | undefined {
  return SUPPLIER_PREFIXES.find(([prefix]) => modelId.startsWith(prefix))?.[1];
}

export function isSpeedVariant(model: Pick<Model<Api>, "id" | "name">): boolean {
  const pattern = /fast|ultra.?speed|high.?speed/i;
  return pattern.test(model.id) || pattern.test(model.name);
}

export type SelectableFamily = "deepseek" | "glm" | "gemini-flash" | "other";

export function selectableFamily(model: Pick<Model<Api>, "id">): SelectableFamily | undefined {
  if (/deepseek/i.test(model.id)) return "deepseek";
  if (/glm/i.test(model.id)) return "glm";
  if (/gemini/i.test(model.id) && /flash/i.test(model.id)) return "gemini-flash";
  return undefined;
}

export function isSelectableModel(
  model: Pick<Model<Api>, "id" | "name" | "provider">,
  extraProviders?: ReadonlySet<string>,
): boolean {
  if (extraProviders?.has(model.provider) === true) return true;
  return supplierOf(model.id) !== undefined
    && !isSpeedVariant(model)
    && selectableFamily(model) !== undefined;
}

export function selectableModels(
  models: { getModels(provider?: string): readonly Model<Api>[] },
  provider: string,
  extraProviders?: ReadonlySet<string>,
): Model<Api>[] {
  if (extraProviders?.has(provider) === true) {
    return [...models.getModels(provider)].sort((left, right) => left.id.localeCompare(right.id));
  }
  return models.getModels(provider)
    .filter((model) => isSelectableModel(model))
    .sort((left, right) => {
      const leftSupplier = supplierOf(left.id);
      const rightSupplier = supplierOf(right.id);
      const rank = (supplier: SelectableSupplier | undefined) => supplier === "opencode" ? 0 : supplier === "commandcode" ? 1 : 2;
      return rank(leftSupplier) - rank(rightSupplier) || left.id.localeCompare(right.id);
    });
}
