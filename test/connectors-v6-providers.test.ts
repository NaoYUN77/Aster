import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readConnectorsConfig } from "../src/config.js";
import { encryptCredential } from "../src/connectors/crypto.js";
import { ConnectorError } from "../src/connectors/errors.js";
import { ConnectorOAuth } from "../src/connectors/oauth.js";
import { FileSecretProvider } from "../src/connectors/secrets.js";
import { ConnectorService } from "../src/connectors/service.js";
import { ConnectorStore, type ConnectorConnection } from "../src/connectors/store.js";
import { LocalTokenVault } from "../src/connectors/vault.js";

const KEY = "33".repeat(32);
const NOW = Date.parse("2026-11-18T00:00:00.000Z");
const BINDING = { connectionId: "", tool: "", requestId: "req-v6", ownerId: "owner" };

type CapturedRequest = { readonly url: string; readonly method: string; readonly body: string; readonly auth: string | null };

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

async function setup(handler: (request: CapturedRequest) => Response | undefined) {
  const requests: CapturedRequest[] = [];
  const fake = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const request: CapturedRequest = {
      url,
      method: (init?.method ?? "GET").toUpperCase(),
      body: String(init?.body ?? ""),
      auth: headers.get("authorization"),
    };
    requests.push(request);
    return handler(request) ?? json({}, 404);
  }) as typeof fetch;

  const directory = await mkdtemp(join(tmpdir(), "aster-v6-providers-"));
  const secretDir = join(directory, "secrets");
  await mkdir(secretDir, { recursive: true });
  await writeFile(join(secretDir, "credential_master_key"), KEY);
  const config = readConnectorsConfig({ ASTER_CONNECTOR_SECRET_DIR: secretDir });
  const store = new ConnectorStore(join(directory, "connectors.sqlite"), { now: () => new Date(NOW) });
  const secrets = new FileSecretProvider(secretDir);
  const oauth = new ConnectorOAuth({ secrets, config, fetch: fake, now: () => new Date(NOW) });
  const vault = new LocalTokenVault({ store, secrets, config, fetch: fake, now: () => new Date(NOW) });
  const service = new ConnectorService({
    store, oauth, vault, config, ownerId: "owner", dataDir: directory,
    fetch: fake, now: () => new Date(NOW), log: () => {},
  });
  return {
    requests,
    service,
    store,
    connect(provider: "feishu" | "slack" | "discord" | "spotify", slug: string, token: string): ConnectorConnection {
      const { connection } = store.create({ ownerId: "owner", provider, slug });
      store.saveCredential(connection.id, {
        ciphertext: encryptCredential(Buffer.from(KEY, "hex"), JSON.stringify({ access_token: token }), `connection:${connection.id}:oauth`),
        expiresAt: null,
      });
      store.setConnected(connection.id, { accountLabel: "user@example.test", scopes: [] });
      return connection;
    },
    async close() {
      service.close();
      store.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test("feishu chats and messages map the open-api envelope and send Bearer auth", async () => {
  const env = await setup((request) => {
    if (request.url.includes("/im/v1/chats")) {
      return json({ code: 0, msg: "ok", data: { items: [{ chat_id: "oc_1", name: "General", description: "team" }] } });
    }
    if (request.url.includes("/im/v1/messages") && request.method === "POST") {
      return json({ code: 0, data: { message_id: "om_42" } });
    }
    return undefined;
  });
  try {
    env.connect("feishu", "fs", "feishu-token");
    const chats = await env.service.listFeishuChats({}, BINDING);
    assert.deepEqual(chats, [{ id: "oc_1", name: "General", description: "team", memberCount: null }]);
    assert.equal(env.requests[0]?.auth, "Bearer feishu-token");
    assert.ok(env.requests[0]?.url.startsWith("https://open.feishu.cn/open-apis"));

    const sent = await env.service.sendFeishuMessage({ connection: "fs", chatId: "oc_1", text: "hello" }, BINDING);
    assert.deepEqual(sent, { id: "om_42" });
    const sentRequest = env.requests.at(-1);
    assert.match(sentRequest?.url ?? "", /receive_id_type=chat_id/);
    assert.match(sentRequest?.body ?? "", /"receive_id":"oc_1"/);
  } finally {
    await env.close();
  }
});

test("feishu in-band errors and input validation surface as connector codes", async () => {
  const env = await setup((request) => {
    if (request.url.includes("/im/v1/chats")) return json({ code: 99991663, msg: "scope" });
    return json({ code: 1, msg: "boom" });
  });
  try {
    env.connect("feishu", "fs", "feishu-token");
    await assert.rejects(env.service.listFeishuChats({}, BINDING),
      (error) => error instanceof ConnectorError && error.code === "CONNECTOR_SCOPE_DENIED");
    // Malformed ids are rejected locally before any request is made.
    await assert.rejects(env.service.getFeishuMessages({ chatId: "not-a-chat" }, BINDING),
      (error) => error instanceof ConnectorError && error.code === "CONNECTOR_INVALID_INPUT");
    await assert.rejects(env.service.sendFeishuMessage({ chatId: "oc_1", text: "  " }, BINDING),
      (error) => error instanceof ConnectorError && error.code === "CONNECTOR_INVALID_INPUT");
  } finally {
    await env.close();
  }
});

test("feishu docs and calendar events map create/read/update results", async () => {
  const env = await setup((request) => {
    if (request.url.endsWith("/docx/v1/documents") && request.method === "POST") {
      return json({ code: 0, data: { document: { document_id: "docnew" } } });
    }
    if (request.url.includes("/raw_content")) {
      return json({ code: 0, data: { content: "document body" } });
    }
    if (request.url.includes("/children")) {
      return json({ code: 0, data: {} });
    }
    if (request.url.includes("/calendar/v4/calendars/primary/events") && request.method === "POST") {
      return json({ code: 0, data: { event: { event_id: "evt_1" } } });
    }
    return undefined;
  });
  try {
    env.connect("feishu", "fs", "feishu-token");
    assert.deepEqual(await env.service.readFeishuDoc({ documentId: "doc1" }, BINDING),
      { documentId: "doc1", content: "document body", truncated: false });
    assert.deepEqual(await env.service.createFeishuDoc({ title: "Notes" }, BINDING),
      { documentId: "docnew", title: "Notes" });
    assert.deepEqual(await env.service.updateFeishuDoc({ documentId: "doc1", text: "more" }, BINDING),
      { documentId: "doc1", appended: true });
    assert.deepEqual(
      await env.service.createFeishuEvent({ summary: "sync", startTs: "1732000000", endTs: "1732003600" }, BINDING),
      { id: "evt_1" },
    );
    assert.equal(env.requests.at(-1)?.body.includes('"timestamp":"1732000000"'), true);
  } finally {
    await env.close();
  }
});

test("slack channels/messages map {ok:true} bodies; in-band errors map to codes", async () => {
  let failWith: string | undefined;
  const env = await setup((request) => {
    if (failWith !== undefined) return json({ ok: false, error: failWith });
    if (request.url.includes("/conversations.list")) {
      return json({ ok: true, channels: [{ id: "C01234", name: "general", is_private: false, num_members: 7 }] });
    }
    if (request.url.includes("/conversations.history")) {
      return json({ ok: true, messages: [{ ts: "1700000000.000001", user: "U1", text: "hi", type: "message" }] });
    }
    if (request.url.includes("/chat.postMessage")) return json({ ok: true, ts: "1700000001.000002" });
    if (request.url.includes("/chat.delete")) return json({ ok: true });
    return undefined;
  });
  try {
    env.connect("slack", "sl", "slack-token");
    const channels = await env.service.listSlackChannels({}, BINDING);
    assert.deepEqual(channels, [{ id: "C01234", name: "general", isPrivate: false, topic: "", memberCount: 7 }]);
    assert.equal(env.requests[0]?.auth, "Bearer slack-token");
    assert.ok(env.requests[0]?.url.startsWith("https://slack.com/api"));

    const messages = await env.service.getSlackMessages({ channel: "C01234" }, BINDING);
    assert.deepEqual(messages, [{ ts: "1700000000.000001", channel: "C01234", user: "U1", text: "hi", type: "message" }]);

    const sent = await env.service.sendSlackMessage({ channel: "C01234", text: "hey" }, BINDING);
    assert.deepEqual(sent, { ts: "1700000001.000002", channel: "C01234" });
    const deleted = await env.service.deleteSlackMessage({ channel: "C01234", ts: "1700000001.000002" }, BINDING);
    assert.deepEqual(deleted, { ts: "1700000001.000002", deleted: true });

    failWith = "channel_not_found";
    await assert.rejects(env.service.getSlackMessages({ channel: "C01234" }, BINDING),
      (error) => error instanceof ConnectorError && error.code === "CONNECTOR_UPSTREAM_NOT_FOUND");
    failWith = "ratelimited";
    await assert.rejects(env.service.listSlackChannels({}, BINDING),
      (error) => error instanceof ConnectorError && error.code === "CONNECTOR_RATE_LIMITED");
    failWith = undefined;

    await assert.rejects(env.service.sendSlackMessage({ channel: "lowercase", text: "x" }, BINDING),
      (error) => error instanceof ConnectorError && error.code === "CONNECTOR_INVALID_INPUT");

    // An expired token revokes the connection; it must be the last assertion that calls upstream.
    failWith = "invalid_auth";
    await assert.rejects(env.service.listSlackChannels({}, BINDING),
      (error) => error instanceof ConnectorError && error.code === "CONNECTOR_AUTH_EXPIRED");
  } finally {
    await env.close();
  }
});

test("discord guilds, channels and messages map REST payloads", async () => {
  const GUILD = "111111111111111111";
  const CHANNEL = "222222222222222222";
  const env = await setup((request) => {
    if (request.url.includes("/users/@me/guilds")) return json([{ id: GUILD, name: "Guild" }]);
    if (request.url.includes(`/guilds/${GUILD}/channels`)) {
      return json([
        { id: CHANNEL, name: "general", type: 0, guild_id: GUILD },
        { id: "333333333333333333", type: 1, recipients: [{}] },
      ]);
    }
    if (request.url.includes(`/channels/${CHANNEL}/messages`) && request.method === "GET") {
      return json([{ id: "444444444444444444", author: { username: "bot" }, content: "hi", timestamp: "2026-01-01T00:00:00Z", edited_timestamp: null }]);
    }
    if (request.url.includes(`/channels/${CHANNEL}/messages`) && request.method === "POST") {
      return json({ id: "555555555555555555" });
    }
    return undefined;
  });
  try {
    env.connect("discord", "dc", "discord-token");
    assert.deepEqual(await env.service.listDiscordGuilds({}, BINDING), [{ id: GUILD, name: "Guild" }]);
    assert.equal(env.requests[0]?.auth, "Bearer discord-token");

    const channels = await env.service.listDiscordChannels({ guildId: GUILD }, BINDING);
    assert.equal(channels.length, 2);
    assert.equal(channels[0]?.id, CHANNEL);
    assert.equal(channels[0]?.guildId, GUILD);
    assert.equal(channels[1]?.name, "333333333333333333"); // a nameless channel reports its id

    const messages = await env.service.getDiscordMessages({ channelId: CHANNEL }, BINDING);
    assert.deepEqual(messages, [{
      id: "444444444444444444", channelId: CHANNEL, author: "bot", content: "hi",
      timestamp: "2026-01-01T00:00:00Z", editedAt: null,
    }]);

    const sent = await env.service.sendDiscordMessage({ channelId: CHANNEL, content: "hello" }, BINDING);
    assert.deepEqual(sent, { id: "555555555555555555", channelId: CHANNEL });
  } finally {
    await env.close();
  }
});

test("spotify search and playlists map spotify envelopes", async () => {
  const env = await setup((request) => {
    if (request.url.includes("/search")) {
      return json({
        tracks: {
          items: [{
            id: "t1", name: "Song", uri: "spotify:track:t1",
            artists: [{ name: "Artist" }], album: { name: "Album" },
          }],
        },
      });
    }
    if (request.url.includes("/me/playlists")) {
      return json({
        items: [{
          id: "p1", name: "Mix", uri: "spotify:playlist:p1", public: true,
          owner: { display_name: "me" }, tracks: { total: 12 },
          external_urls: { spotify: "https://open.spotify.com/playlist/p1" },
        }],
      });
    }
    return undefined;
  });
  try {
    env.connect("spotify", "sp", "spotify-token");
    const tracks = await env.service.searchSpotify({ query: "song", type: "track" }, BINDING);
    assert.equal(env.requests[0]?.auth, "Bearer spotify-token");
    assert.ok(env.requests[0]?.url.startsWith("https://api.spotify.com/v1"));
    assert.equal(tracks.length, 1);
    assert.equal(tracks[0]?.id, "t1");
    assert.deepEqual(tracks[0]?.artists, ["Artist"]);
    assert.equal(tracks[0]?.album, "Album");

    const playlists = await env.service.listSpotifyPlaylists({}, BINDING);
    assert.equal(playlists.length, 1);
    assert.equal(playlists[0]?.id, "p1");
    assert.equal(playlists[0]?.trackCount, 12);
    assert.equal(playlists[0]?.owner, "me");
  } finally {
    await env.close();
  }
});

test("spotify playback control issues the right verb for each action", async () => {
  const env = await setup((request) => {
    if (request.url.includes("/me/player")) return new Response(null, { status: 204 });
    return undefined;
  });
  try {
    env.connect("spotify", "sp", "spotify-token");
    await env.service.controlSpotifyPlayback({ action: "pause" }, BINDING);
    const pause = env.requests.at(-1);
    assert.match(pause?.url ?? "", /\/me\/player\/pause$/);
    assert.equal(pause?.method, "PUT");

    await env.service.controlSpotifyPlayback({ action: "next" }, BINDING);
    assert.match(env.requests.at(-1)?.url ?? "", /\/me\/player\/next$/);

    await env.service.controlSpotifyPlayback({ action: "volume", volumePercent: 40 }, BINDING);
    assert.match(env.requests.at(-1)?.url ?? "", /volume\?volume_percent=40/);
  } finally {
    await env.close();
  }
});
