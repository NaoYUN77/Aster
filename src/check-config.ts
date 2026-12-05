import { ConfigurationError, readConfig, resolveProviderConfigPath } from "./config.js";
import { readMcpConfig } from "./mcp-config.js";
import { readProviderConfig } from "./provider-config.js";
import { MODEL_UNAVAILABLE_MESSAGE, modelLabel } from "./model-failover.js";
import { resolveOptionalEnvSecrets } from "./secret-env.js";
import {
  createModelPool,
  PROVIDER_IDS,
  refreshProviderCatalogs,
  resolveModelChain,
} from "./providers.js";

try {
  const providerPaths = resolveProviderConfigPath();
  const providerConfig = await readProviderConfig(
    providerPaths.providerConfigPath,
    providerPaths.providerConfigExplicit,
    PROVIDER_IDS,
  );
  if (providerConfig.error !== undefined) throw new ConfigurationError(providerConfig.error);
  const env = await resolveOptionalEnvSecrets(process.env);
  const config = readConfig(env, providerConfig.providers);
  const fallbacks = config.failover?.fallbacks ?? [];
  const models = createModelPool(config.provider, fallbacks, providerConfig.providers);
  await refreshProviderCatalogs(models, config.provider, fallbacks, providerConfig.providers);
  const chain = resolveModelChain(models, { provider: config.provider, modelId: config.model }, fallbacks);
  const chainLabel = chain.map(modelLabel).join(" -> ");
  const mcp = await readMcpConfig(config.mcpConfigPath, config.mcpConfigExplicit);
  if (mcp.error !== undefined) {
    if (config.mcpConfigExplicit) throw new ConfigurationError(mcp.error);
    console.error(`MCP config invalid; MCP would be disabled: ${mcp.error}`);
  }
  for (const warning of mcp.warnings) console.error(`MCP config warning: ${warning}`);
  const servers = mcp.config?.servers.length ?? 0;
  console.info(
    `Configuration OK: ENTRY=${config.channel.kind} MODEL_PROVIDER=${config.provider} MODEL_ID=${config.model} `
    + `MODEL_CHAIN=${chainLabel} MCP_SERVERS=${servers}`,
  );
  if (config.failover !== undefined) {
    for (const member of chain.slice(1)) {
      if (chain[0]!.input.includes("image") && !member.input.includes("image")) {
        console.info(`Model failover warning: ${modelLabel(member)} is text-only; images stay on the primary.`);
      }
    }
    console.info(
      `Model failover: request timeout ${config.failover.requestTimeoutMs}ms; `
      + `all models failing reports "${MODEL_UNAVAILABLE_MESSAGE}"`,
    );
  }
} catch (error) {
  console.error(error instanceof ConfigurationError ? error.message : "Configuration check failed");
  process.exitCode = 1;
}
