import { Type } from "typebox";
import { Value } from "typebox/value";
import type { DeploymentEnvironment } from "./deployment-environment.js";
import { parseStrictJson, StrictJsonError } from "./strict-json.js";

/**
 * Checks a rendered Compose project against the environment description it claims to deploy.
 * Compose interpolation is not trusted: every value is compared after rendering, so a variable
 * that silently did not apply cannot produce a project that differs from the description.
 * The deployment topology is the single `personal-agent` service from docker-compose.yml.
 */
export type RenderFailureCode =
  | "RENDER_INVALID_JSON" | "RENDER_DUPLICATE_KEY" | "RENDER_INVALID_SCHEMA"
  | "RENDER_PROJECT_MISMATCH" | "RENDER_VOLUME_MISMATCH" | "RENDER_NETWORK_MISMATCH"
  | "RENDER_PUBLISHED_PORT" | "RENDER_SERVICE_MISSING" | "RENDER_BOUNDARY_MISMATCH"
  | "RENDER_COMPOSE_FAILED";

export class DeploymentRenderError extends Error {
  constructor(readonly code: RenderFailureCode) {
    super(code);
    this.name = "DeploymentRenderError";
  }
}

function fail(code: RenderFailureCode): never {
  throw new DeploymentRenderError(code);
}

const PortMapping = Type.Object({
  host_ip: Type.Optional(Type.String()),
  published: Type.Optional(Type.String()),
  target: Type.Optional(Type.Integer()),
  protocol: Type.Optional(Type.String()),
  mode: Type.Optional(Type.String()),
}, { additionalProperties: true });

const Service = Type.Object({
  image: Type.Optional(Type.String()),
  network_mode: Type.Optional(Type.String()),
  cap_drop: Type.Optional(Type.Array(Type.String())),
  security_opt: Type.Optional(Type.Array(Type.String())),
  ports: Type.Optional(Type.Array(PortMapping)),
  volumes: Type.Optional(Type.Array(Type.Object({
    type: Type.String(),
    source: Type.Optional(Type.String()),
    target: Type.String(),
    read_only: Type.Optional(Type.Boolean()),
  }, { additionalProperties: true }))),
}, { additionalProperties: true });

const Rendered = Type.Object({
  name: Type.String(),
  services: Type.Record(Type.String(), Service),
  networks: Type.Record(Type.String(), Type.Object({
    name: Type.Optional(Type.String()),
  }, { additionalProperties: true })),
  volumes: Type.Record(Type.String(), Type.Object({ name: Type.Optional(Type.String()) }, { additionalProperties: true })),
}, { additionalProperties: true });

export interface RenderCheckOptions {
  environment: DeploymentEnvironment;
  /** Compose project name passed with --project-name; defaults to the environment's. */
  projectName: string;
}

export interface RenderReport {
  status: "render-matches-environment";
  environment: DeploymentEnvironment["environment"];
  composeProject: string;
  productionAdmission: "not-evaluated";
}

export function checkRenderedProject(bytes: Uint8Array, options: RenderCheckOptions): RenderReport {
  let config: unknown;
  try {
    config = parseStrictJson(bytes, 4 * 1024 * 1024);
  } catch (error) {
    return fail(error instanceof StrictJsonError && error.code === "DUPLICATE_KEY" ? "RENDER_DUPLICATE_KEY" : "RENDER_INVALID_JSON");
  }
  if (!Value.Check(Rendered, config)) fail("RENDER_INVALID_SCHEMA");
  const environment = options.environment;
  if (config.name !== options.projectName || config.name !== environment.composeProject) fail("RENDER_PROJECT_MISMATCH");

  // Spec 02 topology: exactly the easytier sidecar, the Xvfb headful-Chromium browser sidecar, and
  // the app; anything else is a different stack than the description sanctions (the service key
  // set is compared, not just presence).
  const app = config.services["personal-agent"];
  const browser = config.services.browser;
  const serviceKeys = Object.keys(config.services).sort().join();
  if (!app || !browser || serviceKeys !== "browser,easytier,personal-agent") fail("RENDER_SERVICE_MISSING");

  // An extra volume is a deployment resource the description does not name, so it is rejected.
  if (Object.keys(config.volumes).sort().join() !== "personal-agent-browser,personal-agent-data,personal-agent-easytier") fail("RENDER_VOLUME_MISMATCH");
  const volume = config.volumes["personal-agent-data"];
  // Compose derives "<project>_<key>" when a name is not set; only the explicit name is acceptable.
  if (!volume || volume.name !== environment.volumes.app) fail("RENDER_VOLUME_MISMATCH");
  // The config volume must NOT carry an explicit fixed name: it holds only the regenerable
  // server.toml copy, and a fixed name would make parallel deployments on one host overwrite
  // each other's network credentials. The compose project prefix isolates them instead.
  if (config.volumes["personal-agent-easytier"]?.name !== undefined
    && !config.volumes["personal-agent-easytier"]!.name!.startsWith(`${options.projectName}_`)) fail("RENDER_VOLUME_MISMATCH");
  // Anti-aliasing: if ASTER_APP_VOLUME is ever set to the config volume's derived name, both
  // services mount one physical volume and every backup is refused as in-use again.
  if (volume!.name === config.volumes["personal-agent-easytier"]?.name) fail("RENDER_VOLUME_MISMATCH");
  const dataMounts = (app.volumes ?? []).filter((mount) => mount.target === "/data");
  if (dataMounts.length !== 1 || dataMounts[0]!.source !== "personal-agent-data") fail("RENDER_VOLUME_MISMATCH");
  // The sidecar reads its generated server.toml from the dedicated config volume at /shared.
  // It must never mount the data volume: a mounted volume is in-use and every backup would be
  // refused, and the sidecar has no business seeing owner data.
  const sidecar = config.services.easytier;
  const sharedMounts = (sidecar?.volumes ?? []).filter((mount) => mount.target === "/shared");
  if (sharedMounts.length !== 1 || sharedMounts[0]!.source !== "personal-agent-easytier") fail("RENDER_VOLUME_MISMATCH");
  if ((sidecar?.volumes ?? []).some((mount) => mount.source === "personal-agent-data")) fail("RENDER_VOLUME_MISMATCH");
  const netConfigMounts = (app.volumes ?? []).filter((mount) => mount.target === "/net-config");
  if (netConfigMounts.length !== 1 || netConfigMounts[0]!.source !== "personal-agent-easytier") fail("RENDER_VOLUME_MISMATCH");
  // The browser sidecar keeps its profile/login state on the dedicated personal-agent-browser
  // volume and — like the easytier sidecar — must never mount the data volume.
  if ((browser.volumes ?? []).some((mount) => mount.source === "personal-agent-data")) fail("RENDER_VOLUME_MISMATCH");
  const profileMounts = (browser.volumes ?? []).filter((mount) => mount.target === "/browser-profile");
  if (profileMounts.length !== 1 || profileMounts[0]!.source !== "personal-agent-browser") fail("RENDER_VOLUME_MISMATCH");

  // Compose adds only its implicit default network; a named network means the file set drifted
  // from the single-service base stack.
  for (const [key, network] of Object.entries(config.networks)) {
    if (key !== "default") fail("RENDER_NETWORK_MISMATCH");
    if (network.name !== undefined && network.name !== `${options.projectName}_default`) fail("RENDER_NETWORK_MISMATCH");
  }

  // The app must never be reachable from the LAN/公网 directly (spec 02): publishing is only
  // sanctioned when every mapping binds a loopback host ip — EXCEPT the easytier encrypted-transport
  // listener (target 11010 tcp/udp), which is the network's public onboarding port by design and
  // carries no Aster API traffic. Any other non-loopback or wildcard binding is unsanctioned.
  for (const [serviceKey, service] of Object.entries(config.services)) {
    for (const port of service.ports ?? []) {
      const hostIp = port.host_ip ?? "";
      const loopback = hostIp.startsWith("127.") || hostIp === "::1" || hostIp === "localhost";
      const easytierListener = serviceKey === "easytier" && Number(port.target) === 11010;
      if (!loopback && !easytierListener) fail("RENDER_PUBLISHED_PORT");
    }
  }

  // Boundaries the base Compose file pins and a per-environment override must not weaken.
  if (!app.cap_drop?.includes("ALL")) fail("RENDER_BOUNDARY_MISMATCH");
  if (!app.security_opt?.includes("no-new-privileges:true")) fail("RENDER_BOUNDARY_MISMATCH");
  // The app joins the sidecar's namespace; its in-namespace bind exposes nothing on the host.
  if (app.network_mode !== "service:easytier") fail("RENDER_BOUNDARY_MISMATCH");
  // The browser sidecar shares the same namespace so its loopback-only CDP endpoint (9222) is
  // reachable by the app without any host publish — the generic port check above already rejects
  // any non-loopback publish on it, and it must declare no ports at all.
  if (browser.network_mode !== "service:easytier") fail("RENDER_BOUNDARY_MISMATCH");
  if ((browser.ports ?? []).length !== 0) fail("RENDER_PUBLISHED_PORT");

  return {
    status: "render-matches-environment",
    environment: environment.environment,
    composeProject: config.name,
    productionAdmission: "not-evaluated",
  };
}
