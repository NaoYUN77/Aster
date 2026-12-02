import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ModelConfigError, ModelConfigService } from "../src/model-config/index.js";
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
