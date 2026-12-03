import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";

/**
 * Per-run artifact storage for one-shot workers.
 *
 * Everything a worker produces lives under `<workspaceDir>/runs/<runId>/`. Artifacts are regular
 * files addressed by a lightweight pointer (path + sha256 + size), never by inlining their bytes,
 * so a caller that only needs a paragraph pays for a paragraph. Both the run id and the artifact
 * name are validated path segments: a pointer that escapes the runs root is rejected rather than
 * resolved, because these values cross agent boundaries where strings are untrusted input.
 */

export type ArtifactKind =
  | "tool_output"
  | "report"
  | "log"
  | "exit_overflow"
  | "checkpoint_ref"
  | "generic";

export type ArtifactPointer = {
  /** Absolute path on the local filesystem. */
  readonly path: string;
  /** Path relative to the workspace dir, always with `/` separators. */
  readonly relativePath: string;
  readonly kind: ArtifactKind;
  readonly bytes: number;
  readonly sha256: string;
  /** One short human-facing line describing what the artifact holds. */
  readonly hint: string;
};

export type ArtifactSlice = {
  readonly path: string;
  readonly relativePath: string;
  readonly totalLines: number;
  readonly totalBytes: number;
  readonly offsetLines: number;
  readonly returnedLines: number;
  readonly truncated: boolean;
  readonly text: string;
};

export type SpillOptions = {
  /** Outputs at or below this many chars stay inline. Default 8192. */
  readonly maxInlineChars?: number;
  /** Preview length returned to the caller once spilled. Default 2048. */
  readonly previewChars?: number;
};

export type SpillResult =
  | { readonly spilled: false; readonly text: string }
  | {
      readonly spilled: true;
      readonly preview: string;
      readonly pointer: ArtifactPointer;
      readonly totalChars: number;
      readonly totalLines: number;
    };

export type PruneResult = {
  readonly pruned: readonly string[];
};

export type ArtifactFailure =
  | "ARTIFACT_PATH_INVALID"
  | "ARTIFACT_NOT_FOUND"
  | "ARTIFACT_TOO_LARGE"
  | "ARTIFACT_IO";

export class ArtifactError extends Error {
  constructor(readonly code: ArtifactFailure, message: string) {
    super(message);
    this.name = "ArtifactError";
  }
}

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SLICE_MAX_LINES = 2_000;
const SLICE_MAX_CHARS = 64_000;
const READ_MAX_BYTES = 8 * 1024 * 1024;

/** A run id or artifact name is a single safe filename component — never a path. */
export function assertSafeSegment(value: string, field: string): string {
  if (typeof value !== "string" || !SAFE_SEGMENT.test(value) || value === ".." || value.includes("..")) {
    throw new ArtifactError("ARTIFACT_PATH_INVALID", `${field} is not a safe path segment`);
  }
  return value;
}

function toPosixRelative(workspaceDir: string, absolute: string): string {
  const rel = resolve(absolute).slice(resolve(workspaceDir).length).replace(/^[/\\]+/, "");
  return rel.split(sep).join("/");
}

function atomicWrite(path: string, content: string | Buffer, mode?: number): void {
  const tmp = `${path}.tmp-${randomBytes(6).toString("hex")}`;
  writeFileSync(tmp, content, mode === undefined ? {} : { mode });
  renameSync(tmp, path);
}

/**
 * Owns the `<workspaceDir>/runs/` tree. Synchronous on purpose: artifacts are written at tool-call
 * time and at envelope-build time where an async hop would complicate the caller without buying
 * anything — payloads are small files on a local disk.
 */
export class ArtifactStore {
  readonly #workspaceDir: string;
  readonly #runsRoot: string;
  #sequence = 0;

  constructor(workspaceDir: string) {
    this.#workspaceDir = resolve(workspaceDir);
    this.#runsRoot = join(this.#workspaceDir, "runs");
  }

  get workspaceDir(): string {
    return this.#workspaceDir;
  }

  /** Absolute path of `<workspaceDir>/runs/`. */
  get runsRoot(): string {
    return this.#runsRoot;
  }

  /** Absolute path of one run's directory; the run id is validated before it touches the FS. */
  runDir(runId: string): string {
    return join(this.#runsRoot, assertSafeSegment(runId, "runId"));
  }

  /** True when `absolute` resolves inside the runs root (case-insensitive on Windows). */
  isInsideRuns(absolute: string): boolean {
    const root = resolve(this.#runsRoot);
    const target = resolve(absolute);
    const lhs = process.platform === "win32" ? target.toLowerCase() : target;
    const rhs = process.platform === "win32" ? root.toLowerCase() : root;
    return lhs === rhs || lhs.startsWith(rhs + sep);
  }

  /**
   * Write `content` as `runs/<runId>/artifacts/<name>` and return its pointer.
   * The name is a filename, not a path: separators and `..` are refused.
   */
  writeArtifact(runId: string, name: string, content: string | Buffer, kind: ArtifactKind = "generic", hint?: string): ArtifactPointer {
    const safeName = assertSafeSegment(name, "name");
    const dir = join(this.runDir(runId), "artifacts");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, safeName);
    try {
      atomicWrite(path, content);
    } catch (error) {
      throw new ArtifactError("ARTIFACT_IO", `artifact write failed: ${(error as Error).message}`);
    }
    const bytes = Buffer.byteLength(content);
    return Object.freeze({
      path,
      relativePath: toPosixRelative(this.#workspaceDir, path),
      kind,
      bytes,
      sha256: createHash("sha256").update(content).digest("hex"),
      hint: hint ?? `${kind} artifact ${safeName} (${bytes} bytes)`,
    });
  }

  /**
   * Read a bounded line slice of an artifact. `artifactPath` may be the absolute path from a
   * pointer or a workspace-relative `runs/...` path; anything outside the runs root is refused.
   * The whole file is capped at READ_MAX_BYTES so a hostile pointer cannot exhaust memory.
   */
  readArtifactSlice(
    artifactPath: string,
    options: { offsetLines?: number; maxLines?: number; maxChars?: number } = {},
  ): ArtifactSlice {
    const absolute = resolve(isAbsolute(artifactPath) ? artifactPath : join(this.#workspaceDir, artifactPath));
    if (!this.isInsideRuns(absolute)) {
      throw new ArtifactError("ARTIFACT_PATH_INVALID", "artifact path is outside the runs root");
    }
    let stat;
    try {
      stat = statSync(absolute);
    } catch {
      throw new ArtifactError("ARTIFACT_NOT_FOUND", "artifact does not exist");
    }
    if (!stat.isFile()) throw new ArtifactError("ARTIFACT_NOT_FOUND", "artifact is not a regular file");
    if (stat.size > READ_MAX_BYTES) throw new ArtifactError("ARTIFACT_TOO_LARGE", "artifact exceeds read cap");

    let raw: string;
    try {
      raw = readFileSync(absolute, "utf8");
    } catch {
      throw new ArtifactError("ARTIFACT_IO", "artifact could not be read");
    }
    const lines = raw.split("\n");
    const offset = Math.max(0, Math.floor(options.offsetLines ?? 0));
    const maxLines = Math.min(SLICE_MAX_LINES, Math.max(1, Math.floor(options.maxLines ?? 200)));
    const maxChars = Math.min(SLICE_MAX_CHARS, Math.max(1, Math.floor(options.maxChars ?? 16_000)));

    const picked = lines.slice(offset, offset + maxLines);
    let text = picked.join("\n");
    let truncated = offset + picked.length < lines.length;
    if (text.length > maxChars) {
      text = text.slice(0, maxChars);
      truncated = true;
    }
    return Object.freeze({
      path: absolute,
      relativePath: toPosixRelative(this.#workspaceDir, absolute),
      totalLines: lines.length,
      totalBytes: stat.size,
      offsetLines: offset,
      returnedLines: picked.length,
      truncated,
      text,
    });
  }

  /**
   * The token interceptor: oversized tool output is persisted whole and the caller gets a small
   * preview plus the pointer. At or below `maxInlineChars` the text passes through untouched.
   */
  spillOversizedToolOutput(runId: string, toolName: string, rawText: string, options: SpillOptions = {}): SpillResult {
    const maxInline = options.maxInlineChars ?? 8_192;
    if (rawText.length <= maxInline) return { spilled: false, text: rawText };

    const previewChars = options.previewChars ?? 2_048;
    const safeTool = toolName.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 60) || "tool";
    const name = `tool-output-${safeTool}-${Date.now().toString(36)}-${(this.#sequence++).toString(36)}.txt`;
    const totalLines = rawText.split("\n").length;
    const pointer = this.writeArtifact(
      runId,
      name,
      rawText,
      "tool_output",
      `${toolName} output: ${rawText.length} chars, ${totalLines} lines`,
    );
    return {
      spilled: true,
      preview: rawText.slice(0, previewChars),
      pointer,
      totalChars: rawText.length,
      totalLines,
    };
  }

  /**
   * Bound disk growth: drop run directories older than `maxAgeDays`, and keep at most `maxRuns`
   * directories overall (newest first, by mtime). Returns the removed run ids.
   */
  pruneExpiredRuns(maxAgeDays: number, maxRuns: number, nowMs = Date.now()): PruneResult {
    let entries;
    try {
      entries = readdirSync(this.#runsRoot, { withFileTypes: true });
    } catch {
      return { pruned: [] };
    }
    const cutoff = nowMs - Math.max(0, maxAgeDays) * 86_400_000;
    const runs = entries
      .filter((entry) => entry.isDirectory() && SAFE_SEGMENT.test(entry.name))
      .map((entry) => {
        const dir = join(this.#runsRoot, entry.name);
        let mtime = 0;
        try {
          mtime = statSync(dir).mtimeMs;
        } catch {
          /* unreadable dirs are pruned candidates too */
        }
        return { id: entry.name, dir, mtime };
      })
      .sort((a, b) => b.mtime - a.mtime);

    const pruned: string[] = [];
    runs.forEach((run, index) => {
      if (index >= Math.max(0, maxRuns) || run.mtime < cutoff) {
        try {
          rmSync(run.dir, { recursive: true, force: true });
          pruned.push(run.id);
        } catch {
          /* leave undeletable runs for the next sweep */
        }
      }
    });
    return { pruned };
  }
}
