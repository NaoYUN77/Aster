import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { McpConfigError } from "./mcp-config.js";
import { isRecord } from "./records.js";

export type McpServerEntry = Record<string, unknown>;

export type McpRawFile = {
  readonly servers: McpServerEntry[];
  readonly tools?: unknown;
  readonly residentToolBudgetTokens?: unknown;
};

const MAX_FILE_BYTES = 256 * 1024;
const MAX_IMPORT_ENTRIES = 64;

export async function readRawMcpFile(path: string): Promise<McpRawFile> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { servers: [] };
    throw new McpConfigError("MCP config file cannot be read");
  }
  if (Buffer.byteLength(text, "utf8") > MAX_FILE_BYTES) {
    throw new McpConfigError("MCP config file is too large");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    throw new McpConfigError("MCP config is not valid JSON");
  }
  if (!isRecord(raw) || (raw.servers !== undefined && !Array.isArray(raw.servers))) {
    throw new McpConfigError("MCP config must be an object with a servers array");
  }
  return {
    servers: (raw.servers ?? []).filter(isRecord),
    ...(raw.tools === undefined ? {} : { tools: raw.tools }),
    ...(raw.residentToolBudgetTokens === undefined ? {} : { residentToolBudgetTokens: raw.residentToolBudgetTokens }),
  };
}

export async function writeMcpFile(path: string, file: McpRawFile): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const body = `${JSON.stringify(file, null, 2)}\n`;
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(tmp, body, { mode: 0o600 });
    await rename(tmp, path);
  } catch (error) {
    throw new McpConfigError(`MCP config file cannot be written (${(error as NodeJS.ErrnoException).code ?? "EIO"})`);
  }
}

export function normalizeImportedEntry(name: string, value: unknown): McpServerEntry {
  if (!isRecord(value)) throw new McpConfigError(`MCP server ${name} must be an object`);
  const entry: McpServerEntry = { ...value, name };
  delete entry.type;
  const declared = typeof value.transport === "string" ? value.transport
    : typeof value.type === "string" ? value.type
    : undefined;
  const inferred = declared === undefined ? (typeof value.url === "string" ? "http" : "stdio") : declared;
  entry.transport = inferred === "sse" ? "http" : inferred;
  if (isRecord(value.oauth)) {
    entry.auth = { type: "oauth", ...value.oauth };
    delete entry.oauth;
  } else if (isRecord(value.auth) && value.auth.type === undefined) {
    entry.auth = { type: "oauth", ...value.auth };
  }
  return entry;
}

export function parseMcpImport(rawJson: string): McpServerEntry[] {
  let raw: unknown;
  try {
    raw = JSON.parse(rawJson);
  } catch {
    throw new McpConfigError("import payload is not valid JSON");
  }
  if (!isRecord(raw)) throw new McpConfigError("import payload must be a JSON object");

  if (Array.isArray(raw.servers)) {
    if (raw.servers.length === 0 || raw.servers.length > MAX_IMPORT_ENTRIES) {
      throw new McpConfigError("import payload must contain between 1 and 64 servers");
    }
    return raw.servers.map((entry) => {
      if (!isRecord(entry) || typeof entry.name !== "string") {
        throw new McpConfigError("every imported server entry needs a string name");
      }
      return normalizeImportedEntry(entry.name, entry);
    });
  }

  const map = isRecord(raw.mcpServers) ? raw.mcpServers
    : isRecord(raw.servers) ? raw.servers
    : raw;
  const names = Object.keys(map);
  if (names.length === 0 || names.length > MAX_IMPORT_ENTRIES) {
    throw new McpConfigError("import payload must contain between 1 and 64 servers");
  }
  return names.map((name) => normalizeImportedEntry(name, map[name]));
}

export function describeServerEntry(entry: McpServerEntry | undefined): {
  readonly command?: string;
  readonly args?: readonly string[];
  readonly headers?: Readonly<Record<string, string>>;
  readonly envKeys?: readonly string[];
} {
  if (entry === undefined) return {};
  const out: {
    command?: string;
    args?: readonly string[];
    headers?: Readonly<Record<string, string>>;
    envKeys?: readonly string[];
  } = {};
  if (typeof entry.command === "string") out.command = entry.command;
  if (Array.isArray(entry.args) && entry.args.every((arg) => typeof arg === "string")) {
    out.args = entry.args as readonly string[];
  }
  if (isRecord(entry.headers) && Object.keys(entry.headers).length > 0) {
    out.headers = Object.fromEntries(Object.keys(entry.headers).map((key) => [key, "***"]));
  }
  if (isRecord(entry.env)) out.envKeys = Object.keys(entry.env);
  return out;
}
