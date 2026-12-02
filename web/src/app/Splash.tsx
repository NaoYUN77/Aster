import { PikoLogo } from "@/components/PikoLogo";

export function Splash() {
  return (
    <div className="flex h-full items-center justify-center bg-stage text-foreground">
      <div className="flex flex-col items-center gap-3">
        <PikoLogo mode="thinking" size={44} className="text-foreground" />
        <p className="font-mono text-xs text-text-muted">Piko 正在启动…</p>
      </div>
    </div>
  );
}
