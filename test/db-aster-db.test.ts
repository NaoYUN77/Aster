import assert from "node:assert/strict";
import { closeSync, existsSync, openSync, statSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as yieldMacro } from "node:timers/promises";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openAgent } from "../src/agent.js";
import { readConfig } from "../src/config.js";
import {
  applyMigrations,
  ASTER_DB_FILE,
  AsterDb,
  AsterDbError,
  assertDatabaseFilesPrivate,
  asterDbPath,
  CORE_MIGRATIONS,
  MIGRATIONS_TABLE,
  openAsterDb,
  PI_DURABLE_TABLES,
  validateMigrations,
  type AsterMigration,
} from "../src/db/index.js";

async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "aster-db-"));
  try { await run(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

const mode = (path: string) => statSync(path).mode & 0o777;

test("aster.db, -wal and -shm are created owner-only (0600)", async () => {
  await withDir(async (dir) => {
    const db = await openAsterDb(dir);
    try {
      await db.setMeta("probe", "1");
      const path = asterDbPath(dir);
      assert.equal(path, join(dir, ASTER_DB_FILE));
      for (const file of [path, `${path}-wal`, `${path}-shm`]) {
        assert.ok(existsSync(file), `${file} exists while open`);
        assert.equal(mode(file), 0o600, `${file} is 0600`);
      }
      assert.doesNotThrow(() => assertDatabaseFilesPrivate(path));
    } finally {
      await db.close();
    }
  });
});

test("an existing 0644 aster.db is tightened to 0600 on open", async () => {
  await withDir(async (dir) => {
    const path = asterDbPath(dir);
    closeSync(openSync(path, "w", 0o644));
    assert.equal(mode(path), 0o644);
    assert.throws(() => assertDatabaseFilesPrivate(path), (error: unknown) =>
      error instanceof AsterDbError && error.code === "ASTER_DB_PERMISSIONS");
    const db = await AsterDb.open(path);
    try {
      assert.equal(mode(path), 0o600);
    } finally {
      await db.close();
    }
  });
});

test("connection runs WAL with foreign keys and a busy timeout", async () => {
  await withDir(async (dir) => {
    const db = await openAsterDb(dir);
    try {
      assert.equal((await db.get<{ journal_mode: string }>("PRAGMA journal_mode"))?.journal_mode, "wal");
      assert.equal((await db.get<{ foreign_keys: number }>("PRAGMA foreign_keys"))?.foreign_keys, 1);
      assert.equal((await db.get<{ timeout: number }>("PRAGMA busy_timeout"))?.timeout, 5000);
    } finally {
      await db.close();
    }
  });
});

test("close checkpoints the WAL so a stopped instance leaves no pending WAL", async () => {
  await withDir(async (dir) => {
    const db = await openAsterDb(dir);
    for (let i = 0; i < 50; i++) await db.setMeta(`k${i}`, "v".repeat(500));
    await db.close();
    const wal = `${asterDbPath(dir)}-wal`;
    assert.ok(!existsSync(wal) || statSync(wal).size === 0, "WAL is empty or gone after close");
    await assert.rejects(db.get("SELECT 1"), (error: unknown) => error instanceof AsterDbError && error.code === "ASTER_DB_CLOSED");
    await db.close(); // idempotent
  });
});

test("core migrations create meta/settings/oauth tables and are idempotent", async () => {
  await withDir(async (dir) => {
    const first = await openAsterDb(dir, { now: () => 42 });
    assert.deepEqual(first.migrations.applied, CORE_MIGRATIONS.map(({ id }) => id));
    const tables = (await first.all<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")).map(({ name }) => name);
    for (const name of [MIGRATIONS_TABLE, "aster_meta", "settings", "oauth_state"]) assert.ok(tables.includes(name), name);
    assert.deepEqual((await first.all(`SELECT id, module, applied_at FROM ${MIGRATIONS_TABLE}`)).map((row) => ({ ...row })),
      [{ id: "core/001-meta-settings-oauth", module: "core", applied_at: 42 }]);
    await first.run("INSERT INTO settings (key, value_json, secret, updated_at) VALUES ('pairing', '{}', 1, 1)");
    await first.close();
    const second = await openAsterDb(dir);
    try {
      assert.deepEqual(second.migrations.applied, []);
      assert.deepEqual(second.migrations.skipped, CORE_MIGRATIONS.map(({ id }) => id));
      assert.equal((await second.get<{ secret: number }>("SELECT secret FROM settings WHERE key = 'pairing'"))?.secret, 1);
      await assert.rejects(second.run("INSERT INTO settings (key, value_json, secret, updated_at) VALUES ('x', '{}', 2, 1)"), /CHECK/);
    } finally {
      await second.close();
    }
  });
});

test("module migrations apply in order, once, and a failing step rolls back entirely", async () => {
  await withDir(async (dir) => {
    const calls: string[] = [];
    const ok: AsterMigration = { id: "probe/001-create", up: async (tx) => { calls.push("001"); await tx.exec("CREATE TABLE probe_items (id INTEGER PRIMARY KEY)"); } };
    const broken: AsterMigration = {
      id: "probe/002-broken",
      up: async (tx) => {
        calls.push("002");
        await tx.exec("CREATE TABLE probe_half (id INTEGER)");
        await tx.exec("THIS IS NOT SQL");
      },
    };
    await assert.rejects(openAsterDb(dir, { migrations: [ok, broken] }), (error: unknown) =>
      error instanceof AsterDbError && error.code === "ASTER_DB_MIGRATION_FAILED" && error.message.includes("probe/002-broken"));
    const fixed: AsterMigration = { id: "probe/002-broken", up: async (tx) => { calls.push("002-fixed"); await tx.exec("CREATE TABLE probe_half (id INTEGER)"); } };
    const db = await openAsterDb(dir, { migrations: [ok, fixed] });
    try {
      assert.deepEqual(calls, ["001", "002", "002-fixed"], "001 is not re-run; 002 left nothing behind and runs again");
      assert.deepEqual(db.migrations.applied, ["probe/002-broken"]);
      assert.ok(await db.get("SELECT 1 AS x FROM sqlite_schema WHERE name = 'probe_half'"));
    } finally {
      await db.close();
    }
  });
});

test("a database written by a newer build (unknown migration ids) is refused", async () => {
  await withDir(async (dir) => {
    const newer: AsterMigration = { id: "future/001-thing", up: async (tx) => { await tx.exec("CREATE TABLE future_thing (id INTEGER)"); } };
    await (await openAsterDb(dir, { migrations: [newer] })).close();
    await assert.rejects(openAsterDb(dir), (error: unknown) =>
      error instanceof AsterDbError && error.code === "ASTER_DB_NEWER_THAN_APP" && error.message.includes("future/001-thing"));
  });
});

test("migration ids are validated: shape, duplicates, per-module order", () => {
  const up = async () => {};
  assert.throws(() => validateMigrations([{ id: "Bad Id", up }]), /must look like/);
  assert.throws(() => validateMigrations([{ id: "a/001-x", up }, { id: "a/001-x", up }]), /registered twice/);
  assert.throws(() => validateMigrations([{ id: "a/002-x", up }, { id: "a/001-y", up }]), /must come after/);
  assert.doesNotThrow(() => validateMigrations([{ id: "a/001-x", up }, { id: "b/001-x", up }, { id: "a/002-y", up }]));
});

test("core migrations never create pi-durable's reserved table names", async () => {
  await withDir(async (dir) => {
    const db = await openAsterDb(dir);
    try {
      const names = (await db.all<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'table'")).map(({ name }) => name);
      for (const reserved of PI_DURABLE_TABLES) assert.ok(!names.includes(reserved), reserved);
    } finally {
      await db.close();
    }
  });
});

test("applyMigrations works on any chord SqliteDatabase (used by the future importer)", async () => {
  await withDir(async (dir) => {
    const db = await openAsterDb(dir);
    try {
      const report = await applyMigrations(db.database, CORE_MIGRATIONS);
      assert.deepEqual(report.applied, []);
    } finally {
      await db.close();
    }
  });
});

test("pi-durable Harness and Aster writes share one aster.db without SQLITE_BUSY or stalls", async () => {
  await withDir(async (dir) => {
    const turns = 8;
    const faux = fauxProvider({ provider: "openai" });
    const models = createModels();
    models.setProvider(faux.provider);
    const responses = [];
    for (let i = 0; i < turns; i++) {
      responses.push(fauxAssistantMessage([fauxToolCall("current_time", {})], { stopReason: "toolUse" }));
      responses.push(fauxAssistantMessage(`turn ${i} done`));
    }
    faux.setResponses(responses);
    const db = await openAsterDb(dir, {
      migrations: [{ id: "probe/001-items", up: async (tx) => { await tx.exec("CREATE TABLE probe_items (id INTEGER PRIMARY KEY, at INTEGER NOT NULL)"); } }],
    });
    const storage = await db.openDurableStorage();
    await assert.rejects(db.openDurableStorage(), (error: unknown) => error instanceof AsterDbError && error.code === "ASTER_DB_DURABLE_OPEN");
    const config = readConfig({ WEB_OWNER_ID: "1", MODEL_PROVIDER: "openai", MODEL_ID: "faux-1", OPENAI_API_KEY: "offline-test", DATA_DIR: dir, MEMORY_FS_ENABLED: "0" });
    const app = await openAgent(config, models, storage);
    let done = false;
    let writes = 0;
    let slowest = 0;
    try {
      const writer = (async () => {
        let i = 0;
        // Adversarial interleaving: yield one microtask between writes, the case that stalls a
        // second synchronous connection for the whole busy timeout.
        while (!done) {
          await Promise.resolve();
          if (++i % 100 === 0) await yieldMacro();
          const started = performance.now();
          const row = await db.get<{ id: number }>("INSERT INTO probe_items (at) VALUES (?) RETURNING id", Date.now());
          slowest = Math.max(slowest, performance.now() - started);
          assert.ok(row && row.id > 0);
          writes++;
        }
      })();
      for (let i = 0; i < turns; i++) {
        const reply = await app.reply({ requestId: `db:${i}`, conversationId: "db", senderId: "1", text: `turn ${i}` }, new AbortController().signal);
        assert.equal(reply, `turn ${i} done`);
      }
      done = true;
      await writer;
    } finally {
      done = true;
      await app.close();
    }
    assert.ok(writes > 0);
    assert.ok(slowest < 1_000, `slowest shared write took ${slowest.toFixed(1)} ms`);
    // pi-durable's tables live unprefixed in the same file, next to Aster's.
    const names = (await db.all<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'table'")).map(({ name }) => name);
    for (const name of ["entries", "tasks", "durable_metadata", "probe_items", "settings"]) assert.ok(names.includes(name), name);
    // Closing the durable storage left the shared connection usable; AsterDb owns the close.
    assert.equal((await db.get<{ n: number }>("SELECT count(*) AS n FROM probe_items"))?.n, writes);
    await db.close();
    assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith(".sqlite")), [], "no legacy *.sqlite file was created");
  });
});
