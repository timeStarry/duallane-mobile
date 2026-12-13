import { rememberSearch, restoringSearch } from "@/store/search-return";
import { locateWorkspaceSource as locate } from "@/store/workspace-source";
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, FileText, Hash, MessagesSquare, Search, X } from "lucide-react";
import { Avatar } from "@/components/Avatar";
import { formatBytes, formatConversationTime } from "@/shared/format";
import { highlightMatch } from "@/shared/highlight-match";
import { useWorkspaceSearch, type SearchKind, type SearchScope } from "@/shared/use-workspace-search";
import { useNavStore } from "@/store/nav-store";
import { useWorkspaceStore } from "@/store/workspace-store";

const filters = [
  { value: "all", label: "全部" },
  { value: "messages", label: "消息" },
  { value: "files", label: "文件" },
] as const;

export function SearchScreen() {
  const open = useNavStore((s) => s.searchOpen);
  const session = useWorkspaceStore((s) => s.sessionEpoch);
  return open ? <SearchDialog key={session} /> : null;
}

function SearchDialog() {
  const conversationId = useNavStore((s) => s.searchConversationId);
  const activeChat = useNavStore((s) => s.activeChatId);
  const setSearchOpen = useNavStore((s) => s.setSearchOpen);
  const openSearch = useNavStore((s) => s.openSearchInConversation);
  const conversation = useWorkspaceStore((s) => conversationId ? s.conversations[conversationId] : null);
  const [origin] = useState(restoringSearch);
  const [query, setQuery] = useState(origin?.query || "");
  const [scope, setScope] = useState<SearchScope>(origin?.scope || "all");
  const input = useRef<HTMLInputElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const term = query.trim();

  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    if (el.showModal) el.showModal();
    else el.setAttribute("open", "");
    if (!origin) input.current?.focus();
    return () => el.close?.();
  }, [origin]);

  return (
    <dialog ref={dialog} aria-label={conversationId ? "搜索本会话" : "全局搜索"}
      onCancel={(event) => { event.preventDefault(); setSearchOpen(false); }}
      className="fixed inset-0 m-0 h-full max-h-none w-full max-w-none bg-surface text-text open:flex open:flex-col pt-safe pb-ime-safe">
      <header className="shrink-0 space-y-2 border-b border-line px-3 py-2">
        <div className="flex items-center gap-1">
          <button type="button" className="dl-search-tool" aria-label="退出搜索" onClick={() => setSearchOpen(false)}>
            <ArrowLeft size={21} />
          </button>
          <div className="flex min-w-0 flex-1 items-center gap-2 rounded-xl bg-soft pl-3 focus-within:ring-2 focus-within:ring-accent">
            <Search size={17} className="shrink-0 text-muted" />
            <input ref={input} autoComplete="off" enterKeyHint="search" aria-label="搜索关键词"
              className="h-11 min-w-0 flex-1 bg-transparent text-[15px] outline-none placeholder:text-muted"
              placeholder={conversationId ? "搜索消息或文件名" : "联系人、群聊、消息或文件名"}
              value={query} onChange={(e) => setQuery(e.target.value)} />
            {query && <button type="button" aria-label="清空搜索" className="dl-search-tool text-muted"
              onClick={() => { setQuery(""); input.current?.focus(); }}><X size={17} /></button>}
          </div>
        </div>
        <div className="flex items-center justify-between gap-2">
          <div role="radiogroup" aria-label="结果类型" className="flex shrink-0 rounded-xl bg-soft p-1">
            {filters.map(({ value, label }) => (
              <label key={value} className="relative">
                <input className="peer sr-only" type="radio" name="search-kind" checked={scope === value}
                  onChange={() => setScope(value)} />
                <span className="flex h-11 min-w-12 items-center justify-center rounded-lg px-3 text-[13px] font-medium text-muted peer-checked:bg-surface peer-checked:text-text peer-checked:shadow-xs peer-focus-visible:outline-2 peer-focus-visible:outline-accent">
                  {label}
                </span>
              </label>
            ))}
          </div>
          {conversationId ? (
            <button type="button" className="inline-flex h-11 min-w-0 items-center gap-1 rounded-xl px-2 text-[13px] text-accent active:bg-accent-soft"
              aria-label={"取消限定会话 " + (conversation?.title ?? "")} onClick={() => openSearch(null)}>
              <span className="truncate">{conversation?.title || "当前会话"}</span>
              <X size={15} className="shrink-0" />
            </button>
          ) : activeChat && (
            <button type="button" className="h-11 min-w-0 rounded-xl px-2 text-[13px] text-accent active:bg-accent-soft"
              onClick={() => openSearch(activeChat)}>限定当前会话</button>
          )}
        </div>
      </header>

      {conversationId && !conversation ? (
        <p role="status" className="dl-search-status">当前会话不可用</p>
      ) : term ? (
        <SearchResults key={JSON.stringify([term, scope, conversationId])} query={term} scope={scope} conversationId={conversationId} />
      ) : (
        <p role="status" className="dl-search-status">
          {conversationId ? "在当前会话中查找消息或文件名" : scope === "all" ? "在共享空间中查找联系人、群聊、消息或文件名"
            : scope === "files" ? "按文件名查找共享空间中的文件" : "在共享空间中查找消息"}
        </p>
      )}
    </dialog>
  );
}

function SearchResults({ query, scope, conversationId }: {
  query: string;
  scope: SearchScope;
  conversationId: string | null;
}) {
  const me = useWorkspaceStore((s) => s.currentUser?.id);
  const members = useWorkspaceStore((s) => s.members);
  const conversations = useWorkspaceStore((s) => s.conversations);
  const order = useWorkspaceStore((s) => s.conversationOrder);
  const { list, capture, matches: results, status, retry, failed, pending, hasMore, loadMore } = useWorkspaceSearch(query, scope, conversationId);
  const visibleRoom = (id: string) => (!conversationId || id === conversationId) && Object.hasOwn(conversations, id);
  const matches = {
    messages: results.messages.filter((m) => visibleRoom(m.conversationId)),
    files: results.files.filter((f) => f.conversationId ? visibleRoom(f.conversationId) : !conversationId),
  };
  // The server offset counts raw rows. A full page can disappear after recalls.
  const showMessages = scope !== "files" && (matches.messages.length > 0 || hasMore.messages);
  const showFiles = scope !== "messages" && (matches.files.length > 0 || hasMore.files);
  const { contacts, groups } = useMemo(() => {
    if (conversationId || scope !== "all") return { contacts: [], groups: [] };
    const term = query.toLowerCase();
    return {
      contacts: Object.values(members).filter((member) => member.id !== me &&
        [member.displayName, member.remark, member.rawDisplayName, member.handle].some((name) =>
          name?.toLowerCase().includes(term))).slice(0, 6),
      groups: order.map((id) => conversations[id]).filter((group) =>
        group?.kind === "group" && group.title.toLowerCase().includes(term)).slice(0, 5),
    };
  }, [conversationId, conversations, me, members, order, query, scope]);

  function openHit(row: HTMLButtonElement, room: string, messageId: string, rootId?: string) {
    const point = capture(row);
    locate(room, messageId, rootId);
    if (point) rememberSearch(point, room, rootId || messageId);
  }

  function more(kind: SearchKind) {
    if (!hasMore[kind]) return null;
    const label = kind === "messages" ? "消息" : "文件";
    return (
      <button type="button" disabled={!!pending} className="dl-search-more" onClick={() => void loadMore(kind)}>
        {pending === kind ? "正在加载…" : failed === kind ? "重试加载" + label : "加载更多" + label}
      </button>
    );
  }

  return (
    <div ref={list} className="dl-scroll relative min-h-0 flex-1 px-3 pb-4">
      {contacts.length > 0 && (
        <section>
          <h2 className="dl-search-heading">联系人</h2>
          {contacts.map((member) => (
            <button type="button" className="dl-search-row" key={member.id}
              onClick={() => {
                const nav = useNavStore.getState();
                nav.setSearchOpen(false);
                nav.setProfileSheetUserId(member.id);
              }}>
              <Avatar name={member.displayName} src={member.avatarUrl} color={member.avatarColor}
                kind={member.role === "bot" ? "bot" : "user"} size={36} />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">{highlightMatch(member.displayName, query)}</span>
                {member.handle && <span className="block truncate text-xs text-muted">@{highlightMatch(member.handle, query)}</span>}
              </span>
              <span className="shrink-0 text-xs text-muted">名片</span>
            </button>
          ))}
        </section>
      )}
      {groups.length > 0 && (
        <section>
          <h2 className="dl-search-heading">群聊</h2>
          {groups.map((group) => (
            <button type="button" key={group.id} className="dl-search-row" onClick={() => useNavStore.getState().openChat(group.id)}>
              <span className="dl-search-symbol"><Hash size={18} /></span>
              <span className="min-w-0 truncate font-medium">{highlightMatch(group.title, query)}</span>
            </button>
          ))}
        </section>
      )}
      {showMessages && (
        <section>
          <h2 className="dl-search-heading">消息</h2>
          {matches.messages.map((item) => (
            <button type="button" key={item.id} className="dl-search-row" data-search-anchor={"message:" + item.id}
              onClick={(e) => openHit(e.currentTarget, item.conversationId, item.id, item.threadRootId)}>
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-2">
                  <span className="flex-1 truncate font-semibold">
                    {conversationId ? item.authorName : conversations[item.conversationId]?.title || item.authorName}
                  </span>
                  {item.threadRootId && <span className="inline-flex shrink-0 items-center gap-1 text-xs text-accent"><MessagesSquare size={14} />话题</span>}
                  <time className="shrink-0 text-xs tabular-nums text-muted">{formatConversationTime(item.createdAt)}</time>
                </span>
                <span className="mt-1 line-clamp-2 text-[14px] leading-5 wrap-anywhere text-muted">
                  {!conversationId && conversations[item.conversationId]?.kind === "group" && item.authorName + "："}
                  {highlightMatch(item.plainText, query, true)}
                </span>
              </span>
            </button>
          ))}
          {more("messages")}
        </section>
      )}
      {showFiles && (
        <section>
          <h2 className="dl-search-heading">文件与媒体</h2>
          {matches.files.map(({ id, conversationId: room, sourceMessageId, threadRootId, fileName, byteSize, createdAt }) => (
            <button key={id} type="button" className="dl-search-row" disabled={!room || !sourceMessageId}
              data-search-anchor={"file:" + id} onClick={(e) => room && sourceMessageId && openHit(e.currentTarget, room, sourceMessageId, threadRootId)}>
              <span className="dl-search-symbol"><FileText size={18} /></span>
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-2">
                  <span className="line-clamp-2 min-w-0 flex-1 wrap-anywhere font-medium" title={fileName}>
                    {highlightMatch(fileName, query, true)}
                  </span>
                  <span className="shrink-0 text-xs text-muted">{room && sourceMessageId ? threadRootId ? "查看话题" : "定位原消息" : "来源不可用"}</span>
                </span>
                <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted">
                  {!conversationId && room && conversations[room]?.title && (
                    <span className="min-w-0 flex-1 basis-12 truncate" title={conversations[room].title}>{conversations[room].title}</span>
                  )}
                  <span className="shrink-0 tabular-nums">{formatBytes(byteSize)}</span>
                  <time className="shrink-0 tabular-nums" dateTime={createdAt}>{formatConversationTime(createdAt)}</time>
                </span>
              </span>
            </button>
          ))}
          {more("files")}
        </section>
      )}
      {status === "loading" ? <p role="status" className="dl-search-status">正在搜索…</p>
        : status === "failed" ? (
          <div className="dl-search-status" role="status">
            <p>搜索暂时不可用</p>
            <button type="button" className="dl-search-more" onClick={retry}>重试</button>
          </div>
        ) : !contacts.length && !groups.length && !showMessages && !showFiles && (
          <p className="dl-search-status" role="status">{conversationId ? "当前会话中没有找到匹配的内容" : "共享空间中没有找到匹配的内容"}</p>
        )}
    </div>
  );
}
