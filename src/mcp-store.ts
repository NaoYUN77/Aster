import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { McpConfigError } from "./mcp-config.js";

/**
 * Raw (unresolved) file access for `mcp.json`. `readMcpConfig` resolves `${ENV}` references at load
 * time, which is right for connecting but wrong for writing: CRUD must round-trip the file exactly
 * as the operator wrote it, secrets as references. This module owns that raw document model.
 *
 * The on-disk shape stays the canonical `{ servers: [...], tools?, residentToolBudgetTokens? }`;
 * importer-friendly shapes (`{ mcpServers: {...} }`, `{ servers: {...} }`, a bare top-level map) are
 * normalized by `parseMcpImport`, never persisted.
 */
export type McpServerEntry = Record<string, unknown>;

export type McpRawFile = {
  readonly servers: McpServerEntry[];
  readonly tools?: unknown;
  readonly residentToolBudgetTokens?: unknown;
};

const MAX_FILE_BYTES = 256 * 1024;
const MAX_IMPORT_ENTRIES = 64;

/**
 * Read the raw file. A missing file is an empty document (the default path is optional); an
 * unreadable or malformed file throws `McpConfigError` so the API can answer 400 instead of
 * silently truncating a config the service could not parse.
 */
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

/** Atomic write: same-directory temp file + rename, mode 0600 from creation. */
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

/**
 * Normalize one imported server entry into the canonical raw shape. Accepts the common aliases:
 * `type` for `transport` (with `sse` folded into `http`), `oauth` for `auth`, and infers the
 * transport from `url` vs `command` when neither is present. Validation is left to
 * `validateMcpConfig` on the merged document — this only reshapes keys.
 */
export function normalizeImportedEntry(name: string, value: unknown): McpServerEntry {
  if (!isRecord(value)) throw new McpConfigError(`MCP server ${name} must be an object`);
  const entry: McpServerEntry = { ...value, name };
  delete entry.type;
  const declared = typeof value.transport === "string" ? value.transport
    : typeof value.type === "string" ? value.type
    : undefined;
  const inferred = declared === undefined ? (typeof value.url === "string" ? "http" : "stdio") : declared;
  entry.transport = inferred === "sse" ? "http" : inferred;
  // `oauth` is the API's spelling; the file stores `auth` with a required type tag.
  if (isRecord(value.oauth)) {
    entry.auth = { type: "oauth", ...value.oauth };
    delete entry.oauth;
  } else if (isRecord(value.auth) && value.auth.type === undefined) {
    entry.auth = { type: "oauth", ...value.auth };
  }
  return entry;
}

/**
 * Parse an import payload (`rawJson` text) into canonical raw entries. Accepted shapes, in order:
 * `{ mcpServers: { name: {...} } }`, `{ servers: { name: {...} } }`, `{ servers: [...] }` (the
 * canonical format re-imported), and a bare `{ name: {...} }` top-level map.
 */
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

/** Config-echo fields for the API: args verbatim, header values masked, env reduced to key names. */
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
