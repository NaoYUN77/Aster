/**
 * WS-4 / AC-19 ~ AC-22 零泄露安全盲注 Vault 回归。
 *
 * 被测对象（WS-1 实现，按锁定签名编写）：src/secrets/injection-vault.ts
 *   SecretInjectionVault — 句柄不透明化、域名/用途绑定、scrub、临时/持久化、TTL、吊销。
 *
 * 覆盖口径：
 *   AC-19  返回值/元数据/视图绝不含明文，仅 {{secret:<id>:<key>}} 句柄；
 *   AC-20  域名绑定（含 evil-example.com 仿冒后缀拒绝）与 usage 域校验；
 *   AC-21  scrubSecrets 明文/URL-encoded/base64 变体清洗；
 *   AC-22  默认临时、可选 AES-256-GCM 加密持久化、跨实例恢复、即时吊销。
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SecretInjectionVault } from "../src/secrets/injection-vault.js";
import type {
  SavedSecretMetadata,
  SecretFieldSpec,
} from "../src/secrets/types.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const LOGIN_FIELDS: readonly SecretFieldSpec[] = [
  { key: "username", label: "用户名", secret: false },
  { key: "password", label: "密码", secret: true },
];

const SECRET_VALUES = {
  username: "alice.wang",
  password: "p@ss w0rd!-9",
} as const;

const HANDLE = /^\{\{secret:(sec_[A-Za-z0-9_-]+):([a-zA-Z0-9_.-]+)\}\}$/;

type InjectionOutcome = {
  status: string;
  secretId?: string;
  handles?: Record<string, string>;
};

/** createInjectionRequest 返回 {request, outcome}；outcome 始终 await 化兜底防泄漏。 */
async function createAndSubmit(
  vault: SecretInjectionVault,
  options: {
    targetDomains?: readonly string[];
    usage?: "browser" | "http" | "both";
    fields?: readonly SecretFieldSpec[];
    persist?: boolean;
    allowPersist?: boolean;
  } = {},
) {
  const { request, outcome } = vault.createInjectionRequest({
    purpose: "登录 Example 平台",
    targetDomains: [...(options.targetDomains ?? ["example.com"])],
    usage: options.usage ?? "browser",
    fields: [...(options.fields ?? LOGIN_FIELDS)],
    requestedBy: "subagent:sub_1",
    ...(options.allowPersist === undefined ? {} : { allowPersist: options.allowPersist }),
  });
  const settled = outcome as Promise<InjectionOutcome>;
  const meta = (await Promise.resolve(
    vault.submit(request.id, {
      values: { ...SECRET_VALUES },
      ...(options.persist === undefined ? {} : { persist: options.persist }),
    }),
  )) as SavedSecretMetadata;
  const result = await settled;
  return { request, meta, result };
}

/** 同步或异步抛错统一断言 err.code。 */
async function expectErrorCode(run: () => unknown, code: string): Promise<void> {
  try {
    await run();
  } catch (error) {
    assert.equal(
      (error as { code?: string }).code,
      code,
      `expected error.code === ${JSON.stringify(code)}, got ${String(error)}`,
    );
    return;
  }
  assert.fail(`expected error with code ${JSON.stringify(code)}, but nothing was thrown`);
}

async function expectErrorCodeMatching(run: () => unknown, pattern: RegExp): Promise<void> {
  try {
    await run();
  } catch (error) {
    assert.match(
      String((error as { code?: string }).code ?? (error as Error).message),
      pattern,
      `expected coded error matching ${pattern}, got ${String(error)}`,
    );
    return;
  }
  assert.fail(`expected error matching ${pattern}, but nothing was thrown`);
}

function assertNoPlaintext(payload: unknown, label: string): void {
  const serialized = JSON.stringify(payload);
  for (const value of Object.values(SECRET_VALUES)) {
    assert.ok(
      !serialized.includes(value),
      `${label} must never contain plaintext value ${JSON.stringify(value)}`,
    );
  }
}

/* ------------------------------------------------------------------ */
/* AC-19：句柄不透明化与零明文                                         */
/* ------------------------------------------------------------------ */

test("AC-19: submit yields opaque {{secret:...}} handles and no surface ever carries plaintext", async () => {
  const vault = new SecretInjectionVault({ dataDir: null });
  try {
    const { request, meta, result } = await createAndSubmit(vault);

    assert.equal(result.status, "submitted");
    assert.ok(typeof result.secretId === "string" && result.secretId.startsWith("sec_"));

    // 每个字段都拿到形态锁定的不透明句柄 {{secret:sec_*:<key>}}（含非密字段）。
    assert.ok(result.handles, "outcome must carry handles per field key");
    for (const field of LOGIN_FIELDS) {
      const handle = result.handles[field.key];
      assert.ok(handle, `missing handle for field ${field.key}`);
      assert.match(handle, HANDLE, `handle for ${field.key} has the locked shape`);
      assert.ok(handle.includes(`:${field.key}}`), "handle embeds the field key");
    }

    // 元数据/视图/结果体：JSON 化后绝不含任何明文。
    assertNoPlaintext(result, "injection outcome");
    assertNoPlaintext(meta, "SavedSecretMetadata");
    assertNoPlaintext(request, "request view");
    assertNoPlaintext(vault.listMetadata(), "listMetadata()");
    assertNoPlaintext(meta.fieldKeys, "metadata fieldKeys");

    // pendingRequests 视图在结算前也只携带元数据（新建第二个请求验证）。
    const { request: pendingView, outcome: pendingOutcome } = vault.createInjectionRequest({
      purpose: "补充凭据",
      targetDomains: ["example.com"],
      usage: "browser",
      fields: [...LOGIN_FIELDS],
      requestedBy: "subagent:sub_1",
    });
    pendingOutcome.catch(() => {});
    const pendingList = vault.pendingRequests();
    assert.equal(pendingList.length, 1);
    assert.equal(pendingList[0]!.id, pendingView.id);
    assertNoPlaintext(pendingList, "pendingRequests()");
    vault.cancel(pendingView.id, { reason: "cancelled" });
    await pendingOutcome;
  } finally {
    vault.shutdown();
  }
});

/* ------------------------------------------------------------------ */
/* AC-20：域名绑定与用途域校验                                          */
/* ------------------------------------------------------------------ */

test("AC-20: resolveHandlesInText resolves only on allowlisted hosts and matching usage scope", async () => {
  const vault = new SecretInjectionVault({ dataDir: null });
  try {
    const { result } = await createAndSubmit(vault);
    const handles = result.handles!;
    const id = result.secretId!;
    const text = `user=${handles.username} pass=${handles.password}`;

    // 允许：精确域与合法子域。
    for (const host of ["example.com", "www.example.com", "a.b.example.com"]) {
      const resolved = await vault.resolveHandlesInText(text, { targetHost: host, usage: "browser" });
      assert.equal(resolved.containsSecret, true, host);
      assert.equal(resolved.resolved.includes(SECRET_VALUES.username), true);
      assert.equal(resolved.resolved.includes(SECRET_VALUES.password), true);
      assert.ok(!resolved.resolved.includes("{{secret:"), "handles are fully substituted");
      assert.deepEqual(
        [...(resolved.matchedSecretValues as readonly string[])].sort(),
        [...Object.values(SECRET_VALUES)].sort(),
      );
    }

    // 拒绝：仿冒后缀/前缀与前缀粘连全部域名不匹配。
    for (const host of ["evil-example.com", "example.com.evil.com", "notexample.com", "other.com"]) {
      await expectErrorCode(
        () => vault.resolveHandlesInText(text, { targetHost: host, usage: "browser" }),
        "SECRET_DOMAIN_MISMATCH",
      );
    }

    // 拒绝：browser 用途的凭据不得用于 http 上下文。
    await expectErrorCode(
      () => vault.resolveHandlesInText(text, { targetHost: "example.com", usage: "http" }),
      "SECRET_USAGE_MISMATCH",
    );

    // 拒绝：未知句柄。
    await expectErrorCode(
      () =>
        vault.resolveHandlesInText("x={{secret:sec_nonexistent:password}}", {
          targetHost: "example.com",
          usage: "browser",
        }),
      "SECRET_NOT_FOUND",
    );
    await expectErrorCode(
      () =>
        vault.resolveHandlesInText(`x={{secret:${id}:missing_field}}`, {
          targetHost: "example.com",
          usage: "browser",
        }),
      "SECRET_NOT_FOUND",
    );
  } finally {
    vault.shutdown();
  }
});

test("AC-20: http-scoped and both-scoped secrets honour the usage matrix", async () => {
  const vault = new SecretInjectionVault({ dataDir: null });
  try {
    const httpOnly = await createAndSubmit(vault, {
      usage: "http",
      targetDomains: ["api.example.com"],
    });
    const both = await createAndSubmit(vault, {
      usage: "both",
      targetDomains: ["example.com"],
    });

    const httpText = `Authorization: Bearer ${httpOnly.result.handles!.password}`;
    // http-only：http 上下文可解、browser 上下文拒绝。
    const ok = await vault.resolveHandlesInText(httpText, {
      targetHost: "api.example.com",
      usage: "http",
    });
    assert.equal(ok.containsSecret, true);
    await expectErrorCode(
      () => vault.resolveHandlesInText(httpText, { targetHost: "api.example.com", usage: "browser" }),
      "SECRET_USAGE_MISMATCH",
    );

    const bothText = `p=${both.result.handles!.password}`;
    for (const usage of ["browser", "http"] as const) {
      const resolved = await vault.resolveHandlesInText(bothText, {
        targetHost: "example.com",
        usage,
      });
      assert.equal(resolved.containsSecret, true);
    }

    // 同一 vault 内不同 targetDomains 的凭据互不串域；合法子域（api.example.com ∈ example.com）允许，跨站/仿冒后缀拒绝。
    await expectErrorCode(
      () => vault.resolveHandlesInText(httpText, { targetHost: "example.com", usage: "http" }),
      "SECRET_DOMAIN_MISMATCH",
    );
    const subOk = await vault.resolveHandlesInText(bothText, {
      targetHost: "api.example.com",
      usage: "browser",
    });
    assert.equal(subOk.containsSecret, true);
    await expectErrorCode(
      () => vault.resolveHandlesInText(bothText, { targetHost: "other.example.org", usage: "browser" }),
      "SECRET_DOMAIN_MISMATCH",
    );
  } finally {
    vault.shutdown();
  }
});

/* ------------------------------------------------------------------ */
/* AC-21：scrubSecrets 反清洗                                          */
/* ------------------------------------------------------------------ */

test("AC-21: scrubSecrets redacts plaintext, URL-encoded and base64 echoes (len >= 6)", async () => {
  const vault = new SecretInjectionVault({ dataDir: null });
  try {
    await createAndSubmit(vault);

    const echo = `upstream replied with token ${SECRET_VALUES.password} inside body`;
    const scrubbed = vault.scrubSecrets(echo);
    assert.equal(scrubbed.includes(SECRET_VALUES.password), false);
    assert.ok(scrubbed.includes("[REDACTED_SECRET]"));

    const encoded = encodeURIComponent(SECRET_VALUES.password);
    const withEncoded = `location=https://x/?replay=${encoded}`;
    assert.equal(vault.scrubSecrets(withEncoded).includes(encoded), false);

    const b64 = Buffer.from(SECRET_VALUES.password, "utf8").toString("base64");
    const withB64 = `echo ${b64} done`;
    assert.equal(vault.scrubSecrets(withB64).includes(b64), false);
    assert.ok(vault.scrubSecrets(withB64).includes("[REDACTED_SECRET]"));

    // 错误信息/日志文本同样过清洗；多个秘密一次清洗。
    const joined = `${SECRET_VALUES.username} :: ${SECRET_VALUES.password}`;
    const both = vault.scrubSecrets(joined);
    assert.equal(both.includes(SECRET_VALUES.username), false);
    assert.equal(both.includes(SECRET_VALUES.password), false);
  } finally {
    vault.shutdown();
  }
});

test("AC-21: short values (<6) are not scrubbed and extraValues are covered too", async () => {
  const vault = new SecretInjectionVault({ dataDir: null });
  try {
    const { request, outcome } = vault.createInjectionRequest({
      purpose: "短码",
      targetDomains: ["example.com"],
      usage: "browser",
      fields: [{ key: "pin", label: "PIN", secret: true }],
      requestedBy: "test",
    });
    await Promise.resolve(vault.submit(request.id, { values: { pin: "abc" } }));
    await (outcome as Promise<InjectionOutcome>);

    // len<6：编码形式绝不清洗（防误伤）；普通词必须幸存。
    // 注："abc" 是秘密明文本身、"YWJj" 是其 base64；明文是否一并清洗由实现决定。
    const ordinary = "pin abc def YWJj";
    const scrubbed = vault.scrubSecrets(ordinary);
    assert.ok(scrubbed.includes("YWJj"), "base64 form of a <6-char secret must not be scrubbed");
    assert.ok(scrubbed.includes("def"), "ordinary words must survive scrubbing");

    // extraValues 覆盖：就算值不在 vault 中（如一次性 token），也能按显式列表清洗。
    const extra = vault.scrubSecrets("leak tok_live_extra_secret here", ["tok_live_extra_secret"]);
    assert.equal(extra.includes("tok_live_extra_secret"), false);
    assert.ok(extra.includes("[REDACTED_SECRET]"));
  } finally {
    vault.shutdown();
  }
});

/* ------------------------------------------------------------------ */
/* AC-22：默认临时 + 可选加密持久化 + 吊销                              */
/* ------------------------------------------------------------------ */

test("AC-22: ephemeral secrets purge on cleanup and disappear from resolve/metadata", async () => {
  const vault = new SecretInjectionVault({ dataDir: null });
  try {
    const { result } = await createAndSubmit(vault);
    const handle = result.handles!.password;
    assert.equal(vault.listMetadata().length, 1);
    assert.equal(vault.listMetadata()[0]!.persisted, false);

    vault.purgeEphemeral();
    assert.equal(vault.listMetadata().length, 0);
    await expectErrorCode(
      () => vault.resolveHandlesInText(`p=${handle}`, { targetHost: "example.com", usage: "browser" }),
      "SECRET_NOT_FOUND",
    );
  } finally {
    vault.shutdown();
  }
});

test("AC-22: persist=true encrypts to disk, reloads in a fresh vault, and revoke wipes both stores", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aster-vault-"));
  try {
    const vault = new SecretInjectionVault({ dataDir: dir });
    const { result } = await createAndSubmit(vault, { persist: true, allowPersist: true });
    const secretId = result.secretId!;
    const handle = result.handles!.password;
    vault.shutdown();

    // 磁盘形态：dataDir/secrets/vault.enc.json + vault.key（AES-256-GCM）。
    const encPath = join(dir, "secrets", "vault.enc.json");
    const keyPath = join(dir, "secrets", "vault.key");
    const encStat = await stat(encPath);
    const keyStat = await stat(keyPath);
    assert.ok(encStat.isFile() && keyStat.isFile(), "encrypted vault + key files must exist");

    // POSIX 平台校验 0600；Windows 上跳过权限位断言。
    if (process.platform !== "win32") {
      assert.equal(encStat.mode & 0o777, 0o600, "vault.enc.json must be 0600");
      assert.equal(keyStat.mode & 0o777, 0o600, "vault.key must be 0600");
    }

    // 落盘内容绝不出现任何明文值（密文+密钥文件都要查）。
    const encBody = await readFile(encPath, "utf8");
    const keyBody = await readFile(keyPath, "utf8");
    for (const value of Object.values(SECRET_VALUES)) {
      assert.ok(!encBody.includes(value), "ciphertext file must not contain plaintext");
      assert.ok(!keyBody.includes(value), "key file must not contain plaintext");
    }

    // 新实例构造时自动加载：元数据恢复、句柄可解、domain 绑定仍生效。
    const reloaded = new SecretInjectionVault({ dataDir: dir });
    const listed = reloaded.listMetadata();
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.id, secretId);
    assert.equal(listed[0]!.persisted, true);
    assertNoPlaintext(listed, "reloaded listMetadata");

    const resolved = await reloaded.resolveHandlesInText(`p=${handle}`, {
      targetHost: "example.com",
      usage: "browser",
    });
    assert.equal(resolved.resolved.includes(SECRET_VALUES.password), true);
    await expectErrorCode(
      () => reloaded.resolveHandlesInText(`p=${handle}`, { targetHost: "evil-example.com", usage: "browser" }),
      "SECRET_DOMAIN_MISMATCH",
    );

    // revoke：内存+加密存储同步清除；全新实例也不再恢复。
    reloaded.revoke(secretId);
    assert.equal(reloaded.listMetadata().length, 0);
    await expectErrorCode(
      () => reloaded.resolveHandlesInText(`p=${handle}`, { targetHost: "example.com", usage: "browser" }),
      "SECRET_NOT_FOUND",
    );

    const afterRevoke = new SecretInjectionVault({ dataDir: dir });
    assert.equal(afterRevoke.listMetadata().length, 0, "revoked secret must not survive a reload");
    afterRevoke.shutdown();
    reloaded.shutdown();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("AC-22: purgeEphemeral keeps persisted secrets, listMetadata domain/usage filters work", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aster-vault-filters-"));
  try {
    const vault = new SecretInjectionVault({ dataDir: dir });
    await createAndSubmit(vault, { targetDomains: ["example.com"], usage: "browser" });
    await createAndSubmit(vault, {
      targetDomains: ["api.example.com"],
      usage: "http",
      persist: true,
      allowPersist: true,
    });

    assert.equal(vault.listMetadata().length, 2);
    vault.purgeEphemeral();
    const remaining = vault.listMetadata();
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0]!.persisted, true);
    assert.deepEqual([...remaining[0]!.targetDomains], ["api.example.com"]);

    // domain/usage 过滤语义：只列出对应该域/用途可用的元数据。
    assert.equal(vault.listMetadata({ domain: "api.example.com" }).length, 1);
    assert.equal(vault.listMetadata({ domain: "other.com" }).length, 0);
    assert.equal(vault.listMetadata({ usage: "http" }).length, 1);
    assert.equal(vault.listMetadata({ usage: "browser" }).length, 0);
    vault.shutdown();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("AC-22: getHandle returns the locked handle shape and revoke(id) invalidates it", async () => {
  const vault = new SecretInjectionVault({ dataDir: null });
  try {
    const { result } = await createAndSubmit(vault);
    const id = result.secretId!;
    const handle = vault.getHandle(id, "password") as unknown;
    assert.equal(handle, `{{secret:${id}:password}}`);

    vault.revoke(id);
    await expectErrorCode(
      () =>
        vault.resolveHandlesInText(`x={{secret:${id}:password}}`, {
          targetHost: "example.com",
          usage: "browser",
        }),
      "SECRET_NOT_FOUND",
    );
    assert.equal(vault.listMetadata().length, 0);
  } finally {
    vault.shutdown();
  }
});

/* ------------------------------------------------------------------ */
/* TTL / cancel / waitActive                                           */
/* ------------------------------------------------------------------ */

test("TTL: an unsubmitted request resolves its outcome as timeout and leaves the pending list", async () => {
  const vault = new SecretInjectionVault({ dataDir: null, requestTimeoutMs: 60 });
  try {
    const { request, outcome } = vault.createInjectionRequest({
      purpose: "会超时的请求",
      targetDomains: ["example.com"],
      usage: "browser",
      fields: [...LOGIN_FIELDS],
      requestedBy: "subagent:sub_1",
    });
    assert.equal(vault.pendingCount, 1);
    assert.ok(request.expiresAt > 0);

    const result = (await outcome) as InjectionOutcome;
    assert.equal(result.status, "timeout");
    assert.equal(vault.pendingCount, 0);
    assert.equal(vault.pendingRequests().length, 0);

    // 过期后再 submit：SECRET_REQUEST_EXPIRED（或按实现回收为 NOT_FOUND）。
    await expectErrorCodeMatching(
      () => vault.submit(request.id, { values: { ...SECRET_VALUES } }),
      /SECRET_REQUEST_(EXPIRED|NOT_FOUND)/,
    );
  } finally {
    vault.shutdown();
  }
});

test("per-request timeoutMs overrides the vault default", async () => {
  const vault = new SecretInjectionVault({ dataDir: null, requestTimeoutMs: 60_000 });
  try {
    const { outcome } = vault.createInjectionRequest({
      purpose: "短 TTL",
      targetDomains: ["example.com"],
      usage: "browser",
      fields: [...LOGIN_FIELDS],
      requestedBy: "test",
      timeoutMs: 50,
    });
    const result = (await outcome) as InjectionOutcome;
    assert.equal(result.status, "timeout");
  } finally {
    vault.shutdown();
  }
});

test("cancel settles the outcome as denied/cancelled and unknown ids raise SECRET_REQUEST_NOT_FOUND", async () => {
  const vault = new SecretInjectionVault({ dataDir: null });
  try {
    const waits: boolean[] = [];
    const unsub = vault.subscribeWaitActive((waiting) => waits.push(waiting));

    const a = vault.createInjectionRequest({
      purpose: "A",
      targetDomains: ["example.com"],
      usage: "browser",
      fields: [...LOGIN_FIELDS],
      requestedBy: "test",
    });
    const b = vault.createInjectionRequest({
      purpose: "B",
      targetDomains: ["example.com"],
      usage: "browser",
      fields: [...LOGIN_FIELDS],
      requestedBy: "test",
    });
    assert.equal(vault.pendingCount, 2);
    assert.deepEqual(waits, [true]);

    vault.cancel(a.request.id, { reason: "denied" });
    assert.equal(((await a.outcome) as InjectionOutcome).status, "denied");
    assert.equal(vault.pendingCount, 1);

    vault.cancel(b.request.id, { reason: "cancelled" });
    assert.equal(((await b.outcome) as InjectionOutcome).status, "cancelled");
    assert.equal(vault.pendingCount, 0);
    assert.deepEqual(waits, [true, false]);
    unsub();

    await expectErrorCode(
      () => vault.submit("req_missing", { values: { username: "x" } }),
      "SECRET_REQUEST_NOT_FOUND",
    );
    await expectErrorCode(
      () => vault.cancel("req_missing", { reason: "cancelled" }),
      "SECRET_REQUEST_NOT_FOUND",
    );
  } finally {
    vault.shutdown();
  }
});
