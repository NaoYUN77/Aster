import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ModelConfigService } from "../src/model-config/index.js";
import type { ModelConfigApi } from "../src/model-config/types.js";
import type { CustomProviderDeclaration } from "../src/provider-config.js";

/**
 * Boot-time catalog fetch (P0-4 / AC-08): a `customProviders` declaration carrying a
 * `catalog` block gets its remote model list fetched inside `ModelConfigService.create`,
 * the coverage the legacy `refreshProviderCatalogs` path gave `providers.json`. No HTTP
 * server and no real network — `fetchFn` is stubbed.
 */

type RecordedRequest = { url: string; authorization: string | null };

/** A catalog entry shaped like the gateway's own OpenAI-style listing. */
const CATALOG_ENTRY = {
  id: "vendor/m1",
  display_name: "Vendor M1",
  context_window: 128_000,
  max_output_tokens: 8_192,
  native_endpoints: ["/v1/chat/completions"],
  pricing: { prompt: "1", completion: "2" },
  modalities: ["text"],
};

function catalogDeclaration(overrides: Partial<CustomProviderDeclaration> = {}): CustomProviderDeclaration {
  return {
    id: "magpie",
    label: "magpie gateway",
    baseUrl: "http://127.0.0.1:9100/v1",
    apiKeyEnv: "MAGPIE_API_KEY",
    catalog: {
      path: "/models",
      timeoutMs: 10_000,
      apiPreference: ["openai-completions"],
      defaultApi: "openai-completions",
    },
    models: [],
    ...overrides,
  };
}

async function createService(options: {
  customProviders: readonly CustomProviderDeclaration[];
  status?: number;
  body?: unknown;
}) {
  const dataDir = await mkdtemp(join(tmpdir(), "aster-model-catalog-"));
  const requests: RecordedRequest[] = [];
  const logs: string[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({
      url: String(input),
      authorization: new Headers(init?.headers).get("authorization"),
    });
    return new Response(JSON.stringify(options.body ?? { data: [CATALOG_ENTRY] }), {
      status: options.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  const service = (await ModelConfigService.create({
    dataDir,
    env: { OPENAI_API_KEY: "test-key-1", MAGPIE_API_KEY: "gateway-key" },
    customProviders: options.customProviders,
    defaults: { primary: { provider: "openai", modelId: "gpt-4o-mini" }, fallbacks: [] },
    fetchFn,
    log: (line) => logs.push(line),
  })) as ModelConfigApi;
  return {
    service,
    requests,
    logs,
    async close() {
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

test("a catalog-carrying declaration boots with its fetched models, tagged origin catalog", async () => {
  const { service, requests, close } = await createService({ customProviders: [catalogDeclaration()] });
  try {
    // The fetch hit baseUrl + catalog.path, authenticated with the declared env credential.
    assert.deepEqual(requests.map((request) => request.url), ["http://127.0.0.1:9100/v1/models"]);
    assert.equal(requests[0]?.authorization, "Bearer gateway-key");

    const provider = service.getProvider("magpie");
    assert.equal(provider.source, "env");
    assert.deepEqual(
      provider.models.map((model) => [model.id, model.origin]),
      [["vendor/m1", "catalog"]],
    );

    // The fetched model resolves through the live pool, not only the view.
    const resolved = service.resolveModel({ provider: "magpie", modelId: "vendor/m1" });
    assert.ok(resolved, "fetched catalog model missing from the pool");
    assert.equal(resolved.contextWindow, 128_000);
    assert.equal(service.models.getModel("magpie", "vendor/m1")?.name, "Vendor M1");
  } finally {
    await close();
  }
});

test("a declaration without a catalog block triggers no fetch", async () => {
  const declared = catalogDeclaration({
    id: "static-gw",
    catalog: undefined,
    models: [{
      id: "m-static",
      api: "openai-completions",
      contextWindow: 128_000,
      maxTokens: 8_192,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }],
  });
  const { service, requests, close } = await createService({ customProviders: [declared] });
  try {
    assert.deepEqual(requests, []);
    const provider = service.getProvider("static-gw");
    assert.deepEqual(provider.models.map((model) => [model.id, model.origin]), [["m-static", "preset"]]);
    assert.ok(service.resolveModel({ provider: "static-gw", modelId: "m-static" }));
  } finally {
    await close();
  }
});

test("an unreadable catalog does not brick create(): the provider boots without catalog models", async () => {
  const { service, logs, close } = await createService({
    customProviders: [catalogDeclaration()],
    status: 500,
    body: { error: "upstream unavailable" },
  });
  try {
    const provider = service.getProvider("magpie");
    assert.deepEqual(provider.models, []);
    assert.ok(
      logs.some((line) => line.includes("magpie") && !line.includes("gateway-key")),
      "expected a credential-free catalog failure log",
    );
  } finally {
    await close();
  }
});

test("a declared model wins over a fetched catalog entry with the same id", async () => {
  const declared = catalogDeclaration({
    models: [{
      id: "vendor/m1",
      api: "openai-completions",
      contextWindow: 64_000,
      maxTokens: 4_096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }],
  });
  const { service, close } = await createService({ customProviders: [declared] });
  try {
    const models = service.getProvider("magpie").models.filter((model) => model.id === "vendor/m1");
    assert.equal(models.length, 1, "declared id must not be duplicated by the catalog row");
    assert.equal(models[0]?.origin, "preset");
    assert.equal(models[0]?.contextWindow, 64_000);
    assert.equal(service.models.getModel("magpie", "vendor/m1")?.contextWindow, 64_000);
  } finally {
    await close();
  }
});
