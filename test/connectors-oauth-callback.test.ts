import assert from "node:assert/strict";
import test from "node:test";
import { readConnectorsConfig, resolveDefaultOAuthRedirectBase } from "../src/config.js";
import { ConnectorError } from "../src/connectors/errors.js";
import { ConnectorOAuth } from "../src/connectors/oauth.js";
import type { SecretProvider } from "../src/connectors/secrets.js";

const noSecrets: SecretProvider = {
  read: () => Promise.reject(new ConnectorError("CONNECTOR_SECRET_MISSING", "no secrets in this test")),
  readOptional: () => Promise.resolve(undefined),
  readText: () => Promise.reject(new ConnectorError("CONNECTOR_SECRET_MISSING", "no secrets in this test")),
  masterKey: () => Promise.resolve(Buffer.alloc(32)),
};

test("CONNECTOR_OAUTH_REDIRECT_BASE wins over ASTER_NET_PEER_URL", () => {
  const config = readConnectorsConfig({
    CONNECTOR_OAUTH_REDIRECT_BASE: "https://aster.example/",
    ASTER_NET_PEER_URL: "tcp://43.138.154.136:11010",
    ASTER_PUBLIC_IP: "203.0.113.5",
  });
  assert.equal(config.redirectBaseUrl, "https://aster.example");
  assert.equal(
    resolveDefaultOAuthRedirectBase({
      CONNECTOR_OAUTH_REDIRECT_BASE: "https://aster.example/",
      ASTER_NET_PEER_URL: "tcp://43.138.154.136:11010",
    }),
    "https://aster.example",
  );
});

test("ASTER_NET_PEER_URL host becomes the callback base on the default port", () => {
  assert.equal(
    resolveDefaultOAuthRedirectBase({ ASTER_NET_PEER_URL: "tcp://43.138.154.136:11010" }),
    "http://43.138.154.136:8787",
  );
  assert.equal(
    readConnectorsConfig({ ASTER_NET_PEER_URL: "tcp://43.138.154.136:11010" }).redirectBaseUrl,
    "http://43.138.154.136:8787",
  );
});

test("ASTER_WEB_PORT is the published port in the callback base", () => {
  assert.equal(
    resolveDefaultOAuthRedirectBase({
      ASTER_NET_PEER_URL: "tcp://43.138.154.136:11010",
      ASTER_WEB_PORT: "18787",
    }),
    "http://43.138.154.136:18787",
  );
  assert.equal(
    readConnectorsConfig({
      ASTER_NET_PEER_URL: "tcp://43.138.154.136:11010",
      ASTER_WEB_PORT: "18787",
    }).redirectBaseUrl,
    "http://43.138.154.136:18787",
  );
});

test("ASTER_PUBLIC_IP wins over ASTER_NET_PEER_URL", () => {
  assert.equal(resolveDefaultOAuthRedirectBase({ ASTER_PUBLIC_IP: "203.0.113.5" }), "http://203.0.113.5:8787");
  assert.equal(
    resolveDefaultOAuthRedirectBase({
      ASTER_PUBLIC_IP: "203.0.113.5",
      ASTER_NET_PEER_URL: "tcp://43.138.154.136:11010",
    }),
    "http://203.0.113.5:8787",
  );
});

test("a loopback peer URL is ignored and falls back to loopback on the web port", () => {
  for (const peerUrl of ["tcp://127.0.0.1:11010", "udp://localhost:11010", "tcp://0.0.0.0:11010", "tcp://[::1]:11010"]) {
    assert.equal(resolveDefaultOAuthRedirectBase({ ASTER_NET_PEER_URL: peerUrl }), "http://127.0.0.1:8787", peerUrl);
  }
  assert.equal(
    readConnectorsConfig({ ASTER_NET_PEER_URL: "tcp://127.0.0.1:11010" }).redirectBaseUrl,
    "http://127.0.0.1:8787",
  );
});

test("no env falls back to loopback on the web port", () => {
  assert.equal(resolveDefaultOAuthRedirectBase({}), "http://127.0.0.1:8787");
  assert.equal(readConnectorsConfig({}).redirectBaseUrl, "http://127.0.0.1:8787");
  assert.equal(resolveDefaultOAuthRedirectBase({}, 18787), "http://127.0.0.1:18787");
});

test("peer URL without a scheme still yields its host", () => {
  assert.equal(
    resolveDefaultOAuthRedirectBase({ ASTER_NET_PEER_URL: "43.138.154.136:11010" }),
    "http://43.138.154.136:8787",
  );
  assert.equal(
    resolveDefaultOAuthRedirectBase({ ASTER_NET_PEER_URL: "udp://relay.example.com:11010" }),
    "http://relay.example.com:8787",
  );
});

test("appConfig reports the resolved base plus the callback path", async () => {
  for (const [env, base] of [
    [{ ASTER_NET_PEER_URL: "tcp://43.138.154.136:11010" }, "http://43.138.154.136:8787"],
    [{ ASTER_PUBLIC_IP: "203.0.113.5", ASTER_WEB_PORT: "18787" }, "http://203.0.113.5:18787"],
    [{}, "http://127.0.0.1:8787"],
  ] as const) {
    const oauth = new ConnectorOAuth({ secrets: noSecrets, config: readConnectorsConfig(env) });
    const app = await oauth.appConfig("github");
    assert.equal(app.callbackUrl, `${base}/api/v1/connectors/oauth/callback`);
    assert.equal(oauth.redirectUri(), `${base}/api/v1/connectors/oauth/callback`);
  }
});
