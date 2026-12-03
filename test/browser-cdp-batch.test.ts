/**
 * Track C / P1-1 回归：
 * - snapshot() 批量几何采集：DOM.resolveNode 并行解析 + 单次 Runtime.callFunctionOn
 *   页面内 getBoundingClientRect()，不再对交互元素串行 DOM.getBoxModel；
 *   批采失败时按元素回退 getBoxModel，返回结构（@eN / role / name / value / x,y）不变。
 * - typeText() 快速路径：纯文本单次 Input.insertText；\n/\t/\b 仍产生真实按键事件。
 * - humanize typing:"insert"：人类化开启时也可整段 insertText。
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  CdpBrowserClient,
  type WebSocketLike,
} from "../src/browser/cdp-client.js";
import { humanizedTypeText, type HumanizedMouseDriver } from "../src/browser/humanize.js";

type Sent = { id: number; method: string; params: Record<string, unknown> };

type Responder = (params: Record<string, unknown>) => unknown;

function quadForCenter(cx: number, cy: number, w = 10, h = 10): number[] {
  const l = cx - w / 2;
  const t = cy - h / 2;
  return [l, t, l + w, t, l + w, t + h, l, t + h];
}

function makeClient(handlers: Record<string, Responder>): {
  client: CdpBrowserClient;
  sent: Sent[];
} {
  const sent: Sent[] = [];
  let onMessage: ((event: { data: unknown }) => void) | null = null;
  const fakeSocket: WebSocketLike = {
    readyState: 1,
    onopen: null,
    get onmessage() {
      return onMessage;
    },
    set onmessage(fn) {
      onMessage = fn;
    },
    onclose: null,
    onerror: null,
    send(raw: string) {
      const msg = JSON.parse(raw) as Sent;
      sent.push(msg);
      queueMicrotask(() => {
        try {
          const handler = handlers[msg.method];
          const result = handler === undefined ? {} : handler(msg.params);
          onMessage?.({ data: JSON.stringify({ id: msg.id, result }) });
        } catch (error) {
          // A throwing handler emulates a CDP protocol-level failure.
          onMessage?.({
            data: JSON.stringify({
              id: msg.id,
              error: { message: error instanceof Error ? error.message : String(error), code: -32000 },
            }),
          });
        }
      });
    },
    close() {},
  };

  const client = new CdpBrowserClient({
    endpoint: "ws://127.0.0.1:9222/devtools/browser/test",
    fetchImpl: (async () =>
      new Response(
        JSON.stringify([
          {
            id: "page_1",
            type: "page",
            url: "https://example.com",
            title: "Example",
            webSocketDebuggerUrl: "ws://127.0.0.1:9222/page/1",
          },
        ]),
        { status: 200 },
      )) as typeof fetch,
    webSocketFactory: () => fakeSocket,
  });
  return { client, sent };
}

const BASE_HANDLERS: Record<string, Responder> = {
  "Target.attachToTarget": () => ({ sessionId: "sess_1" }),
  "Page.getLayoutMetrics": () => ({
    cssLayoutViewport: { clientWidth: 1280, clientHeight: 800 },
  }),
  "Runtime.evaluate": () => ({ result: { value: "https://example.com" } }),
};

const AX_TREE = {
  nodes: [
    { backendDOMNodeId: 50, role: { value: "RootWebArea" }, name: { value: "root" } },
    { backendDOMNodeId: 101, role: { value: "button" }, name: { value: "Submit" } },
    { ignored: true, backendDOMNodeId: 102, role: { value: "link" }, name: { value: "ignored" } },
    { backendDOMNodeId: 103, role: { value: "link" }, name: { value: "Docs" } },
    { backendDOMNodeId: 104, role: { value: "textbox" }, name: { value: "Email" }, value: { value: "me@x.com" } },
    { role: { value: "checkbox" }, name: { value: "no backend id" } },
  ],
};

function methodsOf(sent: Sent[]): string[] {
  return sent.map((m) => m.method);
}

test("P1-1: snapshot() collects element centers in one batched call — zero serial DOM.getBoxModel", async () => {
  const boxModelCalls: number[] = [];
  const { client, sent } = makeClient({
    ...BASE_HANDLERS,
    "Accessibility.getFullAXTree": () => AX_TREE,
    "DOM.resolveNode": (params) => ({
      object: { objectId: `obj-${String(params.backendNodeId)}` },
    }),
    "Runtime.callFunctionOn": (params) => {
      assert.equal(params.returnByValue, true);
      const args = params.arguments as { objectId?: string }[];
      assert.deepEqual(
        args.map((a) => a.objectId),
        ["obj-101", "obj-103", "obj-104"],
      );
      return {
        result: {
          value: [{ x: 10, y: 20 }, { x: 30, y: 40 }, { x: 50, y: 60 }],
        },
      };
    },
    "DOM.getBoxModel": (params) => {
      boxModelCalls.push(params.backendNodeId as number);
      return { model: { border: quadForCenter(0, 0) } };
    },
  });

  await client.connect();
  const elements = await client.snapshot();
  await client.close();

  assert.deepEqual(
    elements.map((e) => [e.ref, e.role, e.name, e.x, e.y]),
    [
      ["@e1", "button", "Submit", 10, 20],
      ["@e2", "link", "Docs", 30, 40],
      ["@e3", "textbox", "Email", 50, 60],
    ],
  );
  assert.equal(elements[2]!.value, "me@x.com");
  // The whole point of the batch pass: not a single getBoxModel round trip.
  assert.deepEqual(boxModelCalls, []);
  const methods = methodsOf(sent);
  assert.equal(methods.filter((m) => m === "DOM.getBoxModel").length, 0);
  assert.equal(methods.filter((m) => m === "Runtime.callFunctionOn").length, 1);
  assert.equal(methods.filter((m) => m === "DOM.resolveNode").length, 3);
  // Remote objects must not leak between snapshots.
  assert.ok(methods.includes("Runtime.releaseObjectGroup"));
  // Refs resolve through the latest snapshot map.
  assert.deepEqual(client.resolveRef("@e2"), { x: 30, y: 40 });
});

test("P1-1: snapshot() falls back to per-element DOM.getBoxModel when the batched eval fails", async () => {
  const resolvedCenters: Record<number, { x: number; y: number }> = {
    101: { x: 10, y: 20 },
    103: { x: 30, y: 40 },
    104: { x: 50, y: 60 },
  };
  const { client, sent } = makeClient({
    ...BASE_HANDLERS,
    "Accessibility.getFullAXTree": () => AX_TREE,
    "DOM.resolveNode": (params) => ({
      object: { objectId: `obj-${String(params.backendNodeId)}` },
    }),
    "Runtime.callFunctionOn": () => ({
      exceptionDetails: { text: "evaluation failed" },
    }),
    "DOM.getBoxModel": (params) => {
      const id = params.backendNodeId as number;
      const center = resolvedCenters[id]!;
      return { model: { border: quadForCenter(center.x, center.y) } };
    },
  });

  await client.connect();
  const elements = await client.snapshot();
  await client.close();

  assert.deepEqual(
    elements.map((e) => [e.ref, e.x, e.y]),
    [
      ["@e1", 10, 20],
      ["@e2", 30, 40],
      ["@e3", 50, 60],
    ],
  );
  const methods = methodsOf(sent);
  assert.equal(methods.filter((m) => m === "DOM.getBoxModel").length, 3);
});

test("P1-1: snapshot() recovers individual unresolved elements via getBoxModel", async () => {
  const { client, sent } = makeClient({
    ...BASE_HANDLERS,
    "Accessibility.getFullAXTree": () => AX_TREE,
    "DOM.resolveNode": (params) => {
      if (params.backendNodeId === 103) throw new Error("node gone");
      return { object: { objectId: `obj-${String(params.backendNodeId)}` } };
    },
    "Runtime.callFunctionOn": (params) => {
      const args = params.arguments as { objectId?: string; value?: null }[];
      assert.deepEqual(
        args.map((a) => a.objectId ?? a.value),
        ["obj-101", null, "obj-104"],
      );
      return { result: { value: [{ x: 10, y: 20 }, null, { x: 50, y: 60 }] } };
    },
    "DOM.getBoxModel": (params) => {
      assert.equal(params.backendNodeId, 103);
      return { model: { border: quadForCenter(30, 40) } };
    },
  });

  await client.connect();
  const elements = await client.snapshot();
  await client.close();

  assert.deepEqual(
    elements.map((e) => [e.ref, e.x, e.y]),
    [
      ["@e1", 10, 20],
      ["@e2", 30, 40],
      ["@e3", 50, 60],
    ],
  );
  assert.equal(sent.filter((m) => m.method === "DOM.getBoxModel").length, 1);
});

test("P1-1: typeText sends ONE Input.insertText for plain text (3x fewer calls than per-char keys)", async () => {
  const { client, sent } = makeClient({ ...BASE_HANDLERS });
  await client.connect();
  sent.length = 0;

  await client.typeText("hello world 123!");
  assert.deepEqual(methodsOf(sent), ["Input.insertText"]);
  assert.equal((sent[0]!.params as { text: string }).text, "hello world 123!");
  await client.close();
});

test("P1-1: typeText keeps real key events for Enter/Tab/Backspace inside mixed text", async () => {
  const { client, sent } = makeClient({ ...BASE_HANDLERS });
  await client.connect();
  sent.length = 0;

  await client.typeText("ab\ncd\te\b");
  const kinds = sent.map((m) =>
    m.method === "Input.insertText"
      ? `insert:${String(m.params.text)}`
      : `key:${String(m.params.key)}:${String(m.params.type)}`,
  );
  assert.deepEqual(kinds, [
    "insert:ab",
    "key:Enter:rawKeyDown",
    "key:Enter:keyUp",
    "insert:cd",
    "key:Tab:rawKeyDown",
    "key:Tab:keyUp",
    "insert:e",
    "key:Backspace:rawKeyDown",
    "key:Backspace:keyUp",
  ]);
  await client.close();
});

test("P1-1: typeChar still dispatches keyDown/char/keyUp for printable ASCII and pressKey for controls", async () => {
  const { client, sent } = makeClient({ ...BASE_HANDLERS });
  await client.connect();
  sent.length = 0;

  await client.typeChar("a");
  assert.deepEqual(
    sent.map((m) => `${String(m.params.type)}`),
    ["keyDown", "char", "keyUp"],
  );

  sent.length = 0;
  await client.typeChar("\n");
  assert.deepEqual(
    sent.map((m) => `${String(m.params.key)}:${String(m.params.type)}`),
    ["Enter:rawKeyDown", "Enter:keyUp"],
  );
  await client.close();
});

test("P1-1: humanize typing=insert fast path uses a single bulk typeText call", async () => {
  const calls: string[] = [];
  const driver: HumanizedMouseDriver = {
    viewport: { width: 1280, height: 800 },
    async dispatchMouse() {},
    async typeText(text) {
      calls.push(`bulk:${text}`);
    },
    async typeChar(ch) {
      calls.push(`char:${ch}`);
    },
    async scroll() {},
  };

  await humanizedTypeText(driver, "speedy input", {
    config: { enabled: true, typing: "insert", sleep: async () => {} },
  });
  assert.deepEqual(calls, ["bulk:speedy input"]);

  calls.length = 0;
  await humanizedTypeText(driver, "ab", {
    config: { enabled: true, typing: "char", sleep: async () => {} },
  });
  assert.deepEqual(calls, ["char:a", "char:b"]);
});
