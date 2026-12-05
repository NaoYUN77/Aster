import { unsafe, type Schema } from "@earendil-works/pi-schema";

/**
 * String-literal enum JSON Schema (`{ type: "string", enum: [...] }`).
 *
 * Prefer this over `union([lit(...)], { description })` and `oneOf([...])` in tool
 * parameter schemas: Google Gemini / Vertex AI rejects any schema node that puts
 * sibling fields (such as `description`) alongside `anyOf`/`oneOf`, and OpenAPI 3.0.3
 * requires `type: "string"` on string enums.
 */
export function stringEnum<const T extends readonly [string, ...string[]]>(
  values: T,
  meta?: { readonly description?: string },
): Schema<T[number]> {
  return unsafe<T[number]>({
    type: "string",
    enum: [...values],
    ...(meta?.description === undefined ? {} : { description: meta.description }),
  });
}
