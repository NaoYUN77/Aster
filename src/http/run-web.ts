import { existsSync } from "node:fs";
import { join } from "node:path";
import { defineExtension } from "@earendil-works/pi-durable";
import { openAgent } from "../agent.js";
import { buildAgentOptions } from "../agent-options.js";
import { ApprovalService } from "../approvals/index.js";
import { CdpBrowserClient } from "../browser/cdp-client.js";
import { BrowserHandoffService } from "../browser/handoff-service.js";
import { BrowserSessionManager } from "../browser/session-manager.js";
import { BROWSER_TOOL_NAMES, createBrowserTools, type BrowserRuntime } from "../browser/index.js";
import { createSecretsExtension } from "../secrets/tools.js";
import { SecretInjectionVault } from "../secrets/injection-vault.js";
import type { SubagentRunProvider } from "../subagents/manager.js";
import { UsageLedger } from "../usage/index.js";
import { openConnectors, type OpenConnectorsResult } from "../connectors/index.js";
import { createConnectorExtension } from "../connectors/tools.js";
import { ConfigurationError, resolveProviderConfigPath, type readConfig, type WebConfig } from "../config.js";
import { readProviderConfig } from "../provider-config.js";
import { PROVIDER_IDS } from "../providers.js";
import { ModelConfigService } from "../model-config/index.js";
import { ReminderScheduler, ReminderStore } from "../reminders.js";
import { ensureMemoryFs } from "../memory-fs.js";
import { createRoutines, type RoutinesRuntime } from "../routines/runtime.js";
import { SqliteRoutineStore } from "../routines/store.js";
import { createRoutinesExtension } from "../routines/tools.js";
import { SkillIndex } from "../skills.js";
import { createSubagentWatchTriageRunner, createWatchers, type WatchersRuntime } from "../watchers/index.js";
import { SqliteWatchStore } from "../watchers/store.js";
import { AgentGate } from "./agent-gate.js";
import { WebHostDelivery } from "./host-delivery.js";
import { SseEventStore } from "./event-store.js";
import { EventHub } from "./events.js";
import { loadOrCreatePairing, printPairingBanner, writeEasytierServerConfig } from "../pairing.js";
import { EvalCaptureStore } from "../evals/capture-store.js";
import { createWebServer } from "./server.js";
import { WebRequestStore } from "./store.js";
import { RequestWorker } from "./worker.js";
import type { ModelUsedEvent } from "../model-failover.js";
import { MAIN_AGENT_SPILL_RUN_ID, openRuntimeHost, type RuntimeHost } from "../runtime/index.js";
import type { OneShotWorker } from "../runtime/oneshot/index.js";
import type { ToolOutputSpill } from "../tools.js";

export const WEB_APP_VERSION = "1.0.0";

/**
 * Boot the web adapter, the process's only conversation surface.
 *
 * It never creates a HubStore and never opens another data directory than the one it was
 * configured with. Shutdown drains the worker, ends SSE, and only then closes the agent and SQLite.
 */
export async function runWebMode(
  config: ReturnType<typeof readConfig>,
  signal: AbortSignal,
): Promise<void> {
  const web: WebConfig = config.web;

  // Spec 02: password login is gone. A leftover web-auth.json is harmless — sessions are simply
  // no longer read — but say so once so nobody believes it still protects anything.
  if (existsSync(join(config.dataDir, "web-auth.json"))) {
    console.info("web-auth.json is deprecated and ignored: Aster now binds loopback behind the EasyTier private network without password login");
  }

  // EasyTier pairing bootstrap: generate or reload the network credentials, emit the sidecar's
  // server.toml into the shared volume, and print the pairing link + QR once per boot.
  const pairing = loadOrCreatePairing(config.dataDir);
  if (pairing !== null) {
    // In the compose deployment the sidecar reads its config from the dedicated easytier
    // volume (never the data volume — a mounted volume counts as in-use and would block
    // backups, and the sidecar must not see owner data). Local development has no sidecar,
    // so the data dir fallback keeps the layout unchanged there.
    writeEasytierServerConfig(process.env.ASTER_NET_CONFIG_DIR ?? config.dataDir, pairing);
    printPairingBanner(pairing, (line) => console.info(line));
  }

  const store = new WebRequestStore(join(config.dataDir, "web.sqlite"));
  const hub = new EventHub();
  const sseEventStore = new SseEventStore(join(config.dataDir, "web.sqlite"));
  hub.attachStore(sseEventStore);
  const approvals = new ApprovalService({
    dbPath: join(config.dataDir, "approvals.sqlite"),
    hub,
    shutdownSignal: signal,
  });
  let host: WebHostDelivery | undefined;
  const usageLedger = new UsageLedger({
    dbPath: join(config.dataDir, "usage.sqlite"),
    timezone: config.memory.timezone,
    onDailyBudgetCrossed: (event) => {
      if (host === undefined) return;
      const text = `今日 Token 用量已达 ${event.todayTokens.toLocaleString("en-US")}，超过你设置的每日预警阈值（${event.budgetTokens.toLocaleString("en-US")}）。`;
      void host.send("reminder", text, signal, `usage:budget:${event.date}`).catch((error: unknown) => {
        console.error(`Daily token budget alert failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    },
  });
  // One serialization point for the durable writer: user turns, routine runs and host messages.
  const gate = new AgentGate();
  let agent: Awaited<ReturnType<typeof openAgent>> | undefined;
  let worker: RequestWorker | undefined;
  let app: Awaited<ReturnType<typeof createWebServer>> | undefined;
  let reminders: ReminderStore | undefined;
  let scheduler: ReminderScheduler | undefined;
  let watchersStore: SqliteWatchStore | undefined;
  let watchers: WatchersRuntime | undefined;
  let routinesStore: SqliteRoutineStore | undefined;
  let routines: RoutinesRuntime | undefined;
  let connectors: OpenConnectorsResult | undefined;
  let vault: SecretInjectionVault | undefined;
  let browser: { sessions: BrowserSessionManager; handoffs: BrowserHandoffService; screenshot: () => Promise<{
    readonly mimeType: string; readonly data: string; readonly url: string; readonly title: string;
    readonly width: number; readonly height: number;
  } | null> } | undefined;
  let modelVersion = 0;
  let runtime: { notifyModelChanged: () => void } | undefined;
  let runtimeHost: RuntimeHost | undefined;
  const usage: { last: ModelUsedEvent | undefined } = { last: undefined };
  const ownerId = config.channel.ownerId;

  try {

    // Reminders, watches and routines are only registered when this adapter has a host delivery
    // path. Without it the tools must not exist: a reminder that can never be pushed is worse than
    // a missing tool. The adapter always creates one, so every loop below has somewhere to deliver.
    reminders = config.reminders === undefined
      ? undefined
      : new ReminderStore(join(config.dataDir, "reminders.sqlite"), { limits: config.reminders });
    reminders?.recover();

    let memoryFs: Awaited<ReturnType<typeof ensureMemoryFs>> | undefined;
    watchersStore = config.watchers === undefined
      ? undefined
      : new SqliteWatchStore(join(config.dataDir, "watchers.sqlite"));
    watchers = watchersStore === undefined || config.watchers === undefined
      ? undefined
      : createWatchers({
          store: watchersStore,
          config: config.watchers,
          // The runtime is built before the agent so its extension can be registered; delivery
          // starts only after `host` exists.
          deliver: async (_chatId, text, _threadTs, deliverySignal, deliveryKey) => {
            if (host === undefined) throw new Error("Web host delivery is not ready");
            return (await host.send("watch", text, deliverySignal, deliveryKey)).id;
          },
          chatId: ownerId,
          signal,
          log: (line) => console.error(line),
          classifyFailure: (error) => (error instanceof Error && error.name === "AbortError" ? "uncertain" : "failed"),
          failureCode: (error) => {
            const code = (error as { code?: unknown } | null)?.code;
            return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : "HOST_DELIVERY_FAILED";
          },
          triage: createSubagentWatchTriageRunner({
            subagents: () => agent?.subagents,
            renderMemoryCore: async () => {
              if (memoryFs === undefined) return undefined;
              const rendered = await memoryFs.renderCore(config.memoryFs.coreTokens);
              return rendered.text.trim() === "" ? undefined : rendered.text;
            },
            defaultProvider: config.provider,
            ...(config.watchers.triageModel === undefined ? {} : { triageModel: config.watchers.triageModel }),
            ...(config.watchers.triageTimeoutMs === undefined ? {} : { timeoutMs: config.watchers.triageTimeoutMs }),
          }),
        });

    routinesStore = config.routines === undefined
      ? undefined
      : new SqliteRoutineStore(join(config.dataDir, "routines.sqlite"));
    const routinesExtension = routinesStore === undefined || config.routines === undefined
      ? undefined
      : createRoutinesExtension({
          store: routinesStore,
          config: config.routines,
          chatId: ownerId,
        });
    const skills = config.skills === undefined
      ? undefined
      : await SkillIndex.scan(config.skills.dir, { log: (line) => console.error(line) });
    connectors = config.connectors === undefined
      ? undefined
      : openConnectors({
          dataDir: config.dataDir,
          ownerId,
          config: config.connectors,
          hub,
        });
    // A one-shot, opt-in copy of local ciphertext into the broker; failures abort startup and leave
    // the local rows untouched. Only counts are logged.
    if (connectors !== undefined && config.connectors?.migrateCredentials === true) {
      const migration = await connectors.migrateCredentials();
      console.info(
        `Connector credential migration: ${migration.migrated}/${migration.total} moved to the secret broker`,
      );
    }
    const connectorExtension = connectors === undefined ? undefined : createConnectorExtension(connectors.service, ownerId);
    // Local stdio connectors are host-managed MCP servers: persisted rows are re-validated against the
    // allowlist and started here, on boot, not per client request.
    const stdioServers = connectors === undefined ? [] : await connectors.service.stdioServers();

    // Blind secret injection vault: independent of the browser so http_request works on its own.
    vault = new SecretInjectionVault({ dataDir: config.dataDir });
    const secretsExtension = createSecretsExtension({ vault, hub });

    // Managed browser runtime: Chromium starts on-demand when an agent runs browser_* tools
    // (via AGENT_BROWSER_CONTROL_URL if configured) and auto-stops on idle while preserving profile.
    let browserRuntime: BrowserRuntime | undefined;
    if (config.browser !== undefined) {
      const browserCdpEndpoint = config.browser.cdp;
      const sessions = new BrowserSessionManager({
        configured: true,
        clientFactory: () => new CdpBrowserClient({ endpoint: browserCdpEndpoint }),
        ...(config.browser.controlUrl === undefined ? {} : { controlUrl: config.browser.controlUrl }),
        ...(config.browser.idleStopMs === undefined ? {} : { idleStopMs: config.browser.idleStopMs }),
      });
      const handoffs = new BrowserHandoffService({
        hub,
        url: () => sessions.status().url,
        setPendingHandoff: (view) => sessions.setPendingHandoff(view),
        snapshot: async () => {
          const shot = await sessions.captureScreenshot({ quality: 70 });
          return shot === null ? null : `data:${shot.mimeType};base64,${shot.data}`;
        },
      });
      sessions.subscribe((snapshot) => hub.broadcast("browser.status", snapshot));
      browserRuntime = { sessions, handoffs, vault, configured: true };
      browser = {
        sessions,
        handoffs,
        screenshot: () => sessions.captureScreenshot({ quality: 70 }),
      };
    }

    // Run-scoped provider: grants the browser_* tools only to sub-agents that were given them via
    // tools/extraTools, behind the session manager's exclusive lease (queued access, AC-06).
    const browserRunProvider: SubagentRunProvider | undefined = browserRuntime === undefined
      ? undefined
      : async ({ id, residentToolNames, signal }) => {
          const granted = BROWSER_TOOL_NAMES.filter((name) => residentToolNames.has(name));
          if (granted.length === 0) return undefined;
          const { sessions, handoffs, vault } = browserRuntime!;
          const lease = await sessions.acquire(id, signal);
          return {
            extensions: [defineExtension({
              name: "browser",
              tools: createBrowserTools({
                sessions,
                handoffs,
                vault,
                subagentId: id,
                lease,
              }).filter((tool) => residentToolNames.has(tool.name)),
            })],
            dispose: async () => {
              try {
                sessions.setMode("idle", id);
              } catch {
                // Mode ownership may already have moved on (abort/takeover).
              }
              await Promise.resolve(lease.release()).catch(() => undefined);
            },
          };
        };

    const extraExtensions = [
      ...(watchers?.extension === undefined ? [] : [watchers.extension]),
      ...(routinesExtension === undefined ? [] : [routinesExtension]),
      ...(connectorExtension === undefined ? [] : [connectorExtension]),
      secretsExtension,
    ];
    // Core memory is initialized before the agent opens, exactly as the Telegram/Slack entry does:
    // an unusable directory is a startup error, and MEMORY_FS_ENABLED=0 creates nothing.
    memoryFs = await ensureMemoryFs(config.memoryFs);
    // The multi-vendor registry reads the same provider declaration openAgent reads, so the two
    // can never disagree about which providers exist.
    const providerPaths = resolveProviderConfigPath();
    const declaredProviders = await readProviderConfig(
      providerPaths.providerConfigPath,
      providerPaths.providerConfigExplicit,
      PROVIDER_IDS,
    );
    if (declaredProviders.error !== undefined) throw new ConfigurationError(declaredProviders.error);
    const modelConfig = await ModelConfigService.create({
      dataDir: config.dataDir,
      env: process.env,
      customProviders: declaredProviders.providers,
      defaults: {
        primary: { provider: config.provider, modelId: config.model },
        fallbacks: [...(config.failover?.fallbacks ?? [])],
      },
      signal,
    });
    // Provider lifecycle events reach every client; a pool/routing rebuild re-announces the
    // model state through the same `model.changed` broadcast a manual switch uses.
    modelConfig.subscribeProvidersChanged((event) => hub.broadcast("providers.changed", event));
    modelConfig.subscribeReload(() => runtime?.notifyModelChanged());
    // The v7 durable runtime: one SQLite for events/leases/receipts/trigger rules, one runs tree
    // under the agent workspace so spilled tool output and worker artifacts stay reachable by the
    // ordinary file tools. Boot reaps whatever lease rows a crashed predecessor left behind.
    runtimeHost = openRuntimeHost({
      dataDir: config.dataDir,
      workspaceDir: join(config.dataDir, "workspace"),
      signal,
      log: (line) => console.error(line),
      onEvent: (event, decision) => hub.broadcast("runtime.event", {
        eventId: event.eventId,
        kind: event.kind,
        source: event.source,
        action: decision.action,
      }),
      onNeedsApproval: (event) => hub.broadcast("runtime.approval", {
        approvalId: event.approvalId,
        runId: event.runId,
        toolName: event.toolName,
        summary: event.summary,
      }),
      worker: () => {
        // One-shot runs execute as ordinary sub-agents: write-capable so trigger automations can
        // act, with the durable approval gate in front of sensitive calls — an approval raised
        // inside a run is resolved through the existing /api/v1/approvals surface.
        const subagents = agent?.subagents;
        if (subagents === undefined) return undefined;
        const workerImpl: OneShotWorker = async (ctx) => {
          const parts = [ctx.input.objective];
          if (ctx.input.compactSummary !== undefined) parts.push(`Context: ${ctx.input.compactSummary}`);
          for (const pointer of ctx.input.artifactPointers ?? []) {
            parts.push(`Artifact ${pointer.relativePath} (${pointer.bytes} bytes): ${pointer.hint}`);
          }
          if (ctx.input.approvalGrant !== undefined) {
            parts.push(`The owner ${ctx.input.approvalGrant.decision} the pending action ${ctx.input.approvalGrant.approvalId}; complete it now.`);
          }
          const spawned = await subagents.spawn({
            task: parts.join("\n\n"),
            kind: "write",
            ...(ctx.input.allowedTools === undefined ? {} : { tools: ctx.input.allowedTools }),
          }, ctx.signal);
          if (spawned.mode !== "wait") {
            return { status: "failed" as const, summary: "worker spawn did not produce a result" };
          }
          const result = spawned.result;
          if (result.status === "completed") {
            return { status: "succeeded" as const, summary: result.summary, metrics: { durationMs: result.durationMs } };
          }
          return {
            status: "failed" as const,
            summary: result.summary || result.error || `sub-agent ${result.status}`,
            metrics: { durationMs: result.durationMs },
          };
        };
        return workerImpl;
      },
    });
    // Large tool outputs spill into the runtime artifact tree (> ASTER_TOOL_SPILL_CHARS, default
    // 8 KiB): the model keeps a 2 KiB preview plus the pointer and pages the file on demand.
    // A `read` call on an artifact path is exempt, so paging a spilled file cannot re-spill.
    const spillChars = Number(process.env.ASTER_TOOL_SPILL_CHARS ?? "8192");
    const toolSpill: ToolOutputSpill | undefined = !(Number.isFinite(spillChars) && spillChars > 0)
      ? undefined
      : {
          runId: MAIN_AGENT_SPILL_RUN_ID,
          maxInlineChars: Math.floor(spillChars),
          previewChars: 2_048,
          store: runtimeHost.artifacts,
          exempt: (tool, args) => tool === "read"
            && args !== null && typeof args === "object"
            && typeof (args as { path?: unknown }).path === "string"
            && runtimeHost!.isArtifactPath((args as { path: string }).path),
        };
    agent = await openAgent(config, undefined, undefined, buildAgentOptions(config, {
      ...(memoryFs === undefined ? {} : { memoryFs }),
      ...(reminders === undefined ? {} : { reminderStore: reminders }),
      ...(extraExtensions.length === 0 ? {} : { extraExtensions }),
      ...(stdioServers.length === 0 ? {} : { mcpServers: stdioServers }),
      ...(skills === undefined ? {} : { skills }),
    }, {
      signal,
      approvals,
      hub,
      usageLedger,
      modelConfig,
      enableSubagents: true,
      // Pending handoffs and secret injections pause agent/sub-agent timeouts the same way
      // approvals do: a waiting human must never look like a hung model call.
      waitSources: [vault, ...(browserRuntime === undefined ? [] : [browserRuntime.handoffs])],
      ...(browserRuntime === undefined
        ? {}
        : { subagentProvidedTools: [{ extension: "browser", tools: BROWSER_TOOL_NAMES }] }),
      ...(browserRunProvider === undefined ? {} : { subagentRunProviders: [browserRunProvider] }),
      onModelUsed: (event) => {
        usage.last = event;
      },
      ...(toolSpill === undefined ? {} : { toolSpill }),
      // A `$model` switch or an automatic sticky fallback reaches every client, not only the caller.
      onModelSelectionChanged: () => {
        runtime?.notifyModelChanged();
      },
    }));
    host = new WebHostDelivery({ agent, hub, gate });
    const modelService = agent.modelService;
    runtime = {
      notifyModelChanged: () => {
        modelVersion += 1;
        hub.broadcast("model.changed", { current: modelService.catalog().current, version: modelVersion });
      },
    };
    worker = new RequestWorker({
      store,
      agent,
      hub,
      gate,
      ownerId,
      ...(process.env.WEB_SHUTDOWN_TIMEOUT_MS === undefined
        ? {}
        : { shutdownTimeoutMs: Number(process.env.WEB_SHUTDOWN_TIMEOUT_MS) }),
    });
    app = await createWebServer({
      config: web,
      ownerId,
      version: WEB_APP_VERSION,
      store,
      hub,
      worker,
      agent,
      modelService,
      modelConfig,
      modelVersion: () => modelVersion,
      ...(connectors === undefined ? {} : { connectors: connectors.service }),
      mcpOAuth: agent.mcpOAuth,
      mcpManager: agent.mcpManager,
      ...(skills === undefined || config.skills === undefined
        ? {}
        : { skills: { index: skills, enabled: config.skills.enabled } }),
      approvals,
      ...(agent.subagents === undefined ? {} : { subagents: agent.subagents }),
      ...(browser === undefined ? {} : { browser }),
      secrets: { vault },
      usageLedger,
      usageContextInfo: () => agent!.usageContextInfo(),
      ...(routinesStore === undefined
        ? {}
        : { routines: { store: routinesStore, paused: config.routines?.paused === true } }),
      ...(watchersStore === undefined || config.watchers === undefined
        ? {}
        : {
            watchers: {
              store: watchersStore,
              ...(watchers === undefined ? {} : { runtime: watchers }),
              config: config.watchers,
            },
          }),
      ...(reminders === undefined ? {} : { reminders }),
      runtime: runtimeHost,
      evals: {
        store: new EvalCaptureStore(config.dataDir),
        ...(memoryFs === undefined ? {} : { memoryDir: memoryFs.directory }),
      },
    });
    await app.listen({ port: web.port, host: web.host });
    worker.start();
    scheduler = reminders === undefined
      ? undefined
      : new ReminderScheduler({
          store: reminders,
          client: host.reminderChannel(),
          signal,
          log: (line) => console.error(line),
        });
    routines = routinesStore === undefined || config.routines === undefined || host === undefined
      ? undefined
      : createRoutines({
          store: routinesStore,
          config: config.routines,
          chatId: ownerId,
          deliver: async (_chatId, text, deliverySignal, deliveryKey) =>
            (await host!.send("routine", text, deliverySignal, deliveryKey)).id,
          run: (request) => gate.run(() => agent!.routineRun(request)),
          signal,
          log: (line) => console.error(line),
          classifyFailure: (error) => (error instanceof Error && error.name === "AbortError" ? "uncertain" : "failed"),
          failureCode: (error) => {
            const code = (error as { code?: unknown } | null)?.code;
            return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : "HOST_DELIVERY_FAILED";
          },
        });
    scheduler?.start();
    watchers?.start();
    routines?.start();
    console.info(`Web adapter listening on ${web.host}:${web.port}; owner ${ownerId}; data ${config.dataDir}`);

    await new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener("abort", () => resolve(), { once: true });
    });
  } finally {
    // Stop background senders before the durable writer and SSE hub close. A delivery already in
    // flight is bounded by the same signal; its store row decides whether it is retried.
    await routines?.stop().catch((error: unknown) => {
      console.error(`Routine stop failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    await watchers?.stop().catch((error: unknown) => {
      console.error(`Watcher stop failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    await scheduler?.stop().catch((error: unknown) => {
      console.error(`Reminder stop failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    // Stop accepting new connections first, then let the worker finish (or bound it), then end SSE.
    const serverClosing = app?.close().catch((error: unknown) => {
      console.error(`Web server close failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    await worker?.stop().catch((error: unknown) => {
      console.error(`Web worker stop failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    // Runtime teardown comes before the hub dies so its cancel/complete broadcasts still land.
    await runtimeHost?.close().catch((error: unknown) => {
      console.error(`Runtime host close failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    hub.close();
    await serverClosing;
    await agent?.close().catch((error: unknown) => {
      console.error(`Agent close failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    // Settle any suspended handoffs before the hub dies, close the CDP socket, then flush the
    // vault (ephemeral entries are purged; persisted secrets survive for the next boot).
    browser?.handoffs.abortAll("Browser shutting down");
    await browser?.sessions.shutdown().catch((error: unknown) => {
      console.error(`Browser session shutdown failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    vault?.shutdown();
    approvals.close();
    usageLedger.close();
    store.close();
    connectors?.close();
    watchersStore?.close();
    routinesStore?.close();
    reminders?.close();
    // `usage` is intentionally unused after shutdown; kept for a future request-scoped reporter.
    void usage.last;
  }
}
