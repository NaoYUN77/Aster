import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const source = dirname(fileURLToPath(import.meta.url));
const root = resolve(source, "../..");
const renderOnly = process.argv.includes("--render-only");
const project = `aster-ci-topology-${randomBytes(6).toString("hex")}`;
const directory = await mkdtemp(join(tmpdir(), `${project}-`));
const images = { app: process.env.ASTER_IMAGE ?? "aster:ci" };
const random = (name) => `ci-${name}-${randomBytes(24).toString("hex")}`;
const credentials = {
  exaKey: random("exa"),
  modelKey: random("model"),
};
const file = (name) => join(directory, name).replaceAll("\\", "/");
let step = "prepare";
let checks = 0;
let created = false;
const suppliedRehearsalImage = process.env.ASTER_DEPLOYMENT_TOOLS_IMAGE;
const rehearsalImage = suppliedRehearsalImage ?? `${project}-deploy-tools:ci`;
const rehearsalContainer = `${project}-deploy-tools`;
const restoredVolume = `${project}-restored-app`;
let rehearsalBuilt = false;
let rehearsalVolumeCreated = false;
let failureCode = "CHECK_FAILED";
let lastFailureOutput = "";
const composeArgs = ["compose", "--project-name", project, "--project-directory", root,
  "--env-file", file("empty.env"), "-f", join(root, "docker-compose.yml"),
  "-f", join(root, "docker-compose.build.yml"), "-f", file("override.yml")];

function command(program, args, { input, allowFailure = false, timeout = 120_000 } = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(program, args, { cwd: root, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
      env: { ...process.env, COMPOSE_ENV_FILES: "", COMPOSE_DISABLE_ENV_FILE: "1",
        ASTER_IMAGE: images.app } });
    let output = "";
    let overflow = false;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeout);
    const capture = (chunk) => {
      if (output.length + chunk.length > 4 * 1024 * 1024) { overflow = true; child.kill(); }
      else output += chunk.toString();
    };
    child.stdout.on("data", capture);
    child.stderr.on("data", capture);
    child.on("error", () => { clearTimeout(timer); reject(new Error(`command unavailable during ${step}`)); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (!overflow && !timedOut && (code === 0 || allowFailure)) resolvePromise({ code, output });
      else {
        failureCode = output.includes("env file") ? "COMPOSE_ENV_FILE"
          : output.includes("yaml") ? "COMPOSE_YAML" : `COMMAND_EXIT_${code ?? "SIGNAL"}`;
        lastFailureOutput = output;
        reject(new Error(`command failed during ${step}`));
      }
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}
const docker = (...args) => command("docker", args);
const compose = (...args) => docker(...composeArgs, ...args);
function assertClean(text) {
  for (const secret of Object.values(credentials)) {
    for (const value of [secret, encodeURIComponent(secret), Buffer.from(secret).toString("base64"), Buffer.from(secret).toString("hex")]) {
      assert.ok(!text.includes(value), "synthetic credential appeared in prohibited output");
    }
  }
}
async function check(name, fn) {
  step = name;
  await fn();
  checks++;
  console.info(`PASS ${name}`);
}

try {
  assert.ok(process.argv.slice(2).every((value) => value === "--render-only"), "unsupported option");
  await chmod(directory, 0o755);
  await writeFile(file("empty.env"), "");
  // Synthetic app environment: one secret-shaped credential the app consumes, a real provider/model
  // pair, and deliberately no provider key. The config-failure check below relies on exactly that gap.
  await writeFile(file("app.env"), [
    `EXA_API_KEY=${credentials.exaKey}`,
    "MODEL_PROVIDER=deepseek",
    "MODEL_ID=deepseek-flash",
    "",
  ].join("\n"), { mode: 0o600 });
  const override = `services:
  personal-agent:
    env_file: !override
      - ${JSON.stringify(file("app.env"))}
volumes:
  personal-agent-data:
    name: ${project}-app
`;
  await writeFile(file("override.yml"), override, { mode: 0o600 });
  await check("compose-single-service-and-production-boundaries", async () => {
    const result = await compose("config", "--format", "json");
    const config = JSON.parse(result.output);
    assert.deepEqual(Object.keys(config.services).sort(), ["browser", "easytier", "personal-agent"]);
    const app = config.services["personal-agent"];
    assert.equal(app.image, images.app);
    assert.ok(app.build, "the build overlay must contribute the build definition");
    assert.equal(app.restart, "unless-stopped");
    assert.equal(app.init, true);
    assert.equal(app.stop_grace_period, "45s");
    assert.deepEqual(app.cap_drop, ["ALL"]);
    assert.ok(app.security_opt?.includes("no-new-privileges:true"));
    assert.ok(!app.ports?.length, "the app must not publish ports");
    // Spec 02: the app joins the easytier sidecar's namespace; its in-namespace bind exposes
    // nothing on the host because no publish belongs to it.
    assert.equal(app.network_mode, "service:easytier");
    const et = config.services.easytier;
    assert.equal(et.restart, "unless-stopped");
    assert.ok(et.cap_add?.includes("NET_ADMIN"), "easytier needs NET_ADMIN for its in-container tun");
    // Port invariant, spec 02 shape: every publish must be loopback-only EXCEPT the easytier
    // encrypted-transport listener (tcp+udp 11010 or ASTER_NET_LISTEN_PORT override), which is the
    // network's public onboarding port by design. The Aster API itself never gets a public publish.
    for (const mapping of et.ports ?? []) {
      const hostIp = mapping.host_ip ?? "";
      const isLoopback = hostIp.startsWith("127.") || hostIp === "::1" || hostIp === "localhost";
      const isEasytierListener = !isLoopback && Number(mapping.target) === 11010;
      assert.ok(isLoopback || isEasytierListener,
        `easytier publish ${JSON.stringify(mapping)} must be loopback or the 11010 network listener`);
    }
    assert.equal(app.environment.DATA_DIR, "/data");
    // The synthetic env file is the one being read: its values are inlined by rendering.
    assert.equal(app.environment.EXA_API_KEY, credentials.exaKey);
    assert.equal(app.environment.MODEL_PROVIDER, "deepseek");
    assert.equal(app.environment.DEEPSEEK_API_KEY, undefined);
    assert.deepEqual(Object.keys(config.volumes).sort(), ["personal-agent-browser", "personal-agent-data", "personal-agent-easytier"]);
    assert.equal(config.volumes["personal-agent-data"].name, `${project}-app`);
    // The sidecar must never mount the data volume — a mounted volume is in-use for backups.
    const etMountSources = (config.services.easytier.volumes ?? []).map((mount) => mount.source ?? "");
    assert.ok(!etMountSources.includes("personal-agent-data"), "easytier must not mount the data volume");
    // Built-in Chromium sidecar: shares the easytier namespace, publishes nothing (CDP stays on
    // in-namespace loopback 127.0.0.1:9222), keeps its profile on the dedicated browser volume,
    // and must never mount the data volume.
    const browser = config.services.browser;
    assert.ok(browser, "the built-in browser sidecar must be present");
    assert.equal(browser.network_mode, "service:easytier");
    assert.ok(!browser.ports?.length, "the browser sidecar must not publish any port (CDP is loopback-only)");
    const browserMountSources = (browser.volumes ?? []).map((mount) => mount.source ?? "");
    assert.ok(!browserMountSources.includes("personal-agent-data"), "browser must not mount the data volume");
    assert.ok(browserMountSources.includes("personal-agent-browser"), "browser must mount the dedicated profile volume");
    const mounts = (app.volumes ?? []).filter((volume) => volume.target === "/data");
    assert.equal(mounts.length, 1);
    assert.equal(mounts[0].source, "personal-agent-data");
    for (const volume of Object.values(config.volumes)) assert.ok(!volume.external);
  });
  if (!renderOnly) {
    await check("final-image-present", async () => {
      await docker("image", "inspect", images.app, "--format", "{{.Id}}");
    });
    created = true;
    await check("missing-provider-key-fails-without-echoing-credentials", async () => {
      const result = await command("docker", [...composeArgs, "run", "--rm", "personal-agent"],
        { allowFailure: true, timeout: 60_000 });
      assert.equal(result.code, 1);
      assert.ok(result.output.includes("DEEPSEEK_API_KEY"), "the failure must name the missing variable");
      assertClean(result.output);
    });
    await check("single-instance-volume-lock", async () => {
      const holder = `${project}-lock-holder`;
      await docker("run", "--detach", "--name", holder, "--pull", "never",
        "--mount", `type=volume,source=${project}-app,target=/data`,
        "--entrypoint", "flock", images.app, "/data/app.lock", "sleep", "60");
      try {
        const result = await command("docker", [...composeArgs, "run", "--rm", "personal-agent"],
          { allowFailure: true, timeout: 30_000 });
        assert.equal(result.code, 1, "same-volume second entrypoint must fail flock");
        assertClean(result.output);
      } finally {
        await docker("rm", "--force", holder);
      }
    });
    await check("offline-volume-preflight-and-whole-volume-backup-restore", async () => {
      // Initialize the app volume with schema-shaped synthetic databases, the same shapes the
      // volume-preflight unit fixtures use; no business run is needed for a backup rehearsal.
      const init = `
        import {mkdirSync, chmodSync} from 'node:fs';
        import {DatabaseSync} from 'node:sqlite';
        mkdirSync('/data/workspace', {recursive: true});
        const agent = new DatabaseSync('/data/agent.sqlite');
        agent.exec('CREATE TABLE state(id INTEGER PRIMARY KEY)');
        agent.close();
        const web = new DatabaseSync('/data/web.sqlite');
        web.exec('CREATE TABLE requests(id TEXT PRIMARY KEY)');
        web.close();
        chmodSync('/data/agent.sqlite', 0o600);
        chmodSync('/data/web.sqlite', 0o600);
      `;
      await docker("run", "--rm", "--pull", "never", "--network", "none",
        "--mount", `type=volume,source=${project}-app,target=/data`,
        "--entrypoint", "node", images.app, "--input-type=module", "-e", init);
      const appId = (await docker("image", "inspect", images.app, "--format", "{{.Id}}")).output.trim();
      if (suppliedRehearsalImage) {
        await docker("image", "inspect", rehearsalImage);
      } else {
        await docker("build", "--file", join(source, "deployment-tools.Dockerfile"),
          "--build-arg", `APP_IMAGE=${images.app}`, "--tag", rehearsalImage, root);
        rehearsalBuilt = true;
      }
      rehearsalVolumeCreated = true;
      await docker("volume", "create", restoredVolume);
      // Only the disposable operator gets the socket; the application container never does.
      const result = await command("docker", ["run", "--rm", "--name", rehearsalContainer, "--pull", "never",
        "--network", "none", "--read-only", "--user", "0:0", "--cap-drop", "ALL",
        "--security-opt", "no-new-privileges:true", "--tmpfs", "/backups:mode=700,size=256m",
        "--mount", "type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock",
        rehearsalImage, "/ci/deployment-rehearsal.sh", appId, `${project}-app`, restoredVolume],
      { timeout: 180_000 });
      assertClean(result.output);
      assert.ok(result.output.includes("deployment-backup-rehearsal-ok"));
    });
    await check("pairing-bootstrap-writes-sidecar-config", async () => {
      // The acceptance above never boots the app past config validation, so the pairing write
      // path (and the /net-config volume ownership it depends on) needs its own smoke: boot with
      // a dummy key, expect the banner, and verify the sidecar config lands in the config volume.
      const netVolume = `${project}-pairing-net`;
      await docker("volume", "create", netVolume);
      const dataVolume = `${project}-pairing-data`;
      await docker("volume", "create", dataVolume);
      const boot = `${project}-pairing-boot`;
      try {
        await docker("run", "--detach", "--name", boot, "--pull", "never", "--network", "none",
          "--env", "DEEPSEEK_API_KEY=pairing-smoke-dummy", "--env", "MODEL_PROVIDER=deepseek",
          "--env", "MODEL_ID=deepseek-flash", "--env", "ASTER_NET_CONFIG_DIR=/net-config",
          "--env", "ASTER_NET_PEER_URL=tcp://192.0.2.1:11010",
          "--mount", `type=volume,source=${dataVolume},target=/data`,
          "--mount", `type=volume,source=${netVolume},target=/net-config`,
          "--entrypoint", "node", images.app, "dist/src/main.js");
        // The banner appears once pairing.json and server.toml are written; give the boot a
        // few seconds, then inspect before tearing down.
        let banner = "";
        for (let attempt = 0; attempt < 15; attempt++) {
          const logs = await command("docker", ["logs", boot], { allowFailure: true });
          if (logs.output.includes("Aster pairing")) { banner = logs.output; break; }
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
        assert.ok(banner.includes("Aster pairing"), "the pairing banner never appeared in the boot logs");
        assert.ok(banner.includes("aster://pair?"), "the pairing link never appeared in the boot logs");
        const verify = await command("docker", ["run", "--rm", "--pull", "never", "--network", "none",
          "--mount", `type=volume,source=${netVolume},target=/inspect,readonly`, "--entrypoint", "sh",
          images.app, "-c", "cat /inspect/easytier/server.toml"]);
        assert.ok(verify.output.includes("[network_identity]"), "server.toml must carry the nested identity section");
        assert.ok(verify.output.includes("network_secret"), "server.toml must carry the network secret");
      } finally {
        await command("docker", ["rm", "--force", boot], { allowFailure: true });
        await command("docker", ["volume", "rm", netVolume, dataVolume], { allowFailure: true });
      }
    });
    await check("container-logs-do-not-contain-synthetic-credentials", async () => {
      const logs = await compose("logs", "--no-color");
      assertClean(logs.output);
    });
    console.info(`Topology acceptance passed: ${checks} checks; final image; isolated synthetic resources.`);
    console.info("NOT COVERED: live model business flow and the web login path (need real credentials; covered by unit tests and the production deployment); release/prod admission.");
  } else {
    console.info("Compose render checks passed; runtime topology was not executed.");
  }
} catch (error) {
  const line = error?.stack?.match(/compose-topology\.mjs:(\d+):/u)?.[1];
  console.error(`Topology acceptance FAILED: ${step} (${failureCode}${line ? `; check-line ${line}` : ""})`);
  if (lastFailureOutput !== "") {
    let redacted = lastFailureOutput;
    for (const secret of Object.values(credentials)) {
      for (const value of [secret, encodeURIComponent(secret), Buffer.from(secret).toString("base64"), Buffer.from(secret).toString("hex")]) {
        redacted = redacted.split(value).join("<redacted>");
      }
    }
    console.error(`Last command output (tail):\n${redacted.slice(-3000)}`);
  }
  process.exitCode = 1;
} finally {
  if (rehearsalVolumeCreated) {
    try {
      await command("docker", ["rm", "--force", rehearsalContainer, `${project}-app-backup-writer`], { allowFailure: true });
      await docker("volume", "rm", restoredVolume);
    } catch { console.error("Deployment rehearsal cleanup FAILED"); process.exitCode = 1; }
  }
  if (rehearsalBuilt) {
    try { await docker("image", "rm", rehearsalImage); }
    catch { console.error("Deployment operator image cleanup FAILED"); process.exitCode = 1; }
  }
  if (created) {
    try {
      await compose("down", "--volumes", "--remove-orphans", "--timeout", "20");
    } catch { console.error(`Topology cleanup FAILED for isolated project ${project}`); process.exitCode = 1; }
  }
  await rm(directory, { recursive: true, force: true });
}
