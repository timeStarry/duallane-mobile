import { useMemo, useState } from "react";
import { Check } from "lucide-react";
import { BottomSheet } from "@/components/BottomSheet";
import { Avatar } from "@/components/Avatar";
import { conversationRows } from "@/store/conversation-list";
import { useWorkspaceStore } from "@/store/workspace-store";
import { useNavStore } from "@/store/nav-store";

export function ForwardMessageSheet({ messageIds }: { messageIds: string[] }) {
  const close = useNavStore((s) => s.setForwardingMessageIds);
  const conversations = useWorkspaceStore((s) => s.conversations);
  const conversationOrder = useWorkspaceStore((s) => s.conversationOrder);
  const members = useWorkspaceStore((s) => s.members);
  const pinnedConversationIds = useWorkspaceStore((s) => s.pinnedConversationIds);
  const currentUserId = useWorkspaceStore((s) => s.currentUser?.id);
  const [query, setQuery] = useState("");
  const [targetId, setTargetId] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const rows = useMemo(() => conversationRows({
    conversations, conversationOrder, pinnedConversationIds, members, currentUserId, filter: "all", query,
  }), [conversations, conversationOrder, pinnedConversationIds, members, currentUserId, query]);
  const target = rows.find((row) => row.conv.id === targetId);

  async function submit() {
    if (busy || !target) return;
    setBusy(true);
    setFailed(false);
    const state = useWorkspaceStore.getState();
    try {
      await state.forwardMessage(messageIds, target.conv.id);
      if (state.sessionEpoch !== useWorkspaceStore.getState().sessionEpoch) return;
      const nav = useNavStore.getState();
      if (nav.forwardingMessageIds === messageIds) {
        close(null);
        nav.setSelectionIds(null);
      }
      nav.showToast("已转发到「" + target.displayTitle + "」", "success");
    } catch {
      setFailed(true);
      setBusy(false);
    }
  }

  return (
    <BottomSheet open onClose={() => close(null)}
      title={messageIds.length > 1 ? "转发 " + messageIds.length + " 条消息" : "转发消息"}
      subtitle="选择接收会话。转发中的 @ 不会再次提醒。" fixedContent maxHeight="78dvh">
      <div className="flex h-full min-h-0 flex-col gap-2 px-3 pt-3">
        <input
          type="search"
          value={query}
          disabled={busy}
          onChange={(e) => {
            setQuery(e.target.value);
            setTargetId("");
            setFailed(false);
          }}
          placeholder="搜索目标会话或群聊…"
          aria-label="搜索转发目标会话"
          className="h-11 w-full shrink-0 rounded-xl bg-soft px-3 text-[14px] text-text focus-visible:outline-accent"
        />
        <div className="min-h-0 flex-1 space-y-1 overflow-y-auto overscroll-contain">
          {rows.length === 0 && <p role="status" className="py-6 text-center text-sm text-muted">没有匹配的对话</p>}
          {rows.map(({ conv, displayTitle, directPeer, isBotDirect }) => (
            <button
              key={conv.id}
              type="button"
              disabled={busy}
              aria-pressed={targetId === conv.id}
              className="flex h-14 w-full items-center gap-3 rounded-xl px-3 text-left text-text active:bg-soft aria-pressed:bg-accent-soft"
              onClick={() => { setTargetId(conv.id); setFailed(false); }}
            >
              <Avatar name={displayTitle} src={conv.avatarUrl || directPeer?.avatarUrl} emoji={conv.avatarEmoji}
                kind={conv.kind === "saved" ? "saved" : conv.kind === "group" ? "group" : isBotDirect ? "bot" : "user"}
                color={directPeer?.avatarColor} size={38} />
              <span className="min-w-0 flex-1 truncate text-[14px] font-medium">{displayTitle}</span>
              {targetId === conv.id && <Check className="size-4 shrink-0 text-accent" />}
            </button>
          ))}
        </div>
        {failed && <p role="alert" className="text-[13px] text-danger">未能确认转发结果。请检查目标会话后再试。</p>}
        <div className="flex shrink-0 items-center gap-2 border-t border-line py-3">
          <span role="status" className="min-w-0 flex-1 truncate text-[13px] font-medium text-text">{target?.displayTitle}</span>
          <button type="button" className="h-11 rounded-xl px-3 text-[14px] font-medium text-muted" onClick={() => close(null)}>
            {busy ? "关闭" : "取消"}
          </button>
          <button type="button" className="h-11 rounded-xl bg-accent px-4 text-[14px] font-semibold text-on-accent disabled:opacity-50"
            disabled={busy || !target} onClick={() => void submit()}>
            {busy ? "正在转发…" : "确认转发"}
          </button>
        </div>
      </div>
    </BottomSheet>
  );
}
