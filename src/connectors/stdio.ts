import { basename, isAbsolute, relative, resolve } from "node:path";
import { ConnectorError } from "./errors.js";

const COMMAND = /^[A-Za-z0-9._/-]{1,256}$/;
const MAX_ARGS = 32;
const MAX_ARG_CHARS = 1_024;

export type StdioConnectorConfig = {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
};

export function validateStdioConnector(input: {
  readonly command: unknown;
  readonly args?: unknown;
  readonly allowlist: readonly string[];
}): StdioConnectorConfig {
  if (typeof input.command !== "string" || !COMMAND.test(input.command)) {
    throw new ConnectorError("CONNECTOR_STDIO_NOT_ALLOWED", "this local connector command is not allowed");
  }
  const command = input.command;
  const allowed = isAbsolute(command)
    ? input.allowlist.includes(command)
    : !command.includes("/") && input.allowlist.some((entry) => entry === command || basename(entry) === command);
  if (!allowed) {
    throw new ConnectorError("CONNECTOR_STDIO_NOT_ALLOWED", "this local connector command is not allowed");
  }
  if (input.args !== undefined && !Array.isArray(input.args)) {
    throw new ConnectorError("CONNECTOR_INVALID_INPUT", "stdio args must be an array of strings");
  }
  const args = (input.args ?? []).map((value) => {
    if (typeof value !== "string" || value.includes("\0") || value.length > MAX_ARG_CHARS) {
      throw new ConnectorError("CONNECTOR_INVALID_INPUT", "stdio args must be strings without NUL bytes");
    }
    return value;
  });
  if (args.length > MAX_ARGS) {
    throw new ConnectorError("CONNECTOR_INVALID_INPUT", `stdio args must contain at most ${MAX_ARGS} entries`);
  }
  return { command, args };
}

export function stdioWorkingDirectory(root: string, slug: string): string {
  const base = resolve(root, "connectors", "stdio", slug);
  const rel = relative(resolve(root), base);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new ConnectorError("CONNECTOR_INVALID_SLUG", "slug must not escape the connector directory");
  }
  return base;
}
