import assert from "node:assert/strict";
import test from "node:test";
import {
  InMemoryCursorStore,
  SqliteTriggerStore,
  normalizeInboundWebhook,
  pollCalendarUpcoming,
  pollChatDelta,
  pollMailDelta,
  pollWebpageDiff,
  runWebhookPullOnce,
  WebhookInboxClient,
  type InboxDelivery,
  type TriggerEvent,
} from "../src/runtime/triggers/index.js";
import { diffLines, extractWebpageText } from "../src/runtime/triggers/webpage-diff.js";
import { clock, errorCode, jsonResponse } from "./watchers.testkit.js";

const signal = new AbortController().signal;
const time = clock();

function fakeFetch(handler: (input: string, init?: RequestInit) => Response | Promise<Response>): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init)) as typeof fetch;
}

function htmlPage(body: string): string {
  return `<!doctype html><html><head><title>t</title><style>body{color:red}</style>`
    + `<script>var x = "${body.length}"; window.track()</script></head>`
    + `<body><main><p>${body}</p></main><script>var y=1</script></body></html>`;
}

// ---------------------------------------------------------------- webpage diff

test("webpage diff refuses non-public targets before any fetch", async () => {
  const store = new InMemoryCursorStore();
  const called: string[] = [];
  const fetchImpl = fakeFetch((url) => {
    called.push(url);
    return new Response(htmlPage("x"));
  });
  for (const url of [
    "http://localhost/feed",
    "http://127.0.0.1/",
    "http://10.0.0.4/internal",
    "http://[::1]/",
    "file:///etc/passwd",
    "https://user:pass@example.com/",
    "https://example.com:8443/page",
    "http://printer.internal/status",
    "http://host.local/x",
    "ftp://example.com/file",
  ]) {
    await assert.rejects(
      pollWebpageDiff({ target: { id: "t", url }, store, fetch: fetchImpl, now: time.now, signal }),
      (error) => errorCode(error) === "TRIGGER_TARGET_INVALID",
    );
  }
  assert.equal(called.length, 0);
});

test("webpage diff: baseline is silent, unchanged hash emits zero events", async () => {
  const store = new InMemoryCursorStore();
  const fetchImpl = fakeFetch(() => new Response(htmlPage("release v1 available")));
  const target = { id: "changelog", url: "https://example.com/changelog" };

  const first = await pollWebpageDiff({ target, store, fetch: fetchImpl, now: time.now, signal });
  assert.equal(first.changed, false);
  assert.equal(first.baseline, true);

  const second = await pollWebpageDiff({ target, store, fetch: fetchImpl, now: time.now, signal });
  assert.equal(second.changed, false);
  assert.equal(second.baseline, false);
  assert.equal("event" in second, false);
});

test("webpage diff emits a deterministic event on real change", async () => {
  const store = new InMemoryCursorStore();
  let body = htmlPage("release v1 available");
  const fetchImpl = fakeFetch(() => new Response(body));
  const target = { id: "changelog", url: "https://example.com/changelog", label: "发布页" };

  await pollWebpageDiff({ target, store, fetch: fetchImpl, now: time.now, signal });
  body = htmlPage("release v2 available with fixes");
  const result = await pollWebpageDiff({ target, store, fetch: fetchImpl, now: time.now, signal });

  assert.equal(result.changed, true);
  if (!result.changed) return;
  assert.equal(result.event.type, "poll.webpage_diff");
  assert.match(result.event.dedupeKey, /^webpage:changelog:[0-9a-f]{64}$/);
  assert.equal(typeof result.event.facts.previousHash, "string");
  assert.match(result.event.text, /发布页 有更新/);
  assert.match(result.event.text, /v2/);
});

test("webpage diff ignores script/style churn that does not change text", async () => {
  const store = new InMemoryCursorStore();
  let script = "a()";
  const fetchImpl = fakeFetch(() => new Response(
    `<html><body><p>stable content</p><script>${script}</script><style>.a{color:blue}</style></body></html>`,
  ));
  const target = { id: "p", url: "https://example.com/page" };
  await pollWebpageDiff({ target, store, fetch: fetchImpl, now: time.now, signal });
  script = "b();track();moreNoise()";
  const result = await pollWebpageDiff({ target, store, fetch: fetchImpl, now: time.now, signal });
  assert.equal(result.changed, false);
});

test("a redirect to a non-public host is refused mid-chain", async () => {
  const store = new InMemoryCursorStore();
  const fetchImpl = fakeFetch((url) => url.includes("landing")
    ? new Response(null, { status: 302, headers: { location: "http://localhost/admin" } })
    : new Response(htmlPage("x")));
  await assert.rejects(
    pollWebpageDiff({ target: { id: "r", url: "https://example.com/landing" }, store, fetch: fetchImpl, now: time.now, signal }),
    (error) => errorCode(error) === "TRIGGER_TARGET_INVALID",
  );
});

test("an over-limit page body is refused", async () => {
  const store = new InMemoryCursorStore();
  const fetchImpl = fakeFetch(() => new Response("tiny", {
    status: 200,
    headers: { "content-length": String(600 * 1024) },
  }));
  await assert.rejects(
    pollWebpageDiff({ target: { id: "big", url: "https://example.com/big" }, store, fetch: fetchImpl, now: time.now, signal }),
    (error) => errorCode(error) === "TRIGGER_PAYLOAD_INVALID",
  );
});

test("extractWebpageText strips noise and diffLines names the changed span", () => {
  const lines = extractWebpageText("<p>one</p><p>two</p><p>three</p>");
  assert.deepEqual(lines, ["one", "two", "three"]);
  const diff = diffLines(["one", "two", "three"], ["one", "TWO!", "three"]);
  assert.deepEqual([...diff.added], ["TWO!"]);
  assert.deepEqual([...diff.removed], ["two"]);
  // An appended line extends the changed span; the suffix that no longer matches joins the diff.
  const grown = diffLines(["one", "two", "three"], ["one", "TWO!", "three", "four"]);
  assert.deepEqual([...grown.added], ["TWO!", "three", "four"]);
  assert.deepEqual([...grown.removed], ["two", "three"]);
});

// ------------------------------------------------------------- connector polls

function gmailProfile(historyId: string): Response {
  return jsonResponse({ historyId });
}

test("gmail delta: first poll baselines historyId without replaying mail", async () => {
  const store = new InMemoryCursorStore();
  const urls: string[] = [];
  const fetchImpl = fakeFetch((url) => {
    urls.push(url);
    return gmailProfile("9000");
  });
  const result = await pollMailDelta({
    provider: "gmail", account: "me", token: "t", store, fetch: fetchImpl, now: time.now, signal,
  });
  assert.equal(result.baseline, true);
  assert.equal(result.events.length, 0);
  assert.equal(store.get("mail:gmail:me"), "9000");
  assert.equal(urls.length, 1);
  assert.match(urls[0] ?? "", /\/profile$/);
});

test("gmail delta emits bounded events and advances the history cursor", async () => {
  const store = new InMemoryCursorStore();
  store.set("mail:gmail:me", "9000", time.iso());
  const fetchImpl = fakeFetch((url) => {
    if (url.includes("/history?")) {
      return jsonResponse({
        historyId: "9050",
        history: [{ messagesAdded: [{ message: { id: "m1" } }, { message: { id: "m2" } }] }],
      });
    }
    const id = url.match(/messages\/(\w+)\?/)?.[1] ?? "m?";
    return jsonResponse({
      id,
      snippet: `snippet-${id}`,
      internalDate: "1762900000000",
      payload: { headers: [{ name: "From", value: "a@b.com" }, { name: "Subject", value: `sub-${id}` }] },
    });
  });
  const result = await pollMailDelta({
    provider: "gmail", account: "me", token: "t", store, fetch: fetchImpl, now: time.now, signal,
  });
  assert.equal(result.events.length, 2);
  assert.deepEqual(
    result.events.map((event) => event.dedupeKey),
    ["mail:gmail:m1", "mail:gmail:m2"],
  );
  assert.equal(result.events[0]?.type, "poll.connector_delta");
  assert.equal(result.events[0]?.facts.from, "a@b.com");
  assert.equal(store.get("mail:gmail:me"), "9050");
});

test("a stale gmail historyId re-baselines instead of failing", async () => {
  const store = new InMemoryCursorStore();
  store.set("mail:gmail:me", "1", time.iso());
  const fetchImpl = fakeFetch((url) => url.includes("/history?")
    ? new Response("gone", { status: 404 })
    : gmailProfile("12000"));
  const result = await pollMailDelta({
    provider: "gmail", account: "me", token: "t", store, fetch: fetchImpl, now: time.now, signal,
  });
  assert.equal(result.baseline, true);
  assert.equal(store.get("mail:gmail:me"), "12000");
});

test("outlook delta baselines on deltaLink then emits on change", async () => {
  const store = new InMemoryCursorStore();
  const link = "https://graph.example/delta-token-1";
  const fetchImpl = fakeFetch(() => jsonResponse({
    value: [],
    "@odata.deltaLink": link,
  }));
  const first = await pollMailDelta({
    provider: "outlook", account: "me", token: "t", store, fetch: fetchImpl, now: time.now, signal,
  });
  assert.equal(first.baseline, true);
  assert.equal(store.get("mail:outlook:me"), link);

  const deltaFetch = fakeFetch((url) => {
    assert.equal(url, link);
    return jsonResponse({
      "@odata.deltaLink": "https://graph.example/delta-token-2",
      value: [{
        id: "AAMk-msg-9",
        subject: "季度规划",
        from: { emailAddress: { address: "boss@corp.example" } },
        bodyPreview: "下周会议材料…",
        receivedDateTime: "2026-11-12T03:00:00Z",
      }],
    });
  });
  const second = await pollMailDelta({
    provider: "outlook", account: "me", token: "t", store, fetch: deltaFetch, now: time.now, signal,
  });
  assert.equal(second.events.length, 1);
  assert.equal(second.events[0]?.dedupeKey, "mail:outlook:AAMk-msg-9");
  assert.equal(second.events[0]?.facts.subject, "季度规划");
  assert.equal(store.get("mail:outlook:me"), "https://graph.example/delta-token-2");
});

test("recorded connector events dedupe at the sqlite store", () => {
  const store = new SqliteTriggerStore(":memory:");
  try {
    const event: TriggerEvent = {
      type: "poll.connector_delta",
      dedupeKey: "mail:gmail:m1",
      occurredAt: time.iso(),
      facts: { provider: "gmail" },
      text: "新邮件 a@b.com：sub",
    };
    assert.equal(store.record(event, time.iso()), true);
    assert.equal(store.record(event, time.iso()), false);
    assert.equal(store.count(), 1);
  } finally {
    store.close();
  }
});

test("calendar upcoming fires inside the lead window and ignores the rest", async () => {
  const now = time.now();
  const soon = new Date(now.getTime() + 10 * 60_000).toISOString();
  const later = new Date(now.getTime() + 90 * 60_000).toISOString();
  const fetchImpl = fakeFetch((url) => {
    assert.match(url, /timeMin=/);
    assert.match(url, /timeMax=/);
    return jsonResponse({
      items: [
        { id: "evt1", summary: "设计评审", start: { dateTime: soon }, htmlLink: "https://calendar.example/evt1" },
        { id: "evt2", summary: "远会", start: { dateTime: later } },
      ],
    });
  });
  const result = await pollCalendarUpcoming({
    provider: "google", token: "t", leadMinutes: 15, fetch: fetchImpl, now: time.now, signal,
  });
  assert.equal(result.events.length, 1);
  const event = result.events[0];
  assert.equal(event?.type, "time.calendar_upcoming");
  assert.equal(event?.dedupeKey, "cal:google:evt1:15m");
  assert.equal(event?.facts.minutesUntilStart, 10);
  assert.match(event?.text ?? "", /设计评审/);
});

test("feishu calendar requires a calendar id", async () => {
  await assert.rejects(
    pollCalendarUpcoming({ provider: "feishu", token: "t", fetch: fakeFetch(() => jsonResponse({})), now: time.now, signal }),
    (error) => errorCode(error) === "TRIGGER_TARGET_INVALID",
  );
});

test("slack chat delta: baseline then keyword-filtered delivery", async () => {
  const store = new InMemoryCursorStore();
  const baselineFetch = fakeFetch(() => jsonResponse({ ok: true, messages: [{ ts: "1700.0001", user: "U1", text: "hi" }] }));
  const first = await pollChatDelta({
    provider: "slack", channelId: "C1", token: "t", store, fetch: baselineFetch, now: time.now, signal,
  });
  assert.equal(first.baseline, true);
  assert.equal(store.get("chat:slack:C1"), "1700.0001");

  const deltaFetch = fakeFetch((url) => {
    assert.match(url, /oldest=1700\.0001/);
    return jsonResponse({
      ok: true,
      messages: [
        { ts: "1700.0003", user: "U2", text: "deploy 已上线" },
        { ts: "1700.0002", user: "U3", text: "中午吃啥" },
        { ts: "1700.0004", bot_id: "B1", text: "deploy done" },
      ],
    });
  });
  const result = await pollChatDelta({
    provider: "slack", channelId: "C1", token: "t", store,
    includeKeywords: ["deploy"], fetch: deltaFetch, now: time.now, signal,
  });
  assert.deepEqual(result.events.map((event) => event.dedupeKey), ["chat:slack:C1:1700.0003"]);
  assert.match(result.events[0]?.text ?? "", /deploy 已上线/);
  // The cursor advances past every fetched message, filtered or not.
  assert.equal(store.get("chat:slack:C1"), "1700.0004");
});

test("discord chat delta orders ascending and filters mentions", async () => {
  const store = new InMemoryCursorStore();
  store.set("chat:discord:D1", "100", time.iso());
  const fetchImpl = fakeFetch((url) => {
    assert.match(url, /after=100/);
    return jsonResponse([
      { id: "102", author: { username: "nora" }, content: "hello" },
      { id: "101", author: { username: "koko", bot: false }, content: "@koko look" },
      { id: "103", author: { username: "botty", bot: true }, content: "@koko auto" },
    ]);
  });
  const result = await pollChatDelta({
    provider: "discord", channelId: "D1", token: "t", store, mention: "@koko",
    fetch: fetchImpl, now: time.now, signal,
  });
  assert.deepEqual(result.events.map((event) => event.dedupeKey), ["chat:discord:D1:101"]);
  assert.equal(store.get("chat:discord:D1"), "103");
});

// ---------------------------------------------------------------- webhook pull

function delivery(id: string, event: string, payload: unknown, deliveryId?: string): InboxDelivery {
  return {
    id,
    hookId: "github",
    event,
    deliveryId,
    receivedAt: time.iso(),
    payload: payload as Record<string, unknown>,
  };
}

test("inbox client sends bearer auth and composes pull/ack URLs", async () => {
  const seen: { url: string; auth: string; method: string; body?: string }[] = [];
  const fetchImpl = fakeFetch((url, init) => {
    seen.push({ url, auth: String((init?.headers as Record<string, string>)?.authorization), method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : undefined });
    if (url.includes("/pull")) return jsonResponse({ events: [] });
    return jsonResponse({ ok: true, acked: 2 });
  });
  const client = new WebhookInboxClient({ url: "https://relay.example.com/", token: "pull-tok", waitMs: 25_000, fetch: fetchImpl });
  await client.pull(signal);
  const acked = await client.ack(["7", "8"], signal);
  assert.equal(acked, 2);
  assert.match(seen[0]?.url ?? "", /^https:\/\/relay\.example\.com\/v1\/inbox\/pull\?waitMs=25000&limit=100$/);
  assert.equal(seen[0]?.auth, "Bearer pull-tok");
  assert.equal(seen[1]?.method, "POST");
  assert.equal(seen[1]?.body, JSON.stringify({ ids: ["7", "8"] }));
});

test("pull → persist → ack delivers every event once", async () => {
  const store = new SqliteTriggerStore(":memory:");
  try {
    const deliveries = [
      delivery("11", "github.pull_request", { repository: { full_name: "o/r" }, action: "closed" }, "guid-1"),
      delivery("12", "generic", { hello: "world" }),
    ];
    const ackCalls: string[][] = [];
    const client = {
      pull: async () => deliveries,
      ack: async (ids: readonly string[]) => { ackCalls.push([...ids]); return ids.length; },
    } as unknown as WebhookInboxClient;
    const result = await runWebhookPullOnce({
      client,
      signal,
      now: time.now,
      log: () => {},
      onEvent: (event) => { store.record(event, time.iso()); },
    });
    assert.deepEqual({ ok: result.ok, pulled: result.pulled, delivered: result.delivered, acked: result.acked },
      { ok: true, pulled: 2, delivered: 2, acked: 2 });
    assert.deepEqual(ackCalls, [["11", "12"]]);
    assert.equal(store.count(), 2);
  } finally {
    store.close();
  }
});

test("a handler crash leaves the unacked event for redelivery and dedupe absorbs it", async () => {
  const store = new SqliteTriggerStore(":memory:");
  try {
    const deliveries = [delivery("1", "generic", {}), delivery("2", "generic", {})];
    const ackCalls: string[][] = [];
    const client = {
      pull: async () => deliveries,
      ack: async (ids: readonly string[]) => { ackCalls.push([...ids]); return ids.length; },
    } as unknown as WebhookInboxClient;

    let calls = 0;
    const crashResult = await runWebhookPullOnce({
      client, signal, now: time.now, log: () => {},
      onEvent: (event) => {
        calls += 1;
        store.record(event, time.iso());
        if (calls === 2) throw new Error("crash after persist");
      },
    });
    assert.equal(crashResult.delivered, 1);
    assert.deepEqual(ackCalls, [["1"]]);

    // Redelivery of the same batch: the persisted row dedupes, the lost one persists now.
    const replay = await runWebhookPullOnce({
      client, signal, now: time.now, log: () => {},
      onEvent: (event) => { store.record(event, time.iso()); },
    });
    assert.equal(replay.delivered, 2);
    assert.equal(store.count(), 2);
  } finally {
    store.close();
  }
});

test("inbound normalization prefers producer idempotency ids", () => {
  const gh = normalizeInboundWebhook(
    delivery("9", "github.pull_request", { repository: { full_name: "o/r" }, action: "closed" }, "guid-abc"),
    time.now(),
  );
  assert.equal(gh.dedupeKey, "webhook:github:guid-abc");
  assert.equal(gh.facts.repo, "o/r");

  const slack = normalizeInboundWebhook(
    delivery("8", "slack.event", { event_id: "Ev123", event: { type: "message", channel: "C9" } }),
    time.now(),
  );
  assert.equal(slack.dedupeKey, "webhook:slack:Ev123");
  assert.equal(slack.facts.channel, "C9");

  const generic = normalizeInboundWebhook(delivery("7", "generic", {}), time.now());
  assert.equal(generic.dedupeKey, "webhook:github:7");
  assert.equal(generic.facts.source, "generic");
});

test("a relay outage reports TRIGGER_RELAY_DOWN and delivers nothing", async () => {
  const client = {
    pull: async () => { throw Object.assign(new Error("down"), { code: "TRIGGER_RELAY_DOWN" }); },
    ack: async () => 0,
  } as unknown as WebhookInboxClient;
  const result = await runWebhookPullOnce({ client, signal, log: () => {}, onEvent: () => {} });
  assert.equal(result.ok, false);
  assert.equal(result.code, "TRIGGER_RELAY_DOWN");
  assert.equal(result.delivered, 0);
});
