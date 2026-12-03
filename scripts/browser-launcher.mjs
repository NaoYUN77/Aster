#!/usr/bin/env node
// On-demand headful Chromium lifecycle controller (zero external dependencies).
// Listens on loopback (default 127.0.0.1:9223) with ~10MB idle RSS; Xvfb + Chromium
// are only spawned on POST /start and gracefully stopped (SIGTERM, flushing profile)
// on POST /stop while preserving the persistent --user-data-dir profile volume.

import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";

const DEFAULT_CONTROL_HOST = "127.0.0.1";
const DEFAULT_CONTROL_PORT = 9223;
const DEFAULT_CDP_HOST = "127.0.0.1";
const DEFAULT_CDP_PORT = 9222;
const DEFAULT_PROFILE_DIR = "/browser-profile";
const DEFAULT_WINDOW_SIZE = "1280,800";
const DEFAULT_XVFB_SCREEN = "1280x800x24";
const START_POLL_INTERVAL_MS = 200;
const START_TIMEOUT_MS = 25_000;
const STOP_GRACE_MS = 8_000;

export function findChromeBinary(env = process.env) {
  if (env.CHROME_BIN && existsSync(env.CHROME_BIN)) {
    return env.CHROME_BIN;
  }
  const candidates = ["chromium", "chromium-browser", "google-chrome"];
  for (const name of candidates) {
    try {
      const out = execFileSync("which", [name], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      if (out) return out;
    } catch {
      // Try next candidate.
    }
  }
  try {
    const found = execFileSync(
      "sh",
      ["-c", "find /ms-playwright -maxdepth 4 -type f -name chrome 2>/dev/null | head -n 1"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    if (found) return found;
  } catch {
    // Ignore when /ms-playwright does not exist.
  }
  return null;
}

export async function isCdpReady(cdpBaseUrl, fetchImpl = fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 800);
  timer.unref?.();
  try {
    const res = await fetchImpl(`${cdpBaseUrl.replace(/\/+$/, "")}/json/version`, {
      signal: controller.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export function createBrowserLauncherServer(options = {}) {
  const controlHost = options.controlHost ?? process.env.BROWSER_CONTROL_HOST ?? DEFAULT_CONTROL_HOST;
  const controlPort = Number(options.controlPort ?? process.env.BROWSER_CONTROL_PORT ?? DEFAULT_CONTROL_PORT);
  const cdpHost = options.cdpHost ?? process.env.BROWSER_CDP_HOST ?? DEFAULT_CDP_HOST;
  const cdpPort = Number(options.cdpPort ?? process.env.BROWSER_CDP_PORT ?? DEFAULT_CDP_PORT);
  const profileDir = options.profileDir ?? process.env.BROWSER_PROFILE_DIR ?? DEFAULT_PROFILE_DIR;
  const windowSize = options.windowSize ?? process.env.BROWSER_WINDOW_SIZE ?? DEFAULT_WINDOW_SIZE;
  const xvfbScreen = options.xvfbScreen ?? process.env.BROWSER_XVFB_SCREEN ?? DEFAULT_XVFB_SCREEN;
  const cdpBaseUrl = `http://${cdpHost}:${cdpPort}`;
  const fetchImpl = options.fetchImpl ?? fetch;
  const spawnImpl = options.spawnImpl ?? spawn;
  const resolveChrome = options.resolveChrome ?? (() => findChromeBinary(process.env));
  const startTimeoutMs = options.startTimeoutMs ?? START_TIMEOUT_MS;
  const stopGraceMs = options.stopGraceMs ?? STOP_GRACE_MS;

  let child = null;
  let startPromise = null;
  let stopPromise = null;

  const isChildAlive = () => child !== null && child.exitCode === null && !child.killed;

  async function waitForCdp(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!isChildAlive()) {
        throw new Error("Chromium exited before CDP became ready.");
      }
      if (await isCdpReady(cdpBaseUrl, fetchImpl)) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, START_POLL_INTERVAL_MS));
    }
    throw new Error(`Timed out waiting for CDP at ${cdpBaseUrl} after ${timeoutMs}ms.`);
  }

  async function startBrowser() {
    if (stopPromise !== null) await stopPromise;
    if (startPromise !== null) return startPromise;

    startPromise = (async () => {
      if (isChildAlive() && (await isCdpReady(cdpBaseUrl, fetchImpl))) {
        return { ok: true, running: true, pid: child.pid ?? null };
      }

      const chromeBin = resolveChrome();
      if (!chromeBin) {
        throw new Error("Could not locate Chromium binary.");
      }

      const args = [
        "--auto-servernum",
        `--server-args=-screen 0 ${xvfbScreen} -ac`,
        chromeBin,
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-blink-features=AutomationControlled",
        "--no-first-run",
        "--no-default-browser-check",
        `--window-size=${windowSize}`,
        "--window-position=0,0",
        `--remote-debugging-address=${cdpHost}`,
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${profileDir}`,
        "about:blank",
      ];

      const proc = spawnImpl("xvfb-run", args, {
        detached: process.platform !== "win32",
        stdio: ["ignore", "inherit", "inherit"],
        env: { ...process.env, DISPLAY: process.env.DISPLAY || ":99" },
      });

      child = proc;
      proc.on("exit", () => {
        if (child === proc) child = null;
      });
      proc.on("error", () => {
        if (child === proc) child = null;
      });

      try {
        await waitForCdp(startTimeoutMs);
      } catch (error) {
        await stopBrowser().catch(() => {});
        throw error;
      }

      return { ok: true, running: true, pid: proc.pid ?? null };
    })();

    try {
      return await startPromise;
    } finally {
      startPromise = null;
    }
  }

  async function stopBrowser() {
    if (stopPromise !== null) return stopPromise;

    stopPromise = (async () => {
      const proc = child;
      if (proc === null || proc.exitCode !== null) {
        child = null;
        return { ok: true, running: false, pid: null };
      }

      const exitWait = new Promise((resolve) => {
        proc.once("exit", () => resolve());
        proc.once("close", () => resolve());
      });

      const signalGroup = (sig) => {
        try {
          if (process.platform !== "win32" && typeof proc.pid === "number") {
            process.kill(-proc.pid, sig);
          } else {
            proc.kill(sig);
          }
        } catch {
          try {
            proc.kill(sig);
          } catch {
            // Process already exited.
          }
        }
      };

      // Graceful SIGTERM so Chromium flushes cookies/storage into /browser-profile.
      signalGroup("SIGTERM");

      let timer;
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve("timeout"), stopGraceMs);
        timer.unref?.();
      });

      const outcome = await Promise.race([exitWait.then(() => "exited"), timeout]);
      clearTimeout(timer);
      if (outcome === "timeout" && proc.exitCode === null) {
        signalGroup("SIGKILL");
        await Promise.race([
          exitWait,
          new Promise((resolve) => setTimeout(resolve, 1500)),
        ]);
      }

      if (child === proc) child = null;
      return { ok: true, running: false, pid: null };
    })();

    try {
      return await stopPromise;
    } finally {
      stopPromise = null;
    }
  }

  const sendJson = (res, statusCode, payload) => {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Length": Buffer.byteLength(body),
    });
    res.end(body);
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? `${controlHost}:${controlPort}`}`);
    const method = (req.method ?? "GET").toUpperCase();

    try {
      if (method === "GET" && url.pathname === "/status") {
        const running = isChildAlive();
        const cdpReady = running ? await isCdpReady(cdpBaseUrl, fetchImpl) : false;
        sendJson(res, 200, {
          running,
          pid: running ? (child?.pid ?? null) : null,
          cdpReady,
        });
        return;
      }

      if (method === "POST" && url.pathname === "/start") {
        const result = await startBrowser();
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && url.pathname === "/stop") {
        const result = await stopBrowser();
        sendJson(res, 200, result);
        return;
      }

      sendJson(res, 404, { ok: false, error: "NOT_FOUND" });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      sendJson(res, 500, { ok: false, running: isChildAlive(), error: message });
    }
  });

  return {
    server,
    startBrowser,
    stopBrowser,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(controlPort, controlHost, () => {
          server.removeListener("error", reject);
          resolve(server.address());
        });
      }),
    close: async () => {
      await stopBrowser().catch(() => {});
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

const isEntrypoint =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  const launcher = createBrowserLauncherServer();
  const addr = await launcher.listen();
  const host = typeof addr === "object" && addr ? addr.address : DEFAULT_CONTROL_HOST;
  const port = typeof addr === "object" && addr ? addr.port : DEFAULT_CONTROL_PORT;
  console.info(`[browser-launcher] on-demand controller listening on http://${host}:${port} (Chromium dormant until POST /start)`);

  const shutdown = async () => {
    await launcher.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}
