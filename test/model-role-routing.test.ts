import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openAgent } from "../src/agent.js";
import { readConfig } from "../src/config.js";
import { ModelConfigError, ModelConfigService } from "../src/model-config/index.js";
import { validateProviderConfig, type CustomProviderDeclaration } from "../src/provider-config.js";
import { PROVIDER_IDS } from "../src/providers.js";
import { withMemoryOff } from "./support/memory-off.js";
import type {
  ModelConfigApi,
  ModelConfigSnapshot,
  ModelRef,
  ModelRoutingConfig,
  ProviderCreateInput,
} from "../src/model-config/types.js";

/**
 * Service-level contract for role routing and hot reload (WS-1 `ModelConfigApi`).
 * No HTTP and no network: the service owns the dataDir files and the live model
 * pool; `fetchFn` is stubbed for catalog calls.
 */

const PRIMARY: ModelRef = { provider: "openai", modelId: "gpt-4o-mini" }; // contextWindow 128_000

const BIG_MODEL = { id: "m-big", api: "openai-completions" as const, contextWindow: 200_000, maxTokens: 8_192 };
const SMALL_MODEL = { id: "m-small", api: "openai-completions" as const, contextWindow: 64_000, maxTokens: 8_192 };

function providerInput(overrides: Partial<ProviderCreateInput> = {}): ProviderCreateInput {
  return {
    id: "gw",
    baseUrl: "http://127.0.0.1:9100/v1",
    auth: { type: "none" },
    models: [BIG_MODEL, SMALL_MODEL],
    ...overrides,
  };
}

function routing(overrides: Partial<ModelRoutingConfig> = {}): ModelRoutingConfig {
  return {
    chat: { primary: PRIMARY, fallbacks: [] },
    subagent: null,
    dreaming: null,
    compaction: null,
    ...overrides,
  };
}

async function createService(existingDir?: string) {
  const dataDir = existingDir ?? (await mkdtemp(join(tmpdir(), "aster-role-routing-")));
  const fetchFn = (async () =>
    new Response(JSON.stringify({ data: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;
  const service = (await ModelConfigService.create({
    dataDir,
    env: { OPENAI_API_KEY: "test-key-1" },
    customProviders: [],
    defaults: { primary: PRIMARY, fallbacks: [] },
    fetchFn,
  })) as ModelConfigApi;
  return {
    service,
    dataDir,
    async close(options: { keepDir?: boolean } = {}) {
      if (!options.keepDir) await rm(dataDir, { recursive: true, force: true });
    },
  };
}

test("resolveRole: unset roles inherit chat.primary; set roles return their own ref", async () => {
  const { service, close } = await createService();
  try {
    // model-routing.json absent: defaults drive the routing.
    const initial = service.routing();
    assert.deepEqual(initial.routing.chat.primary, PRIMARY);
    for (const role of ["chat", "subagent", "dreaming", "compaction"] as const) {
      assert.deepEqual(service.resolveRole(role), PRIMARY, role);
      assert.deepEqual(initial.resolved[role], PRIMARY, role);
    }

    await service.createProvider(providerInput());
    const own: ModelRef = { provider: "gw", modelId: "m-big" };
    await service.setRouting(routing({ subagent: own, compaction: own }));

    assert.deepEqual(service.resolveRole("subagent"), own);
    assert.deepEqual(service.resolveRole("compaction"), own);
    assert.deepEqual(service.resolveRole("dreaming"), PRIMARY);
    assert.deepEqual(service.resolveRole("chat"), PRIMARY);

    // Resetting a role to null restores inheritance.
    const reset = await service.setRouting(routing({ subagent: null, compaction: null }));
    assert.equal(reset.routing.subagent, null);
    assert.deepEqual(reset.resolved.subagent, PRIMARY);
    assert.deepEqual(service.resolveRole("subagent"), PRIMARY);
  } finally {
    await close();
  }
});

test("the models facade is stable: providers created later are visible without recreating the service", async () => {
  const { service, close } = await createService();
  try {
    const facade = service.models;
    assert.equal(facade.getProvider("gw"), undefined);

    await service.createProvider(providerInput());

    // Same facade object, freshly resolved pool underneath.
    assert.equal(service.models, facade);
    assert.ok(facade.getProvider("gw"), "facade does not see the new provider");
    assert.ok(facade.getModel("gw", "m-big"), "facade does not see the new model");
    assert.equal(facade.getModel("gw", "m-big")?.contextWindow, 200_000);

    // env provider remains reachable through the same facade.
    assert.ok(facade.getModel("openai", "gpt-4o-mini"));

    const snapshot = service.snapshot();
    // snapshot.models is the raw live pool the facade delegates to: same models, own object.
    assert.ok(snapshot.models.getModel("gw", "m-big"), "snapshot pool misses the new model");
    assert.ok(snapshot.chatChain.length >= 1);
    assert.equal(snapshot.chatChain[0]?.id, "gpt-4o-mini");
  } finally {
    await close();
  }
});

test("setRouting accepts cross-vendor fallbacks with sufficient context, rejects smaller ones", async () => {
  const { service, close } = await createService();
  try {
    await service.createProvider(providerInput());

    const update = await service.setRouting(
      routing({
        chat: { primary: PRIMARY, fallbacks: [{ provider: "gw", modelId: "m-big" }] },
      }),
    );
    assert.deepEqual(update.routing.chat.fallbacks, [{ provider: "gw", modelId: "m-big" }]);
    assert.deepEqual(update.resolved.chat, PRIMARY);
    assert.equal(service.snapshot().chatChain.length, 2);
    assert.equal(service.snapshot().chatChain[1]?.id, "m-big");

    await assert.rejects(
      service.setRouting(
        routing({
          chat: { primary: PRIMARY, fallbacks: [{ provider: "gw", modelId: "m-small" }] },
        }),
      ),
      (error: unknown) => {
        assert.ok(error instanceof ModelConfigError);
        assert.equal(error.code, "FALLBACK_CONTEXT_TOO_SMALL");
        assert.equal(error.statusCode, 422);
        return true;
      },
    );

    // The rejected write did not clobber the previous routing.
    assert.deepEqual(service.routing().routing.chat.fallbacks, [{ provider: "gw", modelId: "m-big" }]);
  } finally {
    await close();
  }
});

test("setRouting to an unknown or disabled model fails with MODEL_NOT_FOUND", async () => {
  const { service, close } = await createService();
  try {
    await service.createProvider(providerInput({ id: "off", enabled: false }));
    await service.createProvider(providerInput({ id: "gw" }));

    assert.equal(service.models.getModel("off", "m-big"), undefined);
    assert.equal(service.resolveModel({ provider: "off", modelId: "m-big" }), undefined);
    assert.equal(service.dynamicProviderIds().has("off"), false);

    // A disabled provider's models leave the pool, and an absent model id is a miss:
    // both reject with MODEL_NOT_FOUND.
    for (const ref of [
      { provider: "off", modelId: "m-big" },
      { provider: "gw", modelId: "ghost" },
    ]) {
      await assert.rejects(
        service.setRouting(routing({ subagent: ref })),
        (error: unknown) => {
          assert.ok(error instanceof ModelConfigError);
          assert.equal(error.code, "MODEL_NOT_FOUND");
          assert.equal(error.statusCode, 404);
          return true;
        },
        JSON.stringify(ref),
      );
    }
  } finally {
    await close();
  }
});

test("subscribeReload fires on provider CRUD and setRouting", async () => {
  const { service, close } = await createService();
  try {
    const snapshots: ModelConfigSnapshot[] = [];
    const unsubscribe = service.subscribeReload((snapshot) => snapshots.push(snapshot));

    await service.createProvider(providerInput({ id: "gw-a" }));
    await service.updateProvider("gw-a", { label: "Renamed" });
    await service.setRouting(routing({ dreaming: { provider: "gw-a", modelId: "m-big" } }));
    // A provider referenced by routing cannot be deleted: detach the role first.
    await service.setRouting(routing({ dreaming: null }));
    await service.deleteProvider("gw-a");

    assert.ok(snapshots.length >= 5, `expected >=5 reloads, saw ${snapshots.length}`);
    const last = snapshots.at(-1)!;
    assert.equal(last.models.getProvider("gw-a"), undefined, "stale provider in last snapshot");
    assert.deepEqual(last.routing.chat.primary, PRIMARY);

    unsubscribe();
    await service.createProvider(providerInput({ id: "gw-b" }));
    const after = snapshots.length;
    await service.deleteProvider("gw-b");
    assert.equal(snapshots.length, after, "unsubscribed listener kept firing");
  } finally {
    await close();
  }
});

test("routing persists across service recreations on the same dataDir", async () => {
  const first = await createService();
  try {
    await first.service.createProvider(providerInput());
    await first.service.setRouting(routing({ subagent: { provider: "gw", modelId: "m-big" } }));
  } finally {
    await first.close({ keepDir: true });
  }

  const second = await createService(first.dataDir);
  try {
    // model-routing.json survived: the role override is restored, not the defaults.
    assert.deepEqual(second.service.routing().routing.subagent, { provider: "gw", modelId: "m-big" });
    assert.deepEqual(second.service.resolveRole("subagent"), { provider: "gw", modelId: "m-big" });
  } finally {
    await second.close();
  }
});

test("dynamicProviderIds tracks only enabled dynamic providers", async () => {
  const { service, close } = await createService();
  try {
    assert.deepEqual([...service.dynamicProviderIds()], []);

    await service.createProvider(providerInput({ id: "gw-a" }));
    await service.createProvider(providerInput({ id: "gw-b", enabled: false }));

    assert.ok(service.dynamicProviderIds().has("gw-a"));
    assert.equal(service.dynamicProviderIds().has("gw-b"), false);
    assert.equal(service.dynamicProviderIds().has("openai"), false, "env provider is not dynamic");
  } finally {
    await close();
  }
});

// ---------------------------------------------------------------------------
// Agent-level regression (P0-2): the root conversation must follow a chat
// routing change instead of keeping the model it was configured with at
// startup. Real `openAgent`, real local stub gateways.
// ---------------------------------------------------------------------------

type SeenRequest = {
  readonly method: string;
  readonly url: string;
  readonly authorization?: string;
  readonly body: string;
};

type Route = (response: ServerResponse, body: string) => void;

/** A stand-in provider gateway: it records what it is asked and answers in kind. */
async function startGateway(routes: Record<string, Route>) {
  const seen: SeenRequest[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const header = request.headers["authorization"];
      const authorization = Array.isArray(header) ? header[0] : header;
      seen.push({
        method: request.method ?? "",
        url: request.url ?? "",
        ...(authorization === undefined ? {} : { authorization }),
        body,
      });
      const route = routes[(request.url ?? "").split("?")[0]!];
      if (route === undefined) {
        response.writeHead(404, { "content-type": "application/json" });
        response.end("{}");
        return;
      }
      route(response, body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    seen,
    completions: () => seen.filter((request) => request.url === "/v1/chat/completions"),
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}

/** The `/v1/models` JSON catalog the OpenAI-compatible gateway shape answers with. */
function modelsCatalog(response: ServerResponse): void {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({
    data: [{
      id: "m1",
      display_name: "Stub Model One",
      context_window: 128_000,
      max_output_tokens: 8_192,
      native_endpoints: ["/v1/chat/completions"],
      modalities: ["text"],
    }],
  }));
}

/** SSE, as an OpenAI-compatible endpoint streams a one-word answer. */
function streamChat(response: ServerResponse): void {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const chunk = (delta: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "m1", choices: [{ index: 0, delta, finish_reason: null }], ...extra })}\n\n`;
  response.write(chunk({ role: "assistant", content: "" }));
  response.write(chunk({ content: "pong" }));
  response.write(`data: ${JSON.stringify({
    id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "m1",
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
  })}\n\n`);
  response.write("data: [DONE]\n\n");
  response.end();
}

function declarationOf(provider: Record<string, unknown>): CustomProviderDeclaration {
  const result = validateProviderConfig({ providers: [provider] }, PROVIDER_IDS);
  assert.equal(result.error, undefined);
  return result.providers[0]!;
}

test("openAgent reply follows a chat.primary routing change on the next request", async () => {
  const gatewayA = await startGateway({
    "/v1/models": (response) => modelsCatalog(response),
    "/v1/chat/completions": (response) => streamChat(response),
  });
  const gatewayB = await startGateway({
    "/v1/models": (response) => modelsCatalog(response),
    "/v1/chat/completions": (response) => streamChat(response),
  });
  const dataDir = await mkdtemp(join(tmpdir(), "aster-role-routing-agent-"));
  let app: Awaited<ReturnType<typeof openAgent>> | undefined;
  try {
    // Two declared providers with equally sized models: a primary swap is always legal.
    const stubModel = {
      id: "m1",
      api: "openai-completions",
      contextWindow: 128_000,
      maxTokens: 8_192,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    const declarations = [
      declarationOf({ id: "gw-a", baseUrl: gatewayA.baseUrl, apiKeyEnv: "MAGPIE_A_KEY", models: [stubModel] }),
      declarationOf({ id: "gw-b", baseUrl: gatewayB.baseUrl, apiKeyEnv: "MAGPIE_B_KEY", models: [stubModel] }),
    ];
    const env = {
      WEB_OWNER_ID: "1",
      MODEL_PROVIDER: "gw-a",
      MODEL_ID: "m1",
      MAGPIE_A_KEY: "gateway-a-key",
      MAGPIE_B_KEY: "gateway-b-key",
      DATA_DIR: dataDir,
    };
    const config = withMemoryOff(readConfig(env, declarations));
    const service = await ModelConfigService.create({
      dataDir,
      env,
      customProviders: declarations,
      defaults: { primary: { provider: "gw-a", modelId: "m1" }, fallbacks: [] },
    });
    // The service owns the pool; the `models` argument is unused in this wiring.
    app = await openAgent(config, undefined, undefined, { modelConfig: service });
    const ask = (id: string) => app!.reply({
      requestId: `web:test:${id}`,
      conversationId: "owner",
      senderId: "1",
      text: "ping",
    }, new AbortController().signal);

    assert.equal(await ask("1"), "pong");
    assert.equal(gatewayA.completions().length, 1, "the first reply did not reach gw-a");
    assert.equal(gatewayB.completions().length, 0, "gw-b was called before the routing change");

    await service.setRouting(routing({
      chat: { primary: { provider: "gw-b", modelId: "m1" }, fallbacks: [] },
    }));

    assert.equal(await ask("2"), "pong");
    assert.equal(gatewayB.completions().length, 1, "the second reply did not reach the new primary");
    assert.equal(gatewayA.completions().length, 1, "the retired primary was called again");
  } finally {
    await app?.close();
    await gatewayA.close();
    await gatewayB.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
