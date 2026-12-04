import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DEPLOY = join(ROOT, "deploy.sh");
const QUICK = join(ROOT, "scripts", "deploy", "quick-deploy.sh");
const FAKE_KEY = "testkey-quickdeploy-0000-placeholder";

function run(script: string, args: string[]) {
  return execFileSync("bash", [script, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 30_000,
  });
}

function runExpectFail(script: string, args: string[]) {
  try {
    execFileSync("bash", [script, ...args], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
    });
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { status: e.status ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
  throw new Error(`expected non-zero exit for ${script} ${args.join(" ")}`);
}

test("deploy.sh --help prints usage and subcommands", () => {
  const out = run(DEPLOY, ["--help"]);
  assert.match(out, /install/);
  assert.match(out, /update/);
  assert.match(out, /doctor/);
  assert.match(out, /--provider/);
  assert.match(out, /--dry-run/);
});

test("quick-deploy.sh unknown argument fails with usage hint", () => {
  const res = runExpectFail(QUICK, ["--definitely-not-a-flag"]);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /unknown argument/);
});

test("quick-deploy.sh rejects an unknown provider id", () => {
  const res = runExpectFail(QUICK, [
    "--dry-run", "--provider", "bogus-provider", "--api-key", FAKE_KEY, "--yes",
  ]);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /unknown --provider/);
});

test("quick-deploy.sh --dry-run masks credentials and never writes .env", () => {
  const before = existsSync(join(ROOT, ".env"));
  const out = run(QUICK, [
    "--dry-run",
    "--provider", "deepseek",
    "--api-key", FAKE_KEY,
    "--peer-url", "tcp://203.0.113.7:11010",
    "--port", "18787",
    "--yes",
  ]);
  assert.equal(existsSync(join(ROOT, ".env")), before);
  assert.match(out, /MODEL_PROVIDER=deepseek/);
  assert.match(out, /DEEPSEEK_API_KEY=\*\*\*/);
  assert.match(out, /ASTER_NET_PEER_URL=tcp:\/\/203\.0\.113\.7:11010/);
  assert.match(out, /ASTER_WEB_PORT=18787/);
  assert.match(out, /docker compose -f docker-compose\.yml -f docker-compose\.build\.yml up -d --build/);
  assert.doesNotMatch(out + "", new RegExp(FAKE_KEY));
});

test("quick-deploy.sh --dry-run with cn-mirror previews a separate build step", () => {
  const out = run(QUICK, [
    "--dry-run", "--provider", "openai", "--api-key", FAKE_KEY,
    "--peer-url", "tcp://203.0.113.8:11010", "--cn-mirror", "--yes",
  ]);
  assert.match(out, /registry\.npmmirror\.com/);
  assert.match(out, /MODEL_PROVIDER=openai/);
  assert.doesNotMatch(out, new RegExp(FAKE_KEY));
});

test("quick-deploy.sh non-interactive run without api key refuses", () => {
  const res = runExpectFail(QUICK, ["--dry-run", "--provider", "deepseek", "--yes"]);
  assert.notEqual(res.status, 0);
});

test("quick-deploy.sh passes bash syntax check", () => {
  execFileSync("bash", ["-n", QUICK], { cwd: ROOT });
  execFileSync("bash", ["-n", DEPLOY], { cwd: ROOT });
});

test("quick-deploy.sh default --dry-run pulls the prebuilt release image", () => {
  const out = run(QUICK, [
    "--dry-run", "--provider", "deepseek", "--api-key", FAKE_KEY, "--yes",
  ]);
  assert.match(out, /docker pull ghcr\.io\/naoyun77\/aster:latest/);
  assert.match(out, /ASTER_IMAGE=ghcr\.io\/naoyun77\/aster:latest docker compose -f docker-compose\.yml up -d/);
  assert.match(out, /fall[s]? back|falls back/);
  assert.doesNotMatch(out, new RegExp(FAKE_KEY));
});

test("quick-deploy.sh --build --dry-run keeps the local source build", () => {
  const out = run(QUICK, [
    "--dry-run", "--build", "--provider", "deepseek", "--api-key", FAKE_KEY, "--yes",
  ]);
  assert.doesNotMatch(out, /docker pull/);
  assert.match(out, /docker compose -f docker-compose\.yml -f docker-compose\.build\.yml up -d --build/);
});

test("quick-deploy.sh --image overrides the pulled image ref", () => {
  const out = run(QUICK, [
    "--dry-run", "--image", "ghcr.io/naoyun77/aster:v9.9.9",
    "--provider", "deepseek", "--api-key", FAKE_KEY, "--yes",
  ]);
  assert.match(out, /docker pull ghcr\.io\/naoyun77\/aster:v9\.9\.9/);
  assert.match(out, /ASTER_IMAGE=ghcr\.io\/naoyun77\/aster:v9\.9\.9/);
});

test("quick-deploy.sh --help documents --build and --image", () => {
  const out = run(QUICK, ["--help"]);
  assert.match(out, /--build/);
  assert.match(out, /--image/);
});
