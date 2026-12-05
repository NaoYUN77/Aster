import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const IGNORED_DIRS = new Set([".git", "node_modules", "dist", "build", "target", "coverage", ".gradle"]);

function walkFiles(dir: string, ext: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, ext));
    else if (entry.name.endsWith(ext)) out.push(full);
  }
  return out;
}

test("package.json pins exact direct dependency versions (no ^ or ~)", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  for (const group of [pkg.dependencies ?? {}, pkg.devDependencies ?? {}]) {
    for (const [name, version] of Object.entries(group)) {
      assert.doesNotMatch(version, /^[\^~]/, `dependency ${name} must be pinned exact, got ${version}`);
    }
  }
});

test(".node-version matches package.json engines.node floor", () => {
  const nodeVersion = readFileSync(join(ROOT, ".node-version"), "utf8").trim();
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    engines?: { node?: string };
  };
  assert.ok(pkg.engines?.node?.includes(nodeVersion), `engines.node (${pkg.engines?.node}) should match .node-version (${nodeVersion})`);
});

test("web/http is the sole entry: no legacy Telegram/Slack entry adapters exist", () => {
  const srcFiles = walkFiles(join(ROOT, "src"), ".ts").map((p) => p.replace(/\\/g, "/"));
  for (const file of srcFiles) {
    assert.doesNotMatch(file, /\/src\/(telegram|slack)(-adapter)?\.ts$/i, `legacy adapter should not exist: ${file}`);
  }
  const mainTs = readFileSync(join(ROOT, "src", "main.ts"), "utf8");
  assert.match(mainTs, /\.\/http\//, "src/main.ts must boot the web/http adapter");
});

test("android-native Kotlin main sources contain zero unsafe !! operators and zero WebView imports", () => {
  const ktFiles = walkFiles(join(ROOT, "android-native", "app", "src", "main", "java"), ".kt");
  assert.ok(ktFiles.length > 0, "expected Kotlin sources in android-native");
  for (const file of ktFiles) {
    const content = readFileSync(file, "utf8");
    const nonCommentLines = content
      .split(/\r?\n/)
      .filter((line) => !line.trim().startsWith("//") && !line.trim().startsWith("*"));
    const joined = nonCommentLines.join("\n");
    assert.doesNotMatch(joined, /!!/, `unsafe !! operator found in ${file}`);
    assert.doesNotMatch(content, /import\s+android\.webkit\.WebView\b/, `WebView import forbidden in native Android: ${file}`);
  }
});

test("all evals/cases JSON files are valid and declare required fields", () => {
  const caseFiles = walkFiles(join(ROOT, "evals", "cases"), ".json");
  assert.ok(caseFiles.length >= 18, `expected >= 18 eval case files, got ${caseFiles.length}`);
  for (const file of caseFiles) {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as {
      id?: string;
      suite?: string;
      input?: { prompt?: string };
      expect?: Record<string, unknown>;
    };
    assert.ok(typeof parsed.id === "string" && parsed.id.length > 0, `missing id in ${file}`);
    assert.ok(typeof parsed.suite === "string" && parsed.suite.length > 0, `missing suite in ${file}`);
    assert.ok(typeof parsed.input?.prompt === "string" && parsed.input.prompt.length > 0, `missing input.prompt in ${file}`);
    assert.ok(parsed.expect && typeof parsed.expect === "object", `missing expect in ${file}`);
  }
});

test("code-as-intent doc hygiene: only root README.md and README.zh-CN.md exist (no docs/ or stray .md prose)", () => {
  assert.equal(existsSync(join(ROOT, "docs")), false, "docs/ directory should not exist in the code repository; human docs belong in NaoYUN77/piko-docs");
  assert.equal(existsSync(join(ROOT, "api", "three-client-v1.openapi.yaml")), true, "OpenAPI contract must live at api/three-client-v1.openapi.yaml");

  const allowed = new Set(["README.md", "README.zh-CN.md"]);
  const found = walkFiles(ROOT, ".md")
    .map((abs) => relative(ROOT, abs).replace(/\\/g, "/"))
    .sort();

  const unexpected = found.filter((p) => !allowed.has(p));
  assert.deepEqual(
    unexpected,
    [],
    `unexpected markdown files in code repo (express intent in code/tests or move human docs to NaoYUN77/piko-docs): ${unexpected.join(", ")}`,
  );
  for (const required of allowed) {
    assert.ok(found.includes(required), `missing required root file: ${required}`);
  }
});

test("root README relative links all resolve to existing files in the repository", () => {
  const linkRe = /\]\(([^)#]+)(?:#[^)]*)?\)/g;
  for (const readme of ["README.md", "README.zh-CN.md"]) {
    const text = readFileSync(join(ROOT, readme), "utf8");
    for (const match of text.matchAll(linkRe)) {
      const target = (match[1] ?? "").trim();
      if (!target || /^https?:\/\//i.test(target) || target.startsWith("mailto:")) continue;
      const resolved = resolve(ROOT, target);
      assert.ok(existsSync(resolved), `broken relative link in ${readme}: ${target}`);
    }
  }
});
