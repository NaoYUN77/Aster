import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { WebConfig } from "../src/config.js";

import { EventHub } from "../src/http/events.js";
import { createWebServer } from "../src/http/server.js";
import { WebRequestStore } from "../src/http/store.js";
import { RequestWorker } from "../src/http/worker.js";
import { ModelConfigService } from "../src/model-config/index.js";
import type { ModelConfigApi } from "../src/model-config/types.js";
import { fakeAgent, fixtureSelection } from "./http-testkit.js";

/**
 * HTTP contract for the multi-vendor provider configuration feature (WS-2 routes
 * over the WS-1 `ModelConfigApi`). All outbound provider traffic goes through the
 * `fetchFn` injected into `ModelConfigService.create` — nothing here touches the
 * network.
 */

const CLIENT = { "x-aster-client": "test" };

type RecordedRequest = {
  url: string;
  method: string;
  headers: Record<string, string>;
  authorization: string | null;
  apiKey: string | null;
  googApiKey: string | null;
  anthropicVersion: string | null;
  body: string | null;
};

/** A catalog entry shaped like the provider /models listing the service maps. */
const CATALOG_ENTRY = {
  id: "m1",
  object: "model",
  display_name: "Test Model One",
  context_window: 128_000,
  max_output_tokens: 8_192,
  native_endpoints: ["/v1/chat/completions"],
  pricing: { prompt: "1", completion: "2" },
  modalities: ["text"],
};

function fetchReturning(status: number, body: unknown, requests: RecordedRequest[]) {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    requests.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: Object.fromEntries(headers.entries()),
      authorization: headers.get("authorization"),
      apiKey: headers.get("x-api-key"),
      googApiKey: headers.get("x-goog-api-key"),
      anthropicVersion: headers.get("anthropic-version"),
      body: typeof init?.body === "string" ? init.body : null,
    });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
}

async function startServer(options: {
  env?: Record<string, string>;
  fetchImpl?: typeof fetch;
} = {}) {
  const fixture = await fixtureSelection();
  const directory = await mkdtemp(join(tmpdir(), "aster-provider-api-"));
  const dataDir = join(directory, "model-config");
  await mkdir(dataDir, { recursive: true });
  const requests: RecordedRequest[] = [];
  const fetchImpl = options.fetchImpl ?? fetchReturning(200, { data: [CATALOG_ENTRY] }, requests);
  const modelConfig = (await ModelConfigService.create({
    dataDir,
    env: { OPENAI_API_KEY: "test-key-1", ...options.env },
    customProviders: [],
    defaults: { primary: { provider: "openai", modelId: "gpt-4o-mini" }, fallbacks: [] },
    fetchFn: fetchImpl,
  })) as ModelConfigApi;

  const store = new WebRequestStore(join(directory, "web.sqlite"));
  const hub = new EventHub(() => {});
  const config: WebConfig = {
    port: 0,
    host: "127.0.0.1",
    allowedOrigins: ["http://localhost:5173", "https://localhost", "tauri://localhost"],
    staticDir: join(directory, "web-dist"),
    trustProxy: false,
  };
  const agent = fakeAgent({
    service: fixture.service,
    reply: async (request) => `reply:${request.text}`,
  });
  const worker = new RequestWorker({ store, hub, ownerId: "owner", agent });
  const app = await createWebServer({
    config,
    ownerId: "owner",
    version: "test",
    store,
    hub,
    worker,
    agent,
    modelService: fixture.service,
    modelVersion: () => 0,
    modelConfig,
    log: () => {},
  });
  return {
    app,
    modelConfig,
    requests,
    dataDir,
    async close() {
      await app.close();
      await worker.stop();
      hub.close();
      store.close();
      await rm(fixture.directory, { recursive: true, force: true });
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test("GET /provider-presets lists the built-in set with ollama and the two custom gateways", async () => {
  const server = await startServer();
  try {
    const res = await server.app.inject({ method: "GET", url: "/api/v1/provider-presets" });
    assert.equal(res.statusCode, 200);
    const { presets } = res.json<{
      presets: Array<{
        presetId: string;
        category: string;
        defaultApi: string;
        supportedApis: string[];
        defaultBaseUrl: string;
        defaultAuthType: string;
      }>;
    }>();
    assert.ok(presets.length >= 15, `expected >=15 presets, got ${presets.length}`);

    const byId = new Map(presets.map((preset) => [preset.presetId, preset]));
    const ollama = byId.get("ollama");
    assert.ok(ollama, "ollama preset missing");
    assert.equal(ollama.defaultBaseUrl, "http://127.0.0.1:11434/v1");
    assert.equal(ollama.defaultAuthType, "none");
    assert.ok(byId.has("custom-openai"), "custom-openai preset missing");
    assert.ok(byId.has("custom-anthropic"), "custom-anthropic preset missing");
    for (const id of ["openai", "anthropic", "google", "deepseek", "xai", "mistral", "groq", "moonshotai", "moonshotai-cn", "minimax", "zai", "openrouter"]) {
      assert.ok(byId.has(id), `official preset ${id} missing`);
    }

    for (const preset of presets) {
      assert.ok(typeof preset.defaultApi === "string" && preset.defaultApi.length > 0, preset.presetId);
      assert.ok(Array.isArray(preset.supportedApis) && preset.supportedApis.length > 0, preset.presetId);
      assert.ok(typeof preset.defaultBaseUrl === "string", preset.presetId);
      // Gateways ship an empty baseUrl — the editor collects the address before save; official and
      // local presets must carry a usable default.
      if (preset.category !== "gateway") {
        assert.ok(preset.defaultBaseUrl.length > 0, preset.presetId);
      }
    }
  } finally {
    await server.close();
  }
});

test("GET /providers merges env providers in with masked credentials", async () => {
  const server = await startServer();
  try {
    const res = await server.app.inject({ method: "GET", url: "/api/v1/providers" });
    assert.equal(res.statusCode, 200);
    const { items } = res.json<{
      items: Array<{
        id: string;
        source: string;
        auth: { type: string; mode?: string; envVar?: string; hasCredential: boolean };
      }>;
    }>();
    const openai = items.find((item) => item.id === "openai");
    assert.ok(openai, "env provider openai missing");
    assert.equal(openai.source, "env");
    assert.equal(openai.auth.type, "api_key");
    assert.equal(openai.auth.mode, "env");
    assert.equal(openai.auth.envVar, "OPENAI_API_KEY");
    assert.equal(openai.auth.hasCredential, true);
    // The credential itself never crosses the wire.
    assert.equal(res.body.includes("test-key-1"), false);
  } finally {
    await server.close();
  }
});

test("provider CRUD: create/patch/delete, readonly env providers, conflicts and in-use deletes", async () => {
  const server = await startServer();
  try {
    const created = await server.app.inject({
      method: "POST", url: "/api/v1/providers", headers: CLIENT,
      payload: {
        id: "ollama-local",
        presetId: "ollama",
        label: "Local Ollama",
        baseUrl: "http://127.0.0.1:11434/v1",
        defaultApi: "openai-completions",
        auth: { type: "none" },
        models: [{ id: "m1", api: "openai-completions", contextWindow: 128_000, maxTokens: 8_192 }],
      },
    });
    assert.equal(created.statusCode, 201);
    const { provider } = created.json<{ provider: { id: string; label: string; source: string; auth: { type: string } } }>();
    assert.equal(provider.id, "ollama-local");
    assert.equal(provider.source, "dynamic");
    assert.equal(provider.auth.type, "none");

    const patched = await server.app.inject({
      method: "PATCH", url: "/api/v1/providers/ollama-local", headers: CLIENT,
      payload: { label: "Renamed Ollama" },
    });
    assert.equal(patched.statusCode, 200);
    assert.equal(patched.json<{ provider: { label: string } }>().provider.label, "Renamed Ollama");

    // Sibling custom gateways coexist under distinct ids.
    for (const [index, id] of ["my-openai-proxy-1", "my-openai-proxy-2"].entries()) {
      const res = await server.app.inject({
        method: "POST", url: "/api/v1/providers", headers: CLIENT,
        payload: {
          id,
          presetId: "custom-openai",
          baseUrl: `http://127.0.0.1:${9_100 + index}/v1`,
          auth: { type: "api_key", apiKey: `test-key-${index + 2}` },
          models: [{ id: "m1", api: "openai-completions", contextWindow: 200_000, maxTokens: 8_192 }],
        },
      });
      assert.equal(res.statusCode, 201, id);
    }

    const duplicate = await server.app.inject({
      method: "POST", url: "/api/v1/providers", headers: CLIENT,
      payload: { id: "ollama-local", baseUrl: "http://127.0.0.1:11434/v1", auth: { type: "none" } },
    });
    assert.equal(duplicate.statusCode, 409);
    assert.equal(duplicate.json<{ error: { code: string } }>().error.code, "PROVIDER_ID_CONFLICT");

    // Colliding with an env provider id is a conflict too (or a read-only refusal —
    // both 409 codes protect the env entry from being shadowed).
    const envConflict = await server.app.inject({
      method: "POST", url: "/api/v1/providers", headers: CLIENT,
      payload: { id: "openai", baseUrl: "https://api.openai.com/v1", auth: { type: "api_key", apiKey: "test-key-4" } },
    });
    assert.equal(envConflict.statusCode, 409);
    assert.ok(
      ["PROVIDER_ID_CONFLICT", "PROVIDER_READONLY"].includes(
        envConflict.json<{ error: { code: string } }>().error.code,
      ),
    );

    const badId = await server.app.inject({
      method: "POST", url: "/api/v1/providers", headers: CLIENT,
      payload: { id: "Bad_ID", baseUrl: "http://127.0.0.1:11434/v1", auth: { type: "none" } },
    });
    assert.equal(badId.statusCode, 400);
    assert.equal(badId.json<{ error: { code: string } }>().error.code, "INVALID_PROVIDER_CONFIG");

    // env-sourced providers are read-only over the API.
    const patchEnv = await server.app.inject({
      method: "PATCH", url: "/api/v1/providers/openai", headers: CLIENT,
      payload: { label: "Nope" },
    });
    assert.equal(patchEnv.statusCode, 409);
    assert.equal(patchEnv.json<{ error: { code: string } }>().error.code, "PROVIDER_READONLY");
    const deleteEnv = await server.app.inject({
      method: "DELETE", url: "/api/v1/providers/openai", headers: CLIENT,
    });
    assert.equal(deleteEnv.statusCode, 409);
    assert.equal(deleteEnv.json<{ error: { code: string } }>().error.code, "PROVIDER_READONLY");

    // A provider referenced by routing cannot be deleted.
    const routed = await server.app.inject({
      method: "PUT", url: "/api/v1/model-routing", headers: CLIENT,
      payload: {
        chat: {
          primary: { provider: "openai", modelId: "gpt-4o-mini" },
          fallbacks: [{ provider: "my-openai-proxy-1", modelId: "m1" }],
        },
        subagent: null,
        dreaming: null,
        compaction: null,
      },
    });
    assert.equal(routed.statusCode, 200);
    const inUse = await server.app.inject({
      method: "DELETE", url: "/api/v1/providers/my-openai-proxy-1", headers: CLIENT,
    });
    assert.equal(inUse.statusCode, 409);
    assert.equal(inUse.json<{ error: { code: string } }>().error.code, "PROVIDER_IN_USE");

    const deleted = await server.app.inject({
      method: "DELETE", url: "/api/v1/providers/my-openai-proxy-2", headers: CLIENT,
    });
    assert.equal(deleted.statusCode, 204);

    const missing = await server.app.inject({
      method: "DELETE", url: "/api/v1/providers/never-existed", headers: CLIENT,
    });
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.json<{ error: { code: string } }>().error.code, "PROVIDER_NOT_FOUND");
  } finally {
    await server.close();
  }
});

test("stored secrets land in model-secrets.json (0600), never in providers.json or API views", async () => {
  const requests: RecordedRequest[] = [];
  const server = await startServer({ fetchImpl: fetchReturning(200, { data: [CATALOG_ENTRY] }, requests) });
  try {
    const created = await server.app.inject({
      method: "POST", url: "/api/v1/providers", headers: CLIENT,
      payload: {
        id: "secret-proxy",
        presetId: "custom-openai",
        label: "Secret Proxy",
        baseUrl: "http://127.0.0.1:9100/v1",
        auth: { type: "api_key", apiKey: "test-secret-9a2f" },
        catalog: { path: "/models" },
        models: [{ id: "m1", api: "openai-completions", contextWindow: 128_000, maxTokens: 8_192 }],
      },
    });
    assert.equal(created.statusCode, 201);
    assert.equal(created.body.includes("test-secret-9a2f"), false);

    const secretsStat = await stat(join(server.dataDir, "model-secrets.json"));
    assert.ok(secretsStat.isFile());
    if (process.platform === "win32") {
      // Windows ACLs carry the restriction; there are no POSIX mode bits to assert.
    } else {
      assert.equal(secretsStat.mode & 0o777, 0o600);
    }

    const providersFile = await readFile(join(server.dataDir, "model-providers.json"), "utf8");
    assert.equal(providersFile.includes("test-secret-9a2f"), false, "plaintext key in model-providers.json");

    const listed = await server.app.inject({ method: "GET", url: "/api/v1/providers" });
    assert.equal(listed.body.includes("test-secret-9a2f"), false, "plaintext key in GET /providers");
    const { items } = listed.json<{
      items: Array<{ id: string; auth: { mode?: string; hint?: string; hasCredential: boolean } }>;
    }>();
    const view = items.find((item) => item.id === "secret-proxy");
    assert.ok(view);
    assert.equal(view.auth.mode, "stored");
    assert.equal(view.auth.hasCredential, true);
    assert.ok(view.auth.hint?.includes("9a2f"), `mask hint should show the tail: ${view.auth.hint}`);

    // PATCH without `auth` preserves the stored credential: the saved-provider test
    // still authenticates with it on the wire.
    const patched = await server.app.inject({
      method: "PATCH", url: "/api/v1/providers/secret-proxy", headers: CLIENT,
      payload: { label: "Secret Proxy v2" },
    });
    assert.equal(patched.statusCode, 200);
    const after = patched.json<{ provider: { auth: { hasCredential: boolean } } }>();
    assert.equal(after.provider.auth.hasCredential, true);

    requests.length = 0;
    const probe = await server.app.inject({
      method: "POST", url: "/api/v1/providers/secret-proxy/test", headers: CLIENT,
      payload: {},
    });
    assert.equal(probe.statusCode, 200);
    assert.equal(probe.json<{ ok: boolean }>().ok, true);
    assert.equal(requests[0]?.authorization, "Bearer test-secret-9a2f");
  } finally {
    await server.close();
  }
});

test("baseUrl SSRF rules: public http, query and userinfo rejected; loopback http allowed", async () => {
  const server = await startServer();
  try {
    const dryRun = (baseUrl: string) => server.app.inject({
      method: "POST", url: "/api/v1/providers/test", headers: CLIENT,
      payload: { baseUrl, defaultApi: "openai-completions", auth: { type: "none" } },
    });

    for (const baseUrl of [
      "http://169.254.1.1/v1",
      "https://x.com/v1?a=1",
      "https://user:pass@x.com/v1",
      "https://x.com/v1#frag",
    ]) {
      const res = await dryRun(baseUrl);
      assert.equal(res.statusCode, 400, baseUrl);
      assert.equal(res.json<{ error: { code: string } }>().error.code, "INVALID_BASE_URL", baseUrl);
    }

    const ok = await dryRun("http://127.0.0.1:11434/v1");
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.json<{ ok: boolean }>().ok, true);

    // The same rules apply to persisted providers, not just the dry-run probe.
    const created = await server.app.inject({
      method: "POST", url: "/api/v1/providers", headers: CLIENT,
      payload: { id: "bad-url", baseUrl: "http://169.254.1.1/v1", auth: { type: "none" } },
    });
    assert.equal(created.statusCode, 400);
    assert.equal(created.json<{ error: { code: string } }>().error.code, "INVALID_BASE_URL");
  } finally {
    await server.close();
  }
});

test("connectivity probe reports discovered models; a 401 surfaces ok:false", async () => {
  const requests: RecordedRequest[] = [];
  const server = await startServer({ fetchImpl: fetchReturning(200, { data: [CATALOG_ENTRY] }, requests) });
  try {
    const res = await server.app.inject({
      method: "POST", url: "/api/v1/providers/test", headers: CLIENT,
      payload: {
        baseUrl: "https://gateway.example.com/v1",
        defaultApi: "openai-completions",
        auth: { type: "api_key", apiKey: "test-key-7" },
        catalogPath: "/models",
      },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json<{ ok: boolean; latencyMs: number; discoveredModels?: number }>();
    assert.equal(body.ok, true);
    assert.equal(body.discoveredModels, 1);
    assert.ok(typeof body.latencyMs === "number");
    assert.equal(requests[0]?.authorization, "Bearer test-key-7");
  } finally {
    await server.close();
  }

  const denied = await startServer({ fetchImpl: fetchReturning(401, "unauthorized", requests) });
  try {
    const res = await denied.app.inject({
      method: "POST", url: "/api/v1/providers/test", headers: CLIENT,
      payload: {
        baseUrl: "https://gateway.example.com/v1",
        defaultApi: "openai-completions",
        auth: { type: "api_key", apiKey: "test-key-8" },
        catalogPath: "/models",
      },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json<{ ok: boolean; errorCode?: string; message?: string }>();
    assert.equal(body.ok, false);
    assert.ok(body.errorCode !== undefined || body.message !== undefined);
    // The credential never leaks into the error surface.
    assert.equal(res.body.includes("test-key-8"), false);
  } finally {
    await denied.close();
  }
});

test("models/refresh merges the remote catalog into the provider and reports added/skipped", async () => {
  const server = await startServer();
  try {
    const created = await server.app.inject({
      method: "POST", url: "/api/v1/providers", headers: CLIENT,
      payload: {
        id: "refreshable",
        baseUrl: "http://127.0.0.1:9100/v1",
        auth: { type: "none" },
        catalog: { path: "/models" },
        models: [],
      },
    });
    assert.equal(created.statusCode, 201);

    const refreshed = await server.app.inject({
      method: "POST", url: "/api/v1/providers/refreshable/models/refresh", headers: CLIENT,
    });
    assert.equal(refreshed.statusCode, 200);
    const body = refreshed.json<{
      provider: { models: Array<{ id: string; contextWindow: number }> };
      added: number;
      skipped: number;
    }>();
    assert.equal(body.added, 1);
    assert.equal(body.skipped, 0);
    assert.deepEqual(
      body.provider.models.map((model) => model.id),
      ["m1"],
    );
    assert.equal(body.provider.models[0]?.contextWindow, 128_000);

    // A second refresh re-reads the same catalog without duplicating entries.
    const again = await server.app.inject({
      method: "POST", url: "/api/v1/providers/refreshable/models/refresh", headers: CLIENT,
    });
    assert.equal(again.statusCode, 200);
    const second = again.json<{ provider: { models: Array<{ id: string }> } }>();
    assert.deepEqual(
      second.provider.models.filter((model) => model.id === "m1").length,
      1,
      "refresh duplicated the same catalog entry",
    );
  } finally {
    await server.close();
  }
});

test("routing endpoints: GET resolves roles, PUT validates fallback context windows", async () => {
  const server = await startServer();
  try {
    const initial = await server.app.inject({ method: "GET", url: "/api/v1/model-routing" });
    assert.equal(initial.statusCode, 200);
    const first = initial.json<{
      routing: { chat: { primary: { provider: string; modelId: string } } };
      resolved: Record<string, { provider: string; modelId: string }>;
    }>();
    assert.deepEqual(first.routing.chat.primary, { provider: "openai", modelId: "gpt-4o-mini" });
    for (const role of ["chat", "subagent", "dreaming", "compaction"]) {
      assert.deepEqual(first.resolved[role], { provider: "openai", modelId: "gpt-4o-mini" }, role);
    }

    await server.app.inject({
      method: "POST", url: "/api/v1/providers", headers: CLIENT,
      payload: {
        id: "big-ctx",
        baseUrl: "http://127.0.0.1:9100/v1",
        auth: { type: "none" },
        models: [
          { id: "m-big", api: "openai-completions", contextWindow: 200_000, maxTokens: 8_192 },
          { id: "m-small", api: "openai-completions", contextWindow: 64_000, maxTokens: 8_192 },
        ],
      },
    });

    const saved = await server.app.inject({
      method: "PUT", url: "/api/v1/model-routing", headers: CLIENT,
      payload: {
        chat: {
          primary: { provider: "openai", modelId: "gpt-4o-mini" },
          fallbacks: [{ provider: "big-ctx", modelId: "m-big" }],
        },
        subagent: { provider: "big-ctx", modelId: "m-big" },
        dreaming: null,
        compaction: null,
      },
    });
    assert.equal(saved.statusCode, 200);
    const savedBody = saved.json<{
      routing: { subagent: { provider: string; modelId: string } | null };
      resolved: Record<string, { provider: string; modelId: string }>;
    }>();
    assert.deepEqual(savedBody.routing.subagent, { provider: "big-ctx", modelId: "m-big" });
    assert.deepEqual(savedBody.resolved.subagent, { provider: "big-ctx", modelId: "m-big" });
    assert.deepEqual(savedBody.resolved.dreaming, { provider: "openai", modelId: "gpt-4o-mini" });

    // A fallback narrower than the primary is a 422, not a silent write.
    const tooSmall = await server.app.inject({
      method: "PUT", url: "/api/v1/model-routing", headers: CLIENT,
      payload: {
        chat: {
          primary: { provider: "openai", modelId: "gpt-4o-mini" },
          fallbacks: [{ provider: "big-ctx", modelId: "m-small" }],
        },
        subagent: null,
        dreaming: null,
        compaction: null,
      },
    });
    assert.equal(tooSmall.statusCode, 422);
    assert.equal(tooSmall.json<{ error: { code: string } }>().error.code, "FALLBACK_CONTEXT_TOO_SMALL");

    const missing = await server.app.inject({
      method: "PUT", url: "/api/v1/model-routing", headers: CLIENT,
      payload: {
        chat: {
          primary: { provider: "openai", modelId: "gpt-4o-mini" },
          fallbacks: [],
        },
        subagent: { provider: "big-ctx", modelId: "does-not-exist" },
        dreaming: null,
        compaction: null,
      },
    });
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.json<{ error: { code: string } }>().error.code, "MODEL_NOT_FOUND");
  } finally {
    await server.close();
  }
});

test("mutating provider routes without X-Aster-Client are rejected 403", async () => {
  const server = await startServer();
  try {
    const create = await server.app.inject({
      method: "POST", url: "/api/v1/providers",
      payload: { id: "no-marker", baseUrl: "http://127.0.0.1:11434/v1", auth: { type: "none" } },
    });
    assert.equal(create.statusCode, 403);
    assert.equal(create.json<{ error: { code: string } }>().error.code, "FORBIDDEN");

    const put = await server.app.inject({
      method: "PUT", url: "/api/v1/model-routing",
      payload: {
        chat: { primary: { provider: "openai", modelId: "gpt-4o-mini" }, fallbacks: [] },
        subagent: null, dreaming: null, compaction: null,
      },
    });
    assert.equal(put.statusCode, 403);

    // Reads stay open.
    const read = await server.app.inject({ method: "GET", url: "/api/v1/providers" });
    assert.equal(read.statusCode, 200);
  } finally {
    await server.close();
  }
});

test("catalogPath SSRF: crafted paths are rejected 400 before any outbound fetch", async () => {
  const requests: RecordedRequest[] = [];
  const server = await startServer({ fetchImpl: fetchReturning(200, { data: [CATALOG_ENTRY] }, requests) });
  try {
    // The userinfo trick swallows 127.0.0.1 and reaches cloud metadata; `//` rebases the URL
    // onto another host. None of these may produce a single outbound request.
    for (const catalogPath of [
      "@169.254.169.254/latest/meta-data/",
      "//evil.com/v1/models",
      "/models@evil.com",
      "/v1/../models",
      "/models?raw=1",
      "/models#frag",
      "/m odels",
      "/v1/models:full",
      "\\models",
      "models",
    ]) {
      const res = await server.app.inject({
        method: "POST", url: "/api/v1/providers/test", headers: CLIENT,
        payload: {
          baseUrl: "http://127.0.0.1",
          defaultApi: "openai-completions",
          auth: { type: "none" },
          catalogPath,
        },
      });
      assert.equal(res.statusCode, 400, catalogPath);
      assert.equal(
        res.json<{ error: { code: string } }>().error.code,
        "INVALID_PROVIDER_CONFIG",
        catalogPath,
      );
    }
    assert.equal(requests.length, 0, "a rejected catalogPath must not produce any outbound request");
  } finally {
    await server.close();
  }
});

test("connectivity probe sends the credential header each wire protocol reads", async () => {
  const requests: RecordedRequest[] = [];
  // One body serving all protocols: {data:[...]} for the OpenAI/Anthropic listings,
  // {models:[...]} for the Gemini one.
  const server = await startServer({
    fetchImpl: fetchReturning(200, { data: [CATALOG_ENTRY], models: [{ name: "models/m1" }] }, requests),
  });
  try {
    const probe = (payload: Record<string, unknown>) => server.app.inject({
      method: "POST", url: "/api/v1/providers/test", headers: CLIENT, payload,
    });

    for (const defaultApi of ["openai-completions", "openai-responses"]) {
      requests.length = 0;
      const res = await probe({
        baseUrl: "https://gw.example.com/v1",
        defaultApi,
        auth: { type: "api_key", apiKey: "test-key-oai" },
      });
      assert.equal(res.statusCode, 200, defaultApi);
      assert.equal(res.json<{ ok: boolean }>().ok, true, defaultApi);
      assert.equal(requests[0]?.authorization, "Bearer test-key-oai", defaultApi);
      assert.equal(requests[0]?.apiKey, null, defaultApi);
      assert.equal(requests[0]?.googApiKey, null, defaultApi);
    }

    requests.length = 0;
    const anthropic = await probe({
      baseUrl: "https://gw.example.com",
      defaultApi: "anthropic-messages",
      auth: { type: "api_key", apiKey: "test-key-ant" },
    });
    assert.equal(anthropic.statusCode, 200);
    assert.equal(anthropic.json<{ ok: boolean }>().ok, true);
    assert.equal(requests[0]?.apiKey, "test-key-ant");
    assert.equal(requests[0]?.anthropicVersion, "2023-06-01");
    assert.equal(requests[0]?.authorization, null);
    assert.equal(requests[0]?.googApiKey, null);

    requests.length = 0;
    const google = await probe({
      baseUrl: "https://gw.example.com/v1beta",
      defaultApi: "google-generative-ai",
      auth: { type: "api_key", apiKey: "test-key-ggl" },
      testModelId: "m1",
    });
    assert.equal(google.statusCode, 200);
    const googleBody = google.json<{ ok: boolean; discoveredModels?: number }>();
    assert.equal(googleBody.ok, true);
    assert.equal(googleBody.discoveredModels, 1);
    assert.equal(requests[0]?.googApiKey, "test-key-ggl");
    assert.equal(requests[0]?.authorization, null);
    assert.equal(requests[0]?.apiKey, null);

    // The full "models/<id>" spelling matches the same listing entry.
    const fullName = await probe({
      baseUrl: "https://gw.example.com/v1beta",
      defaultApi: "google-generative-ai",
      auth: { type: "none" },
      testModelId: "models/m1",
    });
    assert.equal(fullName.json<{ ok: boolean }>().ok, true);
    const missing = await probe({
      baseUrl: "https://gw.example.com/v1beta",
      defaultApi: "google-generative-ai",
      auth: { type: "none" },
      testModelId: "not-listed",
    });
    assert.equal(missing.json<{ ok: boolean; errorCode?: string }>().errorCode, "MODEL_NOT_FOUND");

    // Without a key no credential header goes out — anthropic-version is protocol metadata,
    // not a credential, so it is still sent.
    for (const [defaultApi, header] of [
      ["openai-completions", "authorization"],
      ["anthropic-messages", "x-api-key"],
      ["google-generative-ai", "x-goog-api-key"],
    ] as const) {
      requests.length = 0;
      const res = await probe({
        baseUrl: "https://gw.example.com/v1",
        defaultApi,
        auth: { type: "none" },
      });
      assert.equal(res.statusCode, 200, defaultApi);
      assert.equal(requests[0]?.headers[header] ?? null, null, `${defaultApi} sent ${header}`);
    }
    assert.equal(requests.at(-1)?.googApiKey, null);
    requests.length = 0;
    await probe({ baseUrl: "https://gw.example.com", defaultApi: "anthropic-messages", auth: { type: "none" } });
    assert.equal(requests[0]?.anthropicVersion, "2023-06-01");

    requests.length = 0;
    const badApi = await probe({
      baseUrl: "http://127.0.0.1",
      defaultApi: "bogus-api",
      auth: { type: "none" },
    });
    assert.equal(badApi.statusCode, 400);
    assert.equal(badApi.json<{ error: { code: string } }>().error.code, "INVALID_PROVIDER_CONFIG");
    assert.equal(requests.length, 0);
  } finally {
    await server.close();
  }
});

test("malformed auth blocks fail 400 on create, patch and the dry-run probe", async () => {
  const requests: RecordedRequest[] = [];
  const server = await startServer({ fetchImpl: fetchReturning(200, { data: [CATALOG_ENTRY] }, requests) });
  try {
    const malformed = [
      undefined,
      null,
      "api-key",
      { type: "api_key" },
      { type: "api_key", apiKey: "" },
      { type: "api_key", apiKey: "   " },
      { type: "api_key", apiKey: 42 },
      { type: "api_key", apiKey: "k", envVar: "GW_KEY" },
      { type: "api_key", envVar: "lower case" },
      { type: "oauth", apiKey: "k" },
      {},
    ];
    let index = 0;
    for (const auth of malformed) {
      index += 1;
      const res = await server.app.inject({
        method: "POST", url: "/api/v1/providers", headers: CLIENT,
        payload: {
          id: `bad-auth-${index}`,
          baseUrl: "http://127.0.0.1:11434/v1",
          ...(auth === undefined ? {} : { auth }),
        },
      });
      assert.equal(res.statusCode, 400, JSON.stringify(auth));
      assert.equal(res.json<{ error: { code: string } }>().error.code, "INVALID_PROVIDER_CONFIG", JSON.stringify(auth));

      const probe = await server.app.inject({
        method: "POST", url: "/api/v1/providers/test", headers: CLIENT,
        payload: {
          baseUrl: "http://127.0.0.1:11434/v1",
          defaultApi: "openai-completions",
          ...(auth === undefined ? {} : { auth }),
        },
      });
      assert.equal(probe.statusCode, 400, `probe ${JSON.stringify(auth)}`);
      assert.equal(probe.json<{ error: { code: string } }>().error.code, "INVALID_PROVIDER_CONFIG", `probe ${JSON.stringify(auth)}`);
    }
    assert.equal(requests.length, 0, "a rejected auth block must not reach the probe");

    const created = await server.app.inject({
      method: "POST", url: "/api/v1/providers", headers: CLIENT,
      payload: { id: "patch-auth", baseUrl: "http://127.0.0.1:11434/v1", auth: { type: "none" } },
    });
    assert.equal(created.statusCode, 201);
    const patched = await server.app.inject({
      method: "PATCH", url: "/api/v1/providers/patch-auth", headers: CLIENT,
      payload: { auth: { type: "api_key", apiKey: "" } },
    });
    assert.equal(patched.statusCode, 400);
    assert.equal(patched.json<{ error: { code: string } }>().error.code, "INVALID_PROVIDER_CONFIG");
  } finally {
    await server.close();
  }
});

test("PATCH cannot disable a routing-referenced provider nor drop its referenced models", async () => {
  const server = await startServer();
  try {
    const created = await server.app.inject({
      method: "POST", url: "/api/v1/providers", headers: CLIENT,
      payload: {
        id: "routed-gw",
        baseUrl: "http://127.0.0.1:9100/v1",
        auth: { type: "none" },
        models: [
          { id: "m1", api: "openai-completions", contextWindow: 200_000, maxTokens: 8_192 },
          { id: "m2", api: "openai-completions", contextWindow: 200_000, maxTokens: 8_192 },
        ],
      },
    });
    assert.equal(created.statusCode, 201);
    const routed = await server.app.inject({
      method: "PUT", url: "/api/v1/model-routing", headers: CLIENT,
      payload: {
        chat: {
          primary: { provider: "openai", modelId: "gpt-4o-mini" },
          fallbacks: [{ provider: "routed-gw", modelId: "m1" }],
        },
        subagent: null,
        dreaming: null,
        compaction: null,
      },
    });
    assert.equal(routed.statusCode, 200);

    const disable = await server.app.inject({
      method: "PATCH", url: "/api/v1/providers/routed-gw", headers: CLIENT,
      payload: { enabled: false },
    });
    assert.equal(disable.statusCode, 409);
    assert.equal(disable.json<{ error: { code: string } }>().error.code, "PROVIDER_IN_USE");

    const drop = await server.app.inject({
      method: "PATCH", url: "/api/v1/providers/routed-gw", headers: CLIENT,
      payload: { models: [{ id: "m2", api: "openai-completions", contextWindow: 200_000, maxTokens: 8_192 }] },
    });
    assert.equal(drop.statusCode, 409);
    assert.equal(drop.json<{ error: { code: string } }>().error.code, "PROVIDER_IN_USE");

    // The rejected patches did not land: the provider is still enabled and still lists m1.
    const listed = await server.app.inject({ method: "GET", url: "/api/v1/providers" });
    const gw = listed.json<{
      items: Array<{ id: string; enabled: boolean; models: Array<{ id: string }> }>;
    }>().items.find((item) => item.id === "routed-gw");
    assert.equal(gw?.enabled, true);
    assert.deepEqual(gw?.models.map((model) => model.id), ["m1", "m2"]);

    // Unrelated fields still patch, and an unreferenced provider disables fine.
    const relabel = await server.app.inject({
      method: "PATCH", url: "/api/v1/providers/routed-gw", headers: CLIENT,
      payload: { label: "Still Routed" },
    });
    assert.equal(relabel.statusCode, 200);

    const free = await server.app.inject({
      method: "POST", url: "/api/v1/providers", headers: CLIENT,
      payload: {
        id: "free-gw",
        baseUrl: "http://127.0.0.1:9200/v1",
        auth: { type: "none" },
        models: [{ id: "m1", api: "openai-completions", contextWindow: 200_000, maxTokens: 8_192 }],
      },
    });
    assert.equal(free.statusCode, 201);
    const disableFree = await server.app.inject({
      method: "PATCH", url: "/api/v1/providers/free-gw", headers: CLIENT,
      payload: { enabled: false },
    });
    assert.equal(disableFree.statusCode, 200);
    assert.equal(disableFree.json<{ provider: { enabled: boolean } }>().provider.enabled, false);
  } finally {
    await server.close();
  }
});

test("PATCH models preserves an entry's explicit origin instead of stamping manual", async () => {
  const server = await startServer();
  try {
    const created = await server.app.inject({
      method: "POST", url: "/api/v1/providers", headers: CLIENT,
      payload: {
        id: "origin-keep",
        baseUrl: "http://127.0.0.1:9100/v1",
        auth: { type: "none" },
        models: [{ id: "m1", api: "openai-completions", contextWindow: 128_000, maxTokens: 8_192 }],
      },
    });
    assert.equal(created.statusCode, 201);

    const patched = await server.app.inject({
      method: "PATCH", url: "/api/v1/providers/origin-keep", headers: CLIENT,
      payload: {
        models: [
          { id: "m1", api: "openai-completions", contextWindow: 128_000, maxTokens: 8_192, origin: "catalog" },
          { id: "m2", api: "openai-completions", contextWindow: 128_000, maxTokens: 8_192, origin: "preset" },
          { id: "m3", api: "openai-completions", contextWindow: 128_000, maxTokens: 8_192 },
        ],
      },
    });
    assert.equal(patched.statusCode, 200);
    const models = patched.json<{
      provider: { models: Array<{ id: string; origin?: string }> };
    }>().provider.models;
    assert.equal(models.find((model) => model.id === "m1")?.origin, "catalog");
    assert.equal(models.find((model) => model.id === "m2")?.origin, "preset");
    assert.equal(models.find((model) => model.id === "m3")?.origin, "manual");
  } finally {
    await server.close();
  }
});

test("POST /providers/test returns full discovered models (capped at 200) and sampleModels across protocols", async () => {
  const requests: RecordedRequest[] = [];
  const hugeOpenAI = Array.from({ length: 240 }, (_, index) => ({
    id: `model-${index + 1}`,
    display_name: `Model ${index + 1}`,
    context_window: 200_000,
    max_output_tokens: 16_384,
    reasoning: index === 0,
    modalities: ["text", "image"],
  }));
  // Include a duplicate and an invalid whitespace id to ensure deduplication and validation.
  hugeOpenAI.unshift({ ...hugeOpenAI[0]! });
  hugeOpenAI.unshift({
    id: "bad model id",
    display_name: "Invalid",
    context_window: 128_000,
    max_output_tokens: 4_096,
    reasoning: false,
    modalities: ["text"],
  });

  const server = await startServer({
    fetchImpl: fetchReturning(200, {
      data: hugeOpenAI,
      models: [
        {
          name: "models/gemini-2.5-pro",
          displayName: "Gemini 2.5 Pro",
          inputTokenLimit: 1_048_576,
          outputTokenLimit: 65_536,
          supportedGenerationMethods: ["generateContent", "countTokens"],
        },
        {
          name: "models/text-embedding-004",
          displayName: "Text Embedding",
          inputTokenLimit: 2_048,
          outputTokenLimit: 1,
          supportedGenerationMethods: ["embedContent"],
        },
        {
          name: "models/gemini-2.5-flash",
          displayName: "Gemini 2.5 Flash",
          inputTokenLimit: 1_048_576,
          outputTokenLimit: 65_536,
          supportedGenerationMethods: ["generateContent"],
        },
      ],
    }, requests),
  });
  try {
    const oai = await server.app.inject({
      method: "POST", url: "/api/v1/providers/test", headers: CLIENT,
      payload: {
        baseUrl: "https://gw.example.com/v1",
        defaultApi: "openai-responses",
        auth: { type: "api_key", apiKey: "test-key-disc-1" },
      },
    });
    assert.equal(oai.statusCode, 200);
    const oaiBody = oai.json<{
      ok: boolean;
      discoveredModels?: number;
      sampleModels?: string[];
      models?: Array<{
        id: string;
        name?: string;
        api: string;
        contextWindow: number;
        maxTokens: number;
        reasoning?: boolean;
        input?: string[];
      }>;
    }>();
    assert.equal(oaiBody.ok, true);
    assert.equal(oaiBody.discoveredModels, 242);
    assert.equal(oaiBody.models?.length, 200);
    assert.deepEqual(oaiBody.sampleModels, ["model-1", "model-2", "model-3", "model-4", "model-5"]);
    assert.deepEqual(oaiBody.models?.[0], {
      id: "model-1",
      name: "Model 1",
      api: "openai-responses",
      contextWindow: 200_000,
      maxTokens: 16_384,
      reasoning: true,
      input: ["text", "image"],
    });

    const gemini = await server.app.inject({
      method: "POST", url: "/api/v1/providers/test", headers: CLIENT,
      payload: {
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        defaultApi: "google-generative-ai",
        auth: { type: "api_key", apiKey: "test-key-disc-2" },
      },
    });
    assert.equal(gemini.statusCode, 200);
    const geminiBody = gemini.json<{
      ok: boolean;
      sampleModels?: string[];
      models?: Array<{ id: string; name?: string; api: string; contextWindow: number; maxTokens: number }>;
    }>();
    assert.equal(geminiBody.ok, true);
    assert.deepEqual(geminiBody.sampleModels, ["gemini-2.5-pro", "gemini-2.5-flash"]);
    assert.deepEqual(geminiBody.models, [
      {
        id: "gemini-2.5-pro",
        name: "Gemini 2.5 Pro",
        api: "google-generative-ai",
        contextWindow: 1_048_576,
        maxTokens: 65_536,
      },
      {
        id: "gemini-2.5-flash",
        name: "Gemini 2.5 Flash",
        api: "google-generative-ai",
        contextWindow: 1_048_576,
        maxTokens: 65_536,
      },
    ]);
  } finally {
    await server.close();
  }
});

test("protocol-first endpoint slots support hot switching across all four protocols without restart", async () => {
  const server = await startServer();
  try {
    const slots = [
      { id: "endpoint-completions", api: "openai-completions", modelId: "deepseek-chat", url: "https://api.deepseek.com/v1" },
      { id: "endpoint-responses", api: "openai-responses", modelId: "gpt-5.4-mini", url: "https://api.openai.com/v1" },
      { id: "endpoint-anthropic", api: "anthropic-messages", modelId: "claude-sonnet-4-6", url: "https://api.anthropic.com/v1" },
      { id: "endpoint-gemini", api: "google-generative-ai", modelId: "gemini-2.5-pro", url: "https://generativelanguage.googleapis.com/v1beta" },
    ] as const;

    for (const slot of slots) {
      const created = await server.app.inject({
        method: "POST", url: "/api/v1/providers", headers: CLIENT,
        payload: {
          id: slot.id,
          label: slot.id,
          baseUrl: slot.url,
          defaultApi: slot.api,
          auth: { type: "none" },
          models: [
            { id: slot.modelId, api: slot.api, contextWindow: 200_000, maxTokens: 16_384, origin: "catalog" },
          ],
        },
      });
      assert.equal(created.statusCode, 201, slot.id);
      assert.equal(
        created.json<{ provider: { models: Array<{ origin?: string }> } }>().provider.models[0]?.origin,
        "catalog",
      );
    }

    const routed = await server.app.inject({
      method: "PUT", url: "/api/v1/model-routing", headers: CLIENT,
      payload: {
        chat: {
          primary: { provider: "endpoint-anthropic", modelId: "claude-sonnet-4-6" },
          fallbacks: [{ provider: "endpoint-responses", modelId: "gpt-5.4-mini" }],
        },
        subagent: { provider: "endpoint-completions", modelId: "deepseek-chat" },
        dreaming: { provider: "endpoint-gemini", modelId: "gemini-2.5-pro" },
        compaction: null,
      },
    });
    assert.equal(routed.statusCode, 200);
    const body = routed.json<{
      effective: string;
      resolved: Record<string, { provider: string; modelId: string }>;
    }>();
    assert.equal(body.effective, "immediate");
    assert.deepEqual(body.resolved.chat, { provider: "endpoint-anthropic", modelId: "claude-sonnet-4-6" });
    assert.deepEqual(body.resolved.subagent, { provider: "endpoint-completions", modelId: "deepseek-chat" });
    assert.deepEqual(body.resolved.dreaming, { provider: "endpoint-gemini", modelId: "gemini-2.5-pro" });
    assert.deepEqual(body.resolved.compaction, { provider: "endpoint-anthropic", modelId: "claude-sonnet-4-6" });
  } finally {
    await server.close();
  }
});
