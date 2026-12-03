import { Component, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle, Home, RefreshCw } from "lucide-react";

type ErrorBoundaryProps = {
  children: ReactNode;
  onReset?: () => void;
};

type ErrorBoundaryState = {
  error: Error | null;
};

/**
 * 极简 Radical Calm 风格全局错误边界：
 * 捕获子树渲染异常并展示清晰的中文恢复卡片，杜绝未捕获异常导致页面全黑屏。
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("[Piko] UI 渲染异常已由 ErrorBoundary 捕获：", error, info.componentStack);
  }

  private handleReset = () => {
    this.setState({ error: null });
    this.props.onReset?.();
  };

  private handleReload = () => {
    window.location.reload();
  };

  override render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;

    const detail = error.message?.trim() || "未知渲染异常";

    return (
      <div
        role="alert"
        data-error-boundary="true"
        className="flex h-full min-h-screen w-full items-center justify-center bg-stage px-6 py-10 text-foreground"
      >
        <div className="w-full max-w-sm rounded-2xl border border-border bg-card p-6 text-center shadow-sm">
          <div className="mx-auto mb-3.5 flex size-11 items-center justify-center rounded-2xl border border-destructive/30 bg-destructive/10 text-destructive">
            <AlertTriangle className="size-5" aria-hidden />
          </div>
          <h1 className="text-base font-semibold tracking-tight text-foreground">
            界面遇到了意外错误
          </h1>
          <p className="mt-1.5 text-xs leading-relaxed text-text-secondary">
            已安全拦截渲染异常，你可以立即重新加载或返回对话页继续使用。
          </p>
          <p className="mt-3 truncate rounded-lg border border-hairline bg-shell px-3 py-1.5 font-mono text-[11px] text-text-muted">
            {detail}
          </p>
          <div className="mt-5 flex items-center justify-center gap-2">
            <button
              type="button"
              onClick={this.handleReload}
              className="inline-flex h-9 items-center justify-center gap-1.5 rounded-full bg-primary px-4 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90"
            >
              <RefreshCw className="size-3.5" aria-hidden />
              <span>重新加载</span>
            </button>
            <button
              type="button"
              onClick={this.handleReset}
              className="inline-flex h-9 items-center justify-center gap-1.5 rounded-full border border-border bg-stage px-4 text-xs font-medium text-foreground transition-colors hover:bg-selected"
            >
              <Home className="size-3.5" aria-hidden />
              <span>重试恢复</span>
            </button>
          </div>
        </div>
      </div>
    );
  }
}
