import { configureEnvProxy, resolveMcpConfigPaths } from "./config.js";
import { mcpErrorCode, openMcpConnection } from "./mcp.js";
import { readMcpConfig } from "./mcp-config.js";

async function main(): Promise<void> {
  configureEnvProxy();
  const { dataDir, mcpConfigPath: configPath, mcpConfigExplicit } = resolveMcpConfigPaths();
  const read = await readMcpConfig(configPath, mcpConfigExplicit);
  if (read.error !== undefined) {
    console.error(read.error);
    process.exitCode = 1;
    return;
  }
  for (const warning of read.warnings) console.error(`MCP config: ${warning}`);
  if (read.config === undefined) {
    console.error(`No MCP configuration found at ${configPath}.`);
    process.exitCode = 1;
    return;
  }

  let failed = 0;
  await Promise.all(read.config.servers.map(async (server) => {
    try {
      const connection = await openMcpConnection(server, { dataDir, env: process.env });
      try {
        const tools = await connection.listTools();
        console.info(`${server.name} (${server.transport}): ${tools.length} tools`);
        for (const tool of tools) console.info(`  ${printable(tool.name)}`);
      } finally {
        await connection.close();
      }
    } catch (error) {
      failed++;
      console.error(`${server.name}: unavailable (${mcpErrorCode(error)})`);
    }
  }));
  if (failed > 0) process.exitCode = 1;
}

function printable(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, "?");
}

try {
  await main();
} catch {
  console.error("MCP check failed.");
  process.exitCode = 1;
}
