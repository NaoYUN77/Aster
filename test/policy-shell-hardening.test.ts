import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  evaluateSensitiveOperation,
  isSafeReadOnlyShellCommand,
} from "../src/approvals/index.js";
import { extractShellWriteTargets } from "../src/approvals/policy.js";

// Regression tests for the approval-policy shell-analysis hardening: wrapper commands
// (env/command/nice/timeout/xargs/sudo/...), nested scripts (sh -c, eval, find -exec),
// no-space redirections, and write-capable options on read-only-listed tools.

const WORKSPACE = join(tmpdir(), "aster-shell-hardening-ws");

const mainCtx = {
  workspace: WORKSPACE,
  cwd: WORKSPACE,
  caller: { kind: "main" as const, conversationId: "1" },
  workspaceWriteAllowed: true,
};
const builtinWrite = { source: { kind: "builtin" as const, extension: "coding" }, authz: "write" as const };

const evalBash = (command: string) => evaluateSensitiveOperation("bash", { command }, builtinWrite, mainCtx);

test("destructive patterns see through wrapper prefixes (env/command/nice/timeout/xargs/sudo/…)", () => {
  const wrapped = [
    "env -i rm -rf /",
    "env FOO=1 rm -rf /",
    "command rm -rf /",
    "nice -n 10 rm -rf /",
    "nohup rm -rf /",
    "timeout 5 rm -rf /",
    "timeout -s KILL 5 rm -rf /",
    "xargs rm -rf",
    "watch rm -rf /",
    "busybox rm -rf /",
    "doas rm -rf /",
    "stdbuf -oL rm -rf /",
    "sudo env rm -rf /",
  ];
  for (const command of wrapped) {
    const result = evalBash(command);
    assert.equal(result.sensitive, true, `not flagged: ${command}`);
    assert.equal(result.rule, "destructive_shell", `wrong rule for ${command}: ${result.rule}`);
  }
});

test("destructive patterns see through nested scripts (sh -c, eval, su -c, find -exec)", () => {
  const nested = [
    'bash -c "rm -rf /"',
    "sh -c 'rm -rf ~'",
    'dash -c "rm -rf /"',
    'eval "rm -rf /"',
    'eval "ls; rm -rf /"',
    'su -c "rm -rf /"',
    'pwsh -c "rm -rf /"',
    "find . -exec rm -rf {} \\;",
    "find . -execdir rm {} +",
    "find . -exec rm {} \\;",
    'xargs -I{} sh -c "rm -rf {}"',
    'env bash -c "rm -rf /"',
    'watch -n1 "rm -rf /"',
    'timeout 5 "rm -rf /"',
    "echo $(rm -rf /)",
  ];
  for (const command of nested) {
    const result = evalBash(command);
    assert.equal(result.sensitive, true, `not flagged: ${command}`);
    assert.equal(result.rule, "destructive_shell", `wrong rule for ${command}: ${result.rule}`);
  }
});

test("workspace-escape writes are detected through wrappers, nesting, and no-space redirection", () => {
  const escape = [
    "echo x >/etc/pwned",
    "echo x>>/etc/pwned",
    "echo x >|/etc/pwned",
    "cmd 2>/etc/pwned",
    "tee /etc/pwned",
    "env tee /etc/pwned",
    "sudo tee /etc/pwned", // also destructive_shell via sudo — asserted below
    "cp a /etc/pwned",
    "sudo cp a /etc/pwned",
    "xargs tee /etc/pwned",
    'bash -c "echo x > /etc/pwned"',
    'eval "echo hi > /etc/pwned"',
    'sh -c "cp a /etc/pwned"',
    "sort -o /etc/pwned",
    "tree -o /etc/pwned",
    "time -o /etc/pwned ls",
    "curl -o /etc/pwned http://h",
    "curl --output=/etc/pwned http://h",
    "wget -O /etc/pwned http://h",
    "wget --output-document=/etc/pwned http://h",
    "tar cf /etc/pwned.tar .",
    "tar -cf /etc/pwned.tar .",
    "tar --file=/etc/pwned.tar -c .",
    "zip /etc/pwned.zip f",
    "scp a /etc/pwned",
    "rsync a /etc/pwned",
    "dd of=/etc/pwned",
    "mv a /etc/pwned",
    "ln -s a /etc/pwned",
    "install a /etc/pwned",
    "touch /etc/pwned",
    "mkdir /etc/pwned",
    "truncate /etc/pwned",
    "rm /etc/pwned",
    "sed -i s/a/b/ /etc/pwned",
    "sed -i -e s/a/b/ /etc/pwned",
  ];
  for (const command of escape) {
    const result = evalBash(command);
    assert.equal(result.sensitive, true, `not flagged: ${command}`);
    assert.ok(
      result.rule === "workspace_escape" || result.rule === "destructive_shell",
      `unexpected rule for ${command}: ${result.rule}`,
    );
  }
  // Spot-check the extracted targets themselves.
  assert.ok(extractShellWriteTargets("echo x >/etc/pwned").includes("/etc/pwned"));
  assert.ok(extractShellWriteTargets('bash -c "echo x > /etc/pwned"').includes("/etc/pwned"));
  assert.ok(extractShellWriteTargets("time -o /etc/pwned ls").includes("/etc/pwned"));
});

test("read-only verdict rejects execution and write side-channels on allowlisted tools", () => {
  const unsafe = [
    "sudo ls",
    "su -c ls",
    "doas cat f",
    "pkexec ls",
    'awk "{print}"',
    "awk 'BEGIN{system(\"id\")}'",
    "env",                    // env alone runs nothing but used to pass as a read tool
    "env rm x",
    "env rm -i x",
    "sort -o out.txt f",
    "sort --output=out.txt f",
    "sort --compress-program=gzip f",
    "tree -o out.txt",
    "rg --pre=cat foo",
    "rg --pre cat foo",
    "ag --pager=sh foo",
    "git diff --output=/tmp/x",
    "git diff --output /tmp/x",
    "GIT_EXTERNAL_DIFF=x git diff",
    "GIT_PAGER=cat git log",
    "env GIT_EXTERNAL_DIFF=x git diff",
    "cat <(ls)",              // process substitution executes its payload
    "tee >(ls)",
    "find . -exec ls {} \\;",
    "find . -execdir ls {} +",
    'bash -c "ls"',
    'sh -c "cat /etc/passwd"',
    "eval ls",
    "timeout 1 rm x",
    "time -o /tmp/x ls",
    "xargs rm",
    "watch rm x",
    "ls $(touch pwn)",
    "echo hi > out.txt",
  ];
  for (const command of unsafe) {
    assert.equal(isSafeReadOnlyShellCommand(command), false, `still read-only: ${command}`);
  }
});

test("read-only verdict keeps genuinely safe commands", () => {
  const safe = [
    "ls -la | wc -l",
    "cd /data/workspace && ls -la",
    "find . -maxdepth 2 2>/dev/null",
    "git status && git log -n 5",
    "git branch -a",
    "git diff",
    "sed -n '1,3p' f",
    "rg foo src",
    "ag foo",
    "sort f",
    "tree .",
    "uniq f",
    "cut -d: -f1 f",
    "tr a b < f",
    "jq . f",
    "env ls",                 // env wraps a read-only payload
    "env FOO=1 ls",
    "command ls",
    "xargs ls",               // xargs wraps a read-only payload
    "watch ls",               // watch re-runs ls — still only reads
    "FOO=bar ls",
    "printenv",
    "ls 2>/dev/null",
    "ls 2>&1",
    "echo hi",
  ];
  for (const command of safe) {
    assert.equal(isSafeReadOnlyShellCommand(command), true, `false positive: ${command}`);
  }
});

test("extractShellWriteTargets stays quiet on read-only and in-workspace commands", () => {
  assert.deepEqual(extractShellWriteTargets("ls -la"), []);
  assert.deepEqual(extractShellWriteTargets("cat f | grep x"), []);
  assert.deepEqual(extractShellWriteTargets("echo 'a>b'"), []); // quoted > is not a redirect
  assert.deepEqual(extractShellWriteTargets("ls 2>/dev/null"), []);
  assert.deepEqual(extractShellWriteTargets("ls 2>&1"), []);
  assert.deepEqual(extractShellWriteTargets("ls >&2"), []);
});

test("awk/env are no longer blanket read-only commands", () => {
  // Regression: `awk` programs can system()/redirect and `env` executes its operands,
  // so neither belongs in the read-only command set.
  assert.equal(isSafeReadOnlyShellCommand("awk '{print}' /etc/passwd"), false);
  assert.equal(isSafeReadOnlyShellCommand("env"), false);
});
