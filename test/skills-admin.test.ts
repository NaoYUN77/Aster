import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SkillError, SkillIndex } from "../src/skills.js";

async function writeSkill(root: string, name: string, description: string, files: Record<string, string> = {}) {
  const directory = join(root, name);
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nBody of ${name}.\n`,
  );
  for (const [file, content] of Object.entries(files)) {
    await writeFile(join(directory, file), content);
  }
}

test("a missing root scans to an empty index", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aster-skills-"));
  try {
    const index = await SkillIndex.scan(join(directory, "not-there"));
    assert.deepEqual(await index.items(), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("items lists skills with files and timestamps; load returns the body", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aster-skills-"));
  try {
    await writeSkill(directory, "demo-skill", "Demo procedure", { "helper.txt": "aux" });
    const index = await SkillIndex.scan(directory);
    const items = await index.items();
    assert.equal(items.length, 1);
    assert.equal(items[0]?.name, "demo-skill");
    assert.equal(items[0]?.description, "Demo procedure");
    assert.deepEqual(items[0]?.files, ["helper.txt"]); // attachments only; SKILL.md itself is excluded
    assert.ok(items[0]?.updatedAt !== null);

    const detail = await index.load("demo-skill");
    assert.match(detail.body, /Body of demo-skill/);
    assert.equal(detail.body.includes("description:"), false); // frontmatter stripped
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("reload picks up a skill deployed after the first scan", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aster-skills-"));
  try {
    const index = await SkillIndex.scan(directory);
    assert.equal((await index.items()).length, 0);

    await writeSkill(directory, "late-skill", "Added later");
    const summaries = await index.reload();
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0]?.name, "late-skill");
    assert.equal((await index.items()).length, 1);
    assert.match(index.promptSection(), /late-skill/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("remove deletes the directory, refreshes the index and confines names", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aster-skills-"));
  try {
    await writeSkill(directory, "doomed", "Will be removed");
    const index = await SkillIndex.scan(directory);
    await index.remove("doomed");
    await assert.rejects(stat(join(directory, "doomed")), (error) => (error as NodeJS.ErrnoException).code === "ENOENT");
    assert.equal((await index.items()).length, 0);

    await assert.rejects(index.remove("doomed"), (error) => error instanceof SkillError && error.code === "SKILL_NOT_FOUND");
    await assert.rejects(index.remove("../outside"), (error) => error instanceof SkillError && error.code === "SKILL_NOT_FOUND");
    await assert.rejects(index.remove("bad name"), (error) => error instanceof SkillError && error.code === "SKILL_NOT_FOUND");
    await assert.rejects(index.remove(""), (error) => error instanceof SkillError && error.code === "SKILL_NOT_FOUND");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("scan skips directories that are not skills and bad names", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aster-skills-"));
  try {
    await writeSkill(directory, "good-one", "Fine");
    await mkdir(join(directory, "Not A Skill"), { recursive: true });
    await mkdir(join(directory, "empty-dir"), { recursive: true }); // no SKILL.md
    const index = await SkillIndex.scan(directory);
    const items = await index.items();
    assert.deepEqual(items.map((item) => item.name), ["good-one"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
