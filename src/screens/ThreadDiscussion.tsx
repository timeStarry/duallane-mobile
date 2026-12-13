import { SearchReturnButton } from "@/components/SearchReturnButton";
import { Send } from "lucide-react";
import { Avatar } from "@/components/Avatar";
import { CardKitView } from "@/components/CardKitView";
import { formatMessageClock } from "@/shared/format";
import { ChatMarkdown } from "@/shared/markdown";
import { useWorkspaceStore, type V1Message } from "@/store/workspace-store";
import type { useThreadDiscussion } from "@/store/use-thread-discussion";

export function ThreadDiscussion({
  root, discussion, replyId,
}: {
  root?: V1Message;
  discussion: ReturnType<typeof useThreadDiscussion>;
  replyId: string | null;
}) {
  const members = useWorkspaceStore((s) => s.members);
  const { view, ready, failed, draft, update, send, reload, unavailable, scroller, target, missing, located } = discussion;
  if (unavailable) {
    return (
      <>
        <SearchReturnButton thread />
        <p role="status" className="p-6 text-center text-sm text-muted">原消息已不可用</p>
      </>
    );
  }
  const replies = view?.replies || [];
  const canSend = ready && Boolean(draft.text.trim()) && !draft.sending;
  const visibleRoot = root && !root.hiddenByCurrentUser && !root.recalledAt ? root : undefined;

  return (
    <div className="flex min-h-0 flex-col h-full">
      <SearchReturnButton thread />
      <div key={root?.id || view?.rootMessageId} ref={scroller}
        className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain px-3 py-3">
        {visibleRoot ? (
          <div className="mb-4 rounded-xl bg-[var(--dl-card)] px-3 py-2.5">
            <div className="mb-1 truncate text-xs font-semibold text-[var(--dl-accent)]">
              {members[visibleRoot.senderId]?.displayName || visibleRoot.senderName} · 原消息
            </div>
            <div className="min-w-0 text-sm leading-relaxed text-[var(--dl-text)] [overflow-wrap:anywhere]">
              <ChatMarkdown text={visibleRoot.plainText || visibleRoot.attachments?.[0]?.fileName || "原消息"} tone="peer" lane="workspace" />
            </div>
          </div>
        ) : view?.threadTitle ? (
          <p className="mb-3 px-2 text-sm font-medium text-[var(--dl-text)] [overflow-wrap:anywhere]">{view.threadTitle}</p>
        ) : null}

        {failed ? (
          <div role="status" className="flex flex-wrap items-center justify-center gap-2 text-xs text-[var(--dl-text-muted)]">
            话题加载失败
            <button type="button" className="min-h-11 min-w-11 font-medium text-[var(--dl-accent)]" onClick={reload}>重试</button>
          </div>
        ) : !ready ? (
          <p role="status" className="py-4 text-center text-xs text-[var(--dl-text-muted)]">正在加载话题…</p>
        ) : (
          <>
            <div className="mb-1 flex items-center gap-2 px-1 text-xs text-[var(--dl-text-muted)]">
              {replies.length ? replies.length + " 条回复" : "还没有回复"}
              <span className="h-px flex-1 bg-[var(--dl-line)]" />
            </div>
            {missing && (
              <p role="status" className="px-1 py-2 text-xs text-[var(--dl-text-muted)]">这条回复已不可见</p>
            )}
            {replies.map((reply) => {
              const author = members[reply.authorId];
              const name = author?.displayName || reply.authorName || "成员";
              return (
                <div key={reply.id} data-thread-reply={reply.id} ref={reply.id === replyId ? target : undefined}
                  aria-current={reply.id === located ? "true" : undefined}
                  className="flex items-start gap-2.5 rounded-xl px-1.5 py-3 aria-[current=true]:bg-[var(--dl-accent-soft)]">
                  <Avatar name={name} src={author?.avatarUrl} color={author?.avatarColor}
                    kind={author?.role === "bot" ? "bot" : "user"} size={32} />
                  <div className="min-w-0 flex-1">
                    <div className="mb-1 flex items-center justify-between gap-2">
                      <span className="truncate text-[13px] font-medium text-[var(--dl-text)]">{name}</span>
                      <time dateTime={reply.createdAt} className="shrink-0 text-[11px] tabular-nums text-[var(--dl-text-muted)]">
                        {formatMessageClock(reply.createdAt)}
                      </time>
                    </div>
                    <div className="min-w-0 text-sm leading-relaxed text-[var(--dl-text)] [overflow-wrap:anywhere]">
                      <ChatMarkdown text={reply.plainText} tone="peer" lane="workspace" />
                      {reply.card && <CardKitView card={reply.card} />}
                    </div>
                    {reply.alsoSendToChannel && <p className="mt-1 text-[11px] text-[var(--dl-text-muted)]">已同步到主会话</p>}
                  </div>
                </div>
              );
            })}
          </>
        )}
      </div>
      <form className="shrink-0 border-t border-[var(--dl-line-strong)] px-3 pb-3" onSubmit={(event) => {
        event.preventDefault();
        if (canSend) void send();
      }}>
        {draft.sendError && <p role="alert" className="pt-2 text-xs text-[var(--dl-danger)]">{draft.sendError}</p>}
        <label className="flex min-h-11 items-center justify-between text-xs text-[var(--dl-text-muted)]">
          同时发送到主会话
          <input type="checkbox" checked={draft.alsoSend} className="size-5 accent-[var(--dl-accent)]"
            onChange={(event) => update({ alsoSend: event.target.checked, sendError: null })} />
        </label>
        <div className="flex min-h-12 items-end gap-1 rounded-xl border border-[var(--dl-line-strong)] p-1 focus-within:border-[var(--dl-accent)]">
          <textarea rows={1} aria-label="回复话题" placeholder="回复话题…" enterKeyHint="send" value={draft.text}
            onChange={(event) => update({ text: event.target.value, sendError: null })}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
              event.preventDefault();
              if (canSend) void send();
            }}
            className="max-h-28 min-h-11 min-w-0 flex-1 resize-none bg-transparent px-2 py-3 text-sm leading-5 text-[var(--dl-text)] outline-none [field-sizing:content]" />
          <button type="submit" aria-label={draft.sending ? "正在发送" : "发送话题回复"} disabled={!canSend}
            onPointerDown={(event) => event.preventDefault()}
            className="grid size-11 shrink-0 place-items-center rounded-lg bg-accent text-on-accent disabled:opacity-40">
            <Send size={17} />
          </button>
        </div>
      </form>
    </div>
  );
}
