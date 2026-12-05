import { ConfigurationError, configureEnvProxy, readConfig, REMOVED_CONFIG_LINE, removedConfigKeys, resolveProviderConfigPath } from "./config.js";
import { errorCode, StateError } from "./errors.js";
import { runWebMode } from "./http/run-web.js";
import { readProviderConfig } from "./provider-config.js";
import { PROVIDER_IDS } from "./providers.js";
import { resolveOptionalEnvSecrets } from "./secret-env.js";
import type { TraceRuntime } from "./trace.js";

const shutdown = new AbortController();
process.once("SIGINT", () => shutdown.abort());
process.once("SIGTERM", () => shutdown.abort());

let trace: TraceRuntime | undefined;
try {
  configureEnvProxy();
  const providerPaths = resolveProviderConfigPath();
  const providerConfig = await readProviderConfig(
    providerPaths.providerConfigPath,
    providerPaths.providerConfigExplicit,
    PROVIDER_IDS,
  );
  if (providerConfig.error !== undefined) throw new ConfigurationError(providerConfig.error);
  const env = await resolveOptionalEnvSecrets(process.env);
  const config = readConfig(env, providerConfig.providers);
  if (config.trace.enabled) {
    const { startTrace } = await import("./trace.js");
    trace = startTrace(config.trace);
  }
  if (removedConfigKeys(process.env).length > 0) console.info(REMOVED_CONFIG_LINE);
  await runWebMode(config, shutdown.signal);
} catch (error) {
  if (!shutdown.signal.aborted) {
    console.error("Personal agent stopped:",
      error instanceof ConfigurationError || error instanceof StateError ? error.message : errorCode(error));
    process.exitCode = 1;
  }
} finally {
  await trace?.close();
}
