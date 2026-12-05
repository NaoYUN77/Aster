import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  assertDistinctEnvironments, EnvironmentError, readEnvironment,
  type DeploymentEnvironment,
} from "./deployment-environment.js";
import { checkHostResources, HostResourceError } from "./deployment-host-resources.js";
import { checkRenderedProject, DeploymentRenderError } from "./deployment-render.js";

const help = `Usage: npm run deployment:environment -- <command> [options]

  render --environment <file>
  host   --environment <file> [--volumes absent|present|any]
  compare --first <file> --second <file>

Read-only. Exit 0 is not signature verification or production admission.`;

const moduleDirectory = dirname(fileURLToPath(import.meta.url));
const root = [resolve(moduleDirectory, ".."), resolve(moduleDirectory, "../..")]
  .find((candidate) => existsSync(join(candidate, "docker-compose.yml"))) ?? resolve(moduleDirectory, "..");

class ArgumentError extends Error {}

function requireValue(values: Record<string, unknown>, name: string): string {
  const value = values[name];
  if (typeof value !== "string" || value === "") throw new ArgumentError();
  return value;
}

export function composeEnvironment(environment: DeploymentEnvironment): Record<string, string> {
  return {
    ASTER_APP_VOLUME: environment.volumes.app,
  };
}

async function render(values: Record<string, unknown>): Promise<unknown> {
  const environment = await readEnvironment(requireValue(values, "environment"));
  const directory = await mkdtemp(join(tmpdir(), "aster-environment-"));
  try {
    const envFile = join(directory, "environment.env");
    const assignments = composeEnvironment(environment);
    await writeFile(envFile, Object.entries(assignments).map(([key, value]) => `${key}=${value}\n`).join(""), { mode: 0o600 });
    const result = spawnSync("docker", [
      "compose", "--project-name", environment.composeProject, "--project-directory", root,
      "--env-file", envFile, "-f", join(root, "docker-compose.yml"),
      "config", "--format", "json",
    ], {
      cwd: root, encoding: "utf8", timeout: 120_000, maxBuffer: 8 * 1024 * 1024,
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("ASTER_") && !key.startsWith("COMPOSE_"))),
    });
    if (result.error || result.status !== 0) throw new DeploymentRenderError("RENDER_COMPOSE_FAILED");
    return checkRenderedProject(Buffer.from(result.stdout, "utf8"), {
      environment, projectName: environment.composeProject,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function host(values: Record<string, unknown>): Promise<unknown> {
  const environment = await readEnvironment(requireValue(values, "environment"));
  const volumes = values.volumes ?? "any";
  if (volumes !== "absent" && volumes !== "present" && volumes !== "any") throw new ArgumentError();
  return checkHostResources({ environment, volumes });
}

async function compare(values: Record<string, unknown>): Promise<unknown> {
  const first = await readEnvironment(requireValue(values, "first"));
  const second = await readEnvironment(requireValue(values, "second"));
  assertDistinctEnvironments(first, second);
  return { status: "environments-distinct", environments: [first.environment, second.environment], productionAdmission: "not-evaluated" };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values, positionals } = parseArgs({
      options: {
        environment: { type: "string" },
        volumes: { type: "string" }, first: { type: "string" }, second: { type: "string" }, help: { type: "boolean" },
      },
      allowPositionals: true,
      strict: true,
    });
    if (values.help === true && positionals.length === 0) {
      console.log(help);
    } else {
      const [command, ...rest] = positionals;
      if (rest.length > 0) throw new ArgumentError();
      const handlers: Record<string, (input: Record<string, unknown>) => Promise<unknown>> = { render, host, compare };
      const handler = command === undefined ? undefined : handlers[command];
      if (!handler) throw new ArgumentError();
      console.log(JSON.stringify(await handler(values)));
    }
  } catch (error) {
    const code = error instanceof EnvironmentError || error instanceof DeploymentRenderError
      || error instanceof HostResourceError ? error.code
      : error instanceof ArgumentError ? "ARGUMENTS_INVALID" : "INTERNAL_ERROR";
    console.error(JSON.stringify({ status: "environment-check-failed", code, productionAdmission: "not-evaluated" }));
    process.exitCode = 1;
  }
}
