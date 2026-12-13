import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, FileText, MessageSquare, Search, X } from "lucide-react";
import { formatMessageClock } from "@/shared/format";
import { highlightMatch } from "@/shared/highlight-match";
import type { P2PChatMessage } from "@/shared/p2p-crypto";
import { useNavStore } from "@/store/nav-store";

export function DirectSearch({ messages, onSelect }: {
  messages: P2PChatMessage[];
  onSelect: (id: string) => void;
}) {
  // Neither terms nor hits pass through Workspace search, history or persistence.
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(30);
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const close = () => useNavStore.getState().setDirectPanel(null);
  const term = query.trim().toLowerCase();
  const matches = useMemo(() => {
    if (!term) return [];
    return messages.flatMap((message) => {
      const name = message.attachment?.fileName || "";
      const file = name.toLowerCase().includes(term);
      if (!file && !message.text.toLowerCase().includes(term)) return [];
      return [{ message, label: file ? name : message.text }];
    }).reverse();
  }, [messages, term]);

  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    if (el.showModal) el.showModal();
    else el.setAttribute("open", "");
    input.current?.focus();
    return () => el.close?.();
  }, []);

  return (
    <dialog ref={dialog} aria-label="查找直连消息" onCancel={(e) => { e.preventDefault(); close(); }}
      className="fixed inset-0 m-0 h-full max-h-none w-full max-w-none bg-surface text-text open:flex open:flex-col pt-safe pb-ime-safe">
      <header className="shrink-0 border-b border-line px-3 py-2">
        <div className="flex items-center gap-1">
          <button type="button" className="dl-search-tool" aria-label="退出搜索" onClick={close}>
            <ArrowLeft size={21} />
          </button>
          <div className="flex min-w-0 flex-1 items-center gap-2 rounded-xl bg-soft pl-3 focus-within:ring-2 focus-within:ring-direct">
            <Search size={17} className="shrink-0 text-muted" />
            <input ref={input} type="search" autoComplete="off" autoCorrect="off" spellCheck={false}
              enterKeyHint="search" aria-label="查找直连消息" placeholder="查找直连消息"
              className="h-11 min-w-0 flex-1 bg-transparent text-[15px] outline-none placeholder:text-muted [&::-webkit-search-cancel-button]:hidden"
              value={query} onChange={(e) => { setQuery(e.target.value); setLimit(30); }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Escape") { e.preventDefault(); close(); }
                if (e.key === "Enter" && matches.length) { e.preventDefault(); onSelect(matches[0].message.id); }
              }} />
            {query && <button type="button" aria-label="清空搜索" className="dl-search-tool text-muted"
              onClick={() => { setQuery(""); input.current?.focus(); }}><X size={17} /></button>}
          </div>
        </div>
        <p className="pt-2 pb-1 text-center text-xs text-muted">仅在本机查找当前房间的消息和文件名</p>
      </header>
      {term && (
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3" key={term}>
          <p role="status" className={matches.length ? "dl-search-heading" : "dl-search-status"}>
            {matches.length ? "找到 " + matches.length + " 条结果" : "当前房间中没有找到匹配的内容"}
          </p>
          <ul aria-label="直连查找结果">
            {matches.slice(0, limit).map(({ message, label }) => (
              <li key={message.id}>
                <button type="button" className="dl-search-row" onClick={() => onSelect(message.id)}
                  aria-label={(message.isOwn ? "我 " : "对方 ") + label}>
                  <span className="dl-search-symbol bg-direct-soft text-direct">
                    {message.attachment ? <FileText size={18} /> : <MessageSquare size={18} />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="mb-1 flex items-center justify-between text-xs text-muted">
                      {message.isOwn ? "我" : "对方"}<time>{formatMessageClock(message.createdAt)}</time>
                    </span>
                    <span className="line-clamp-2 [overflow-wrap:anywhere] [&_mark]:bg-direct-soft">
                      {highlightMatch(label, query, true)}
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
          {matches.length > limit && <button type="button" className="dl-search-more text-direct"
            onClick={() => setLimit((n) => n + 30)}>查看更多</button>}
        </div>
      )}
    </dialog>
  );
}
