import { useEffect, useState } from "react";
import { CloudOff, Loader2 } from "lucide-react";
import { useWorkspaceStore } from "@/store/workspace-store";

export function ConnectionNotice({ compact = false }: { compact?: boolean }) {
  const status = useWorkspaceStore((s) => s.connectionStatus);
  const retry = useWorkspaceStore((s) => s.retryWorkspaceConnection);
  const [showProgress, setShowProgress] = useState(false);

  useEffect(() => {
    if (status !== "reconnecting") {
      setShowProgress(false);
      return;
    }
    // A normal foreground refresh usually finishes before an indicator is useful.
    const timer = window.setTimeout(() => setShowProgress(true), 350);
    return () => window.clearTimeout(timer);
  }, [status]);

  if (status === "offline") {
    return (
      <button
        type="button"
        aria-label="实时消息未连接，点按重试"
        className={`inline-flex min-h-11 shrink-0 items-center justify-center gap-1 text-xs font-medium text-accent active:bg-accent-soft ${
          compact ? "rounded-xl px-1" : "w-full border-b border-[var(--dl-border)] bg-surface"
        }`}
        onClick={retry}
      >
        <CloudOff aria-hidden size={14} />
        {!compact && <span className="text-muted">实时消息未连接 ·</span>}
        重新连接
      </button>
    );
  }

  if (status !== "reconnecting" || !showProgress) return null;
  return (
    <span
      role="status"
      className={`inline-flex shrink-0 items-center justify-center gap-1 bg-accent-soft text-accent ${
        compact ? "rounded-full px-2 py-1 text-[11px]" : "w-full py-1.5 text-xs"
      }`}
    >
      <Loader2 aria-hidden size={12} className="animate-spin motion-reduce:animate-none" />
      {compact ? "正在重连" : "正在重新连接实时消息…"}
    </span>
  );
}
