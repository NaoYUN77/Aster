import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { DisplayMessage } from "./display-messages";
import { captureBodyFor } from "./CaptureActions";
import { MessageItem } from "./MessageItem";

function displayMessage(overrides: Partial<DisplayMessage> = {}): DisplayMessage {
  return {
    id: "msg-1",
    role: "assistant",
    text: "这是回复内容。",
    createdAt: 1_760_000_000_000,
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

describe("captureBodyFor", () => {
  it("⭐ Golden 捕获体：verdict=good + great_answer + messageId + 双端文本", () => {
    const body = captureBodyFor(
      displayMessage({ id: "srv-42", text: "明天上午十点有评审会。" }),
      { verdict: "good", tags: ["great_answer"] },
      "帮我查下日程",
    );
    expect(body).toEqual({
      verdict: "good",
      tags: ["great_answer"],
      messageId: "srv-42",
      userInput: "帮我查下日程",
      assistantOutput: "明天上午十点有评审会。",
    });
  });

  it("👎 Bad Case 捕获体：tags + note，空 note 不下发", () => {
    const body = captureBodyFor(
      displayMessage({ id: "srv-7", text: "答非所问" }),
      { verdict: "bad", tags: ["forgot_memory", "looping"], note: "  忘了我的偏好  " },
    );
    expect(body).toEqual({
      verdict: "bad",
      tags: ["forgot_memory", "looping"],
      note: "忘了我的偏好",
      messageId: "srv-7",
      assistantOutput: "答非所问",
    });

    const noNote = captureBodyFor(
      displayMessage({ id: "srv-8", text: "x" }),
      { verdict: "bad", tags: [], note: "   " },
    );
    expect(noNote).not.toHaveProperty("note");
    expect(noNote).not.toHaveProperty("tags");
    expect(noNote).not.toHaveProperty("userInput");
  });
});

describe("MessageItem 捕获按钮", () => {
  it("已完成的助手回复渲染 ⭐/👎 两个捕获按钮", () => {
    const html = renderToStaticMarkup(
      <MessageItem
        message={displayMessage()}
        onRetry={() => {}}
        promptText="原始提问"
      />,
    );
    expect(html).toContain('data-eval-capture="true"');
    expect(html).toContain('aria-label="收入 Golden"');
    expect(html).toContain('aria-label="标记 Bad Case"');
  });

  it("失败 / 非完成态的助手回复不渲染捕获按钮", () => {
    const html = renderToStaticMarkup(
      <MessageItem
        message={displayMessage({ status: "failed", errorCode: "X", errorMessage: "y" })}
        onRetry={() => {}}
      />,
    );
    expect(html).not.toContain('data-eval-capture="true"');
  });

  it("用户消息与工具行不渲染捕获按钮", () => {
    const userHtml = renderToStaticMarkup(
      <MessageItem
        message={displayMessage({ role: "user", text: "你好" })}
        onRetry={() => {}}
      />,
    );
    expect(userHtml).not.toContain('data-eval-capture="true"');

    const toolHtml = renderToStaticMarkup(
      <MessageItem
        message={displayMessage({ tool: { name: "web_search", status: "done" } })}
        onRetry={() => {}}
      />,
    );
    expect(toolHtml).not.toContain('data-eval-capture="true"');
  });
});
