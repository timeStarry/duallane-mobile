import { useState } from "react";
import { LogOut } from "lucide-react";
import { useWorkspaceStore, type V1Conversation } from "@/store/workspace-store";

export function LeaveGroupAction({ conversation }: { conversation: V1Conversation }) {
  const leaveGroup = useWorkspaceStore((s) => s.leaveGroup);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  async function leave() {
    if (busy) return;
    setBusy(true);
    setError(false);
    try {
      await leaveGroup(conversation.id);
    } catch {
      setError(true);
      setBusy(false);
    }
  }

  if (!confirm) {
    return (
      <button
        type="button"
        className="flex min-h-11 w-full items-center justify-center gap-2 rounded-xl bg-danger-soft text-[14px] font-semibold text-danger"
        onClick={() => setConfirm(true)}
      >
        <LogOut size={16} />退出群聊
      </button>
    );
  }
  return (
    <div className="space-y-3 rounded-xl bg-danger-soft p-3" aria-busy={busy}>
      <p className="break-words text-sm font-medium text-text">退出群聊「{conversation.title}」后，你将无法继续查看群消息。</p>
      {error && <p role="alert" className="text-[13px] text-danger">未能退出群聊，请重试。</p>}
      <div className="flex gap-2">
        <button type="button" disabled={busy} className="h-11 flex-1 rounded-xl bg-surface text-sm font-medium text-text"
          onClick={() => { setConfirm(false); setError(false); }}>
          取消
        </button>
        <button type="button" disabled={busy} className="h-11 flex-1 rounded-xl bg-surface text-sm font-semibold text-danger"
          onClick={() => void leave()}>
          {busy ? "正在退出…" : "确认退出"}
        </button>
      </div>
    </div>
  );
}
