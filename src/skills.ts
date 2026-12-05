import { open, readFile, readdir, realpath, rm, stat } from "node:fs/promises";
import { join, sep } from "node:path";
import { obj, str } from "@earendil-works/pi-schema";
import { defineExtension, defineTool, type Extension, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { SkillError } from "./errors.js";

export { SkillError };

const HEAD_BYTES = 4_096;
const MAX_SKILLS = 50;
const MAX_DESCRIPTION_CHARS = 1_024;
const MAX_NAME_CHARS = 64;
const MAX_BODY_CHARS = 32_000;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_FILES_PER_SKILL = 20;

const NAME_SHAPE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export type SkillSummary = {
  readonly name: string;
  readonly description: string;
};

export type LoadedSkill = SkillSummary & {
  readonly body: string;
  readonly files: readonly string[];
  readonly updatedAt: string | null;
};

export type SkillDetail = SkillSummary & {
  readonly files: readonly string[];
  readonly updatedAt: string | null;
};

export type SkillIndexOptions = {
  readonly log?: (line: string) => void;
  readonly maxSkills?: number;
};

function collapse(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export type FrontmatterValue = string | readonly string[] | Readonly<Record<string, string>>;
export type Frontmatter = Readonly<Record<string, FrontmatterValue>>;

function unquote(value: string): string {
  if (value.length < 2) return value;
  const first = value[0];
  if ((first === '"' || first === "'") && value.endsWith(first)) return value.slice(1, -1);
  return value;
}

export function parseFrontmatter(head: string): Frontmatter | undefined {
  const normalized = head.replaceAll("\r\n", "\n");
  if (!normalized.startsWith("---\n")) return undefined;
  const end = normalized.indexOf("\n---", 4);
  if (end === -1) return undefined;
  const fields: Record<string, FrontmatterValue> = {};
  let block: { key: string; kind: "unknown" | "list" | "map"; items: string[]; entries: Record<string, string> } | undefined;
  const flush = (): void => {
    if (block === undefined) return;
    fields[block.key] = block.kind === "list" ? block.items : block.entries;
    block = undefined;
  };
  for (const raw of normalized.slice(4, end).split("\n")) {
    if (raw.trim() === "" || raw.trimStart().startsWith("#")) continue;
    const line = raw.trim();
    if ((raw.startsWith(" ") || raw.startsWith("\t")) && block !== undefined) {
      if (block.kind === "unknown") block.kind = line.startsWith("- ") ? "list" : "map";
      if (block.kind === "list") {
        if (line.startsWith("- ")) block.items.push(unquote(line.slice(2).trim()));
        continue;
      }
      const separator = line.indexOf(":");
      if (separator > 0) {
        block.entries[line.slice(0, separator).trim()] = unquote(line.slice(separator + 1).trim());
      }
      continue;
    }
    const separator = line.indexOf(":");
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim().toLowerCase();
    const rest = line.slice(separator + 1).trim();
    flush();
    if (key === "") continue;
    if (rest === "") {
      block = { key, kind: "unknown", items: [], entries: {} };
      continue;
    }
    if (rest.startsWith("[") && rest.endsWith("]")) {
      fields[key] = rest.slice(1, -1).split(",").map((item) => unquote(item.trim())).filter((item) => item !== "");
      continue;
    }
    fields[key] = unquote(rest);
  }
  flush();
  return fields;
}

export function stripFrontmatter(text: string): string {
  const normalized = text.replaceAll("\r\n", "\n");
  if (!normalized.startsWith("---\n")) return normalized;
  const end = normalized.indexOf("\n---", 4);
  if (end === -1) return normalized;
  return normalized.slice(end + 4).replace(/^\n+/, "");
}

function scalar(fields: Frontmatter, key: string): string | undefined {
  const value = fields[key];
  return typeof value === "string" ? value : undefined;
}

async function bundledFiles(directory: string): Promise<string[]> {
  const files: string[] = [];
  const add = (relative: string): void => {
    if (files.length < MAX_FILES_PER_SKILL) files.push(relative);
  };
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return files;
  }
  const near = (left: { name: string }, right: { name: string }): number => left.name.localeCompare(right.name);
  for (const entry of [...entries].sort(near)) {
    if (files.length >= MAX_FILES_PER_SKILL) break;
    if (entry.name.startsWith(".")) continue;
    if (entry.isFile()) {
      if (entry.name !== "SKILL.md") add(entry.name);
      continue;
    }
    if (!entry.isDirectory()) continue;
    let children;
    try {
      children = await readdir(join(directory, entry.name), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const child of [...children].sort(near)) {
      if (child.isFile() && !child.name.startsWith(".")) add(`${entry.name}/${child.name}`);
    }
  }
  return files;
}

async function readHead(path: string): Promise<string> {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, HEAD_BYTES, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

export class SkillIndex {
  readonly #root: string;
  readonly #options: SkillIndexOptions;
  #summaries: readonly SkillSummary[];

  private constructor(root: string, summaries: readonly SkillSummary[], options: SkillIndexOptions = {}) {
    this.#root = root;
    this.#summaries = summaries;
    this.#options = options;
  }

  get root(): string {
    return this.#root;
  }

  static async scan(root: string, options: SkillIndexOptions = {}): Promise<SkillIndex> {
    const log = options.log ?? (() => undefined);
    const limit = Math.max(1, Math.min(options.maxSkills ?? MAX_SKILLS, 200));
    let entries;
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      return new SkillIndex(root, [], options);
    }
    const summaries: SkillSummary[] = [];
    const seen = new Set<string>();
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (summaries.length >= limit) break;
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const directory = entry.name;
      if (directory.length > MAX_NAME_CHARS || !NAME_SHAPE.test(directory) || seen.has(directory)) continue;
      const path = join(root, entry.name, "SKILL.md");
      let head: string;
      try {
        head = await readHead(path);
      } catch {
        continue;
      }
      const fields = parseFrontmatter(head);
      if (fields === undefined) {
        log(`skill skipped: dir=${entry.name} code=SKILL_NO_FRONTMATTER`);
        continue;
      }
      const declared = (scalar(fields, "name") ?? directory).trim().toLowerCase();
      if (declared.length > MAX_NAME_CHARS || !NAME_SHAPE.test(declared)) {
        log(`skill skipped: dir=${entry.name} code=SKILL_BAD_NAME`);
        continue;
      }
      if (declared !== directory) {
        log(`skill skipped: dir=${entry.name} code=SKILL_NAME_MISMATCH`);
        continue;
      }
      if (seen.has(declared)) {
        log(`skill skipped: dir=${entry.name} code=SKILL_DUPLICATE`);
        continue;
      }
      const description = collapse(scalar(fields, "description") ?? "");
      if (description === "") {
        log(`skill skipped: dir=${entry.name} code=SKILL_NO_DESCRIPTION`);
        continue;
      }
      seen.add(declared);
      summaries.push({
        name: declared,
        description: description.length > MAX_DESCRIPTION_CHARS
          ? `${description.slice(0, MAX_DESCRIPTION_CHARS - 1)}…`
          : description,
      });
    }
    return new SkillIndex(root, summaries, options);
  }

  summaries(): readonly SkillSummary[] {
    return this.#summaries;
  }

  async reload(): Promise<readonly SkillSummary[]> {
    this.#summaries = (await SkillIndex.scan(this.#root, this.#options)).summaries();
    return this.#summaries;
  }

  async items(): Promise<SkillDetail[]> {
    return await Promise.all(this.#summaries.map(async (summary) => ({
      ...summary,
      files: await bundledFiles(join(this.#root, summary.name)),
      updatedAt: await mtime(join(this.#root, summary.name, "SKILL.md")),
    })));
  }

  async remove(rawName: string): Promise<void> {
    const name = rawName.trim().toLowerCase();
    if (!NAME_SHAPE.test(name)) throw new SkillError("SKILL_NOT_FOUND", "no skill has that name");
    if (!this.#summaries.some((skill) => skill.name === name)) {
      throw new SkillError("SKILL_NOT_FOUND", "no skill has that name");
    }
    const directory = join(this.#root, name);
    const rootResolved = await realpath(this.#root).catch(() => this.#root);
    const resolved = await realpath(directory).catch(() => {
      throw new SkillError("SKILL_NOT_FOUND", "no skill has that name");
    });
    if (resolved !== join(rootResolved, name) && !resolved.startsWith(`${rootResolved}${sep}`)) {
      throw new SkillError("SKILL_UNREADABLE", "the skill directory resolves outside the skills root");
    }
    await rm(resolved, { recursive: true, force: true });
    await this.reload();
  }

  has(name: string): boolean {
    return this.#summaries.some((skill) => skill.name === name.trim().toLowerCase());
  }

  promptSection(): string {
    if (this.#summaries.length === 0) return "";
    const lines = this.#summaries.map((skill) => `- ${skill.name}: ${skill.description}`);
    return `Skills: reusable procedures are installed on this host. Only this index is in context — a procedure's body is not loaded until you ask for it. When a task matches a description below, call skill_load with that name and follow the steps; never invent a procedure from its name or assume it says what you expect.\n${lines.join("\n")}`;
  }

  async load(rawName: string): Promise<LoadedSkill> {
    const name = rawName.trim().toLowerCase();
    if (!NAME_SHAPE.test(name)) throw new SkillError("SKILL_NOT_FOUND", "no skill has that name");
    const summary = this.#summaries.find((skill) => skill.name === name);
    if (summary === undefined) throw new SkillError("SKILL_NOT_FOUND", "no skill has that name");
    const directory = join(this.#root, name);
    const path = join(directory, "SKILL.md");
    let resolved: string;
    try {
      resolved = await realpath(path);
    } catch {
      throw new SkillError("SKILL_UNREADABLE", "the skill file is no longer readable");
    }
    const rootResolved = await realpath(this.#root).catch(() => this.#root);
    if (resolved !== rootResolved && !resolved.startsWith(`${rootResolved}${sep}`)) {
      throw new SkillError("SKILL_UNREADABLE", "the skill file resolves outside the skills directory");
    }
    const info = await stat(resolved);
    if (info.size > MAX_FILE_BYTES) throw new SkillError("SKILL_TOO_LARGE", "the skill file is too large to load");
    const text = await readFile(resolved, "utf8");
    const body = stripFrontmatter(text);
    const truncated = body.length > MAX_BODY_CHARS;
    const files = await bundledFiles(directory);
    return {
      ...summary,
      body: truncated ? `${body.slice(0, MAX_BODY_CHARS)}\n\n[skill truncated at ${MAX_BODY_CHARS} characters]` : body,
      files,
      updatedAt: info.mtime.toISOString(),
    };
  }
}

async function mtime(path: string): Promise<string | null> {
  try {
    return (await stat(path)).mtime.toISOString();
  } catch {
    return null;
  }
}

function asText(text: string, details: Record<string, string | number | boolean>): ToolExecutionResult {
  return { output: [{ type: "text", text }], details };
}

export function createSkillsExtension(index: SkillIndex): Extension {
  const list = defineTool({
    name: "skill_list",
    description: "List the installed skills by name and one-line description. Bodies are not included; load one with skill_load when it matches the task.",
    parameters: obj({}),
    replay: "safe",
    execute: async () => {
      const skills = index.summaries();
      if (skills.length === 0) return asText("No skills are installed.", { count: 0 });
      return asText(skills.map((skill) => `${skill.name} — ${skill.description}`).join("\n"), { count: skills.length });
    },
  });
  const load = defineTool({
    name: "skill_load",
    description: "Load one skill's procedure into the conversation by name. Use the exact name from the skill index; the host reads the file and returns its body plus the names of any files it references.",
    parameters: obj({
      name: str({ minLength: 1, maxLength: MAX_NAME_CHARS, description: "Skill name exactly as listed by the skill index" }),
    }),
    replay: "unsafe",
    execute: async (args) => {
      try {
        const skill = await index.load(args.name);
        const files = skill.files.length === 0
          ? ""
          : `\n\nFiles in this skill's directory (read them yourself if the procedure refers to one):\n${skill.files.map((file) => `- ${file}`).join("\n")}`;
        return asText(`Skill ${skill.name}: ${skill.description}\n\n${skill.body}${files}`, {
          name: skill.name,
          chars: skill.body.length,
          files: skill.files.length,
        });
      } catch (error) {
        const code = error instanceof SkillError ? error.code : "SKILL_UNREADABLE";
        return {
          isError: true,
          output: [{ type: "text", text: `Skill unavailable (${code}). Use skill_list to see what is installed.` }],
          details: { code },
          diagnostics: [{ severity: "error", code, message: "the skill could not be loaded" }],
        };
      }
    },
  });
  return defineExtension({
    name: "skills",
    tools: [list, load],
    sections: [{
      key: "skills",
      render: () => {
        const text = typeof index.promptSection === "function"
          ? index.promptSection()
          : "";
        return text === "" ? undefined : text;
      },
    }],
  });
}
