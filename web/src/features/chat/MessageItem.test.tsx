import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { DisplayMessage } from "./display-messages";
import { MessageItem } from "./MessageItem";
import { groupMessagesWithTrailingTools } from "./MessageList";
import { ToolCallGroupCapsule } from "./ToolRow";

function displayMessage(overrides: Partial<DisplayMessage> = {}): DisplayMessage {
  return {
    id: "tool-1",
    role: "assistant",
    text: "",
    createdAt: 0,
    status: "complete",
    requestId: null,
    clientMessageId: null,
    model: null,
    errorCode: null,
    errorMessage: null,
    tool: null,
    local: false,
    steer: false,
    ...overrides,
  };
}

describe("MessageItem 工具行", () => {
  it("独立工具消息渲染 ToolRow", () => {
    const html = renderToStaticMarkup(
      <MessageItem
        message={displayMessage({
          tool: { name: "current_time", status: "done" },
        })}
        onRetry={() => {}}
      />,
    );

    expect(html).toContain("current_time");
    expect(html).toContain("完成");
    expect(html).not.toContain("无文本内容");
  });

  it("assistant 工具失败时展示失败状态", () => {
    const html = renderToStaticMarkup(
      <MessageItem
        message={displayMessage({
          tool: { name: "current_time", status: "failed" },
        })}
        onRetry={() => {}}
      />,
    );

    expect(html).toContain("current_time");
    expect(html).toContain("失败");
  });

  it("将紧邻在回复之前的工具调用归组到助手回复卡片下方渲染", () => {
    const toolMsg = displayMessage({
      id: "t1",
      tool: { name: "web_search", status: "done" },
    });
    const replyMsg = displayMessage({
      id: "a1",
      role: "assistant",
      text: "验收清单已完成。",
    });
    const grouped = groupMessagesWithTrailingTools([toolMsg, replyMsg]);
    expect(grouped).toHaveLength(1);
    expect(grouped[0]!.message.id).toBe("a1");
    expect(grouped[0]!.trailingTools).toHaveLength(1);

    const html = renderToStaticMarkup(
      <MessageItem
        message={grouped[0]!.message}
        trailingTools={grouped[0]!.trailingTools}
        onRetry={() => {}}
      />,
    );
    expect(html.indexOf("验收清单已完成")).toBeLessThan(html.indexOf("web_search"));
    expect(html).toContain('data-tool-group-capsule="true"');
  });

  it("多个工具调用默认收起为单个胶囊，展开后显示全部工具明细", () => {
    const tools = [
      displayMessage({ id: "t1", tool: { name: "http_request", status: "done" } }),
      displayMessage({ id: "t2", tool: { name: "http_request", status: "done" } }),
      displayMessage({ id: "t3", tool: { name: "watch_create", status: "done" } }),
    ];
    const reply = displayMessage({
      id: "a2",
      role: "assistant",
      text: "已开始监控。",
    });
    const grouped = groupMessagesWithTrailingTools([...tools, reply]);
    expect(grouped).toHaveLength(1);
    expect(grouped[0]!.trailingTools).toHaveLength(3);

    const collapsedHtml = renderToStaticMarkup(
      <MessageItem
        message={grouped[0]!.message}
        trailingTools={grouped[0]!.trailingTools}
        onRetry={() => {}}
      />,
    );
    expect(collapsedHtml).toContain('data-tool-group-capsule="true"');
    expect(collapsedHtml).toContain("调用了 3 个工具");
    expect(collapsedHtml).toContain("全部完成");
    expect(collapsedHtml).not.toContain('data-tool-group-list="true"');
    expect(collapsedHtml).not.toContain("watch_create");

    const expandedHtml = renderToStaticMarkup(
      <ToolCallGroupCapsule
        defaultExpanded
        tools={[
          { id: "t1", name: "http_request", status: "done" },
          { id: "t2", name: "http_request", status: "done" },
          { id: "t3", name: "watch_create", status: "done" },
        ]}
      />,
    );
    expect(expandedHtml).toContain('data-tool-group-list="true"');
    expect(expandedHtml).toContain("http_request");
    expect(expandedHtml).toContain("watch_create");
  });
});

describe("MessageItem 插话标记", () => {
  it("用户插话气泡显示「插话 · 本轮」", () => {
    const html = renderToStaticMarkup(
      <MessageItem
        message={displayMessage({
          id: "u1",
          role: "user",
          text: "补充一下",
          requestId: "steer:c1",
          steer: true,
        })}
        onRetry={() => {}}
      />,
    );

    expect(html).toContain("补充一下");
    expect(html).toContain("插话 · 本轮");
  });

  it("普通用户消息不显示插话标记", () => {
    const html = renderToStaticMarkup(
      <MessageItem
        message={displayMessage({
          id: "u1",
          role: "user",
          text: "普通消息",
          requestId: "req1",
          steer: false,
        })}
        onRetry={() => {}}
      />,
    );

    expect(html).not.toContain("插话 · 本轮");
  });
});

describe("MessageItem 后台任务与提醒卡片", () => {
  it("定时任务与监控动态以清晰卡片和来源标签渲染", () => {
    const routineHtml = renderToStaticMarkup(
      <MessageItem
        message={displayMessage({
          id: "sys-1",
          role: "system",
          hostSource: "routine",
          text: "今日 AI 简报：Model X 发布",
          createdAt: 1_760_000_000_000,
        })}
        onRetry={() => {}}
      />,
    );
    expect(routineHtml).toContain("定时任务");
    expect(routineHtml).toContain("今日 AI 简报：Model X 发布");

    const watchHtml = renderToStaticMarkup(
      <MessageItem
        message={displayMessage({
          id: "sys-2",
          role: "system",
          hostSource: "watch",
          text: "GitHub CI 通过",
          createdAt: 1_760_000_000_000,
        })}
        onRetry={() => {}}
      />,
    );
    expect(watchHtml).toContain("监控动态");
    expect(watchHtml).toContain("GitHub CI 通过");
  });
});
