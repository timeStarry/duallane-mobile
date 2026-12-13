import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AtSign,
  Bell,
  BellOff,
  Bookmark,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  Lock,
  MessageSquarePlus,
  Pin,
  Paperclip,
  Plus,
  Search,
  Sparkles,
  Users,
} from "lucide-react";
import {
  conversationFilters, conversationKinds, conversationRows, latestAttachmentCount, type ConversationFilter, type ConversationKindFilter,
} from "@/store/conversation-list";
import { ConnectionNotice } from "@/components/ConnectionNotice";
import { LeaveGroupAction } from "@/components/LeaveGroupAction";
import { Avatar } from "@/components/Avatar";
import { BottomSheet } from "@/components/BottomSheet";
import { BrandLogo } from "@/components/BrandLogo";
import { nativeBridge } from "@/native/bridge";
import { formatConversationPreviewText } from "@/shared/emotes";
import { formatConversationTime } from "@/shared/format";
import { useNavStore } from "@/store/nav-store";
import {
  useWorkspaceStore,
  type ConversationNotificationLevel,
  type V1Conversation,
} from "@/store/workspace-store";

function AttachmentPreview({ conv, text }: { conv: V1Conversation; text: string }) {
  const count = useWorkspaceStore((state) => latestAttachmentCount(conv, state.messagesByConv[conv.id]?.at(-1)));
  const suffix = "[文件]".repeat(count);
  if (!count || !text.endsWith(suffix)) return text;
  const caption = text.slice(0, -suffix.length).trimEnd();
  return (
    <span className="flex min-w-0 items-center gap-1">
      {caption && <span className="min-w-0 truncate">{caption}</span>}
      <span className="inline-flex shrink-0 items-center gap-0.5">
        <Paperclip aria-hidden="true" className="size-3" />{count} 个附件
      </span>
    </span>
  );
}

export function ChatsTab() {
  const conversations = useWorkspaceStore((s) => s.conversations);
  const conversationOrder = useWorkspaceStore((s) => s.conversationOrder);
  const pinnedConversationIds = useWorkspaceStore((s) => s.pinnedConversationIds);
  const members = useWorkspaceStore((s) => s.members);
  const currentUser = useWorkspaceStore((s) => s.currentUser);
  const drafts = useWorkspaceStore((s) => s.drafts);
  const typingByConv = useWorkspaceStore((s) => s.typingByConv);
  const p2pRoom = useWorkspaceStore((s) => s.p2pRoom);
  const togglePinConversation = useWorkspaceStore((s) => s.togglePinConversation);
  const setConversationNotificationLevel = useWorkspaceStore(
    (s) => s.setConversationNotificationLevel
  );
  const markRead = useWorkspaceStore((s) => s.markRead);

  const openChat = useNavStore((s) => s.openChat);
  const setSearchOpen = useNavStore((s) => s.setSearchOpen);
  const setCreateChatMode = useNavStore((s) => s.setCreateChatMode);
  const setBotManageOpen = useNavStore((s) => s.setBotManageOpen);
  const setDirectOverlayOpen = useNavStore((s) => s.setDirectOverlayOpen);
  const showToast = useNavStore((s) => s.showToast);

  const [filter, setFilter] = useState<ConversationFilter>("all");
  const [kind, setKind] = useState<ConversationKindFilter>("all");
  const unfiltered = filter === "all" && kind === "all";
  const chatMenu = useNavStore((s) => s.chatMenu);
  const setChatMenu = useNavStore((s) => s.setChatMenu);
  const contextConv = chatMenu?.kind === "conversation" ? conversations[chatMenu.id] : undefined;
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startPoint = useRef<{ clientX: number; clientY: number } | null>(null);
  const suppressClick = useRef<string | null>(null);
  const clearLongPress = useCallback(() => {
    if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
    longPressTimerRef.current = null;
    startPoint.current = null;
  }, []);
  useEffect(() => clearLongPress, [clearLongPress, filter, kind]);
  useEffect(() => {
    if (chatMenu?.kind === "conversation" && (!contextConv || (contextConv.kind === "saved" && !contextConv.unreadCount))) {
      setChatMenu(null);
    }
  }, [chatMenu, contextConv, setChatMenu]);

  const sortedConversations = useMemo(() => conversationRows({
    conversations, conversationOrder, pinnedConversationIds, members, currentUserId: currentUser?.id, filter, kind,
  }), [conversations, conversationOrder, pinnedConversationIds, members, currentUser?.id, filter, kind]);

  const savedConv = useMemo(
    () => Object.values(conversations).find((c) => c.kind === "saved"),
    [conversations]
  );

  const formatRowPreview = (conv: V1Conversation): string => {
    const previewText = formatConversationPreviewText(conv.lastMessageText);
    if (!conv.lastMessageText || previewText === "暂无消息") {
      return previewText;
    }
    const isRecalled = Boolean(
      conv.lastMessageRecalled ||
        previewText === "消息已撤回" ||
        previewText.endsWith("撤回了一条消息")
    );
    if (isRecalled) {
      return previewText;
    }
    if (conv.kind === "group") {
      const senderLabel =
        conv.lastMessageSenderId && conv.lastMessageSenderId === currentUser?.id
          ? "我"
          : (conv.lastMessageSenderId
              ? members[conv.lastMessageSenderId]?.displayName
              : undefined) || conv.lastMessageSenderName;
      if (senderLabel && !previewText.startsWith(`${senderLabel}: `)) {
        return `${senderLabel}: ${previewText}`;
      }
      return previewText;
    }
    if (
      conv.kind === "direct" &&
      conv.lastMessageSenderId &&
      conv.lastMessageSenderId === currentUser?.id &&
      !previewText.startsWith("我: ")
    ) {
      return `我: ${previewText}`;
    }
    return previewText;
  };

  const handleSelectMuteLevel = async (
    convId: string,
    level: ConversationNotificationLevel
  ) => {
    try {
      if (!await setConversationNotificationLevel(convId, level)) return;
      const label =
        level === "muted" ? "免打扰" : level === "mentions" ? "仅 @我" : "全部提醒";
      showToast(`已设为「${label}」`, "success");
    } catch {
      showToast("提醒设置保存失败，请重试", "danger");
    }
  };

  return (
    <div className="h-full flex flex-col bg-[var(--dl-bg)]">
      <header className="pt-[var(--safe-top)] bg-[var(--dl-surface)] dl-glass border-b border-[var(--dl-border)] shrink-0 z-20">
        <div className="h-13 px-4 flex items-center justify-between">
          <div className="flex items-center gap-2.5 min-w-0">
            <BrandLogo size={28} withTile />
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <h1 className="text-[17px] font-bold tracking-tight text-[var(--dl-text)]">
                  消息
                </h1>
                <ConnectionNotice compact />
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setSearchOpen(true)}
              aria-label="全局搜索"
              className="size-11 rounded-full flex items-center justify-center text-[var(--dl-text)] active:bg-[var(--dl-card)]"
            >
              <Search size={19} />
            </button>
            <button
              type="button"
              onClick={() => setChatMenu({ kind: "create" })}
              aria-label="新建会话与快捷操作"
              className="size-11 rounded-full flex items-center justify-center text-[var(--dl-text)] active:bg-[var(--dl-card)]"
            >
              <Plus size={21} />
            </button>
          </div>
        </div>

        <div className="mx-3 mb-2 flex items-center gap-2">
          <div role="radiogroup" aria-label="筛选对话" className="grid min-w-0 flex-1 grid-cols-3 gap-0.5 rounded-xl bg-soft p-1">
            {conversationFilters.map(({ value, label }) => (
              <label key={value} className="relative">
                <input className="peer sr-only" type="radio" name="conversation-filter" checked={filter === value}
                  onChange={() => setFilter(value)} />
                <span className="flex h-11 items-center justify-center whitespace-nowrap rounded-lg text-[13px] font-medium text-muted peer-checked:bg-surface peer-checked:text-accent peer-checked:shadow-xs peer-focus-visible:outline-2 peer-focus-visible:outline-accent">
                  {label}
                </span>
              </label>
            ))}
          </div>
          <label className="relative flex h-[52px] shrink-0 items-center">
            <select aria-label="会话类型" value={kind} onChange={(event) => setKind(event.target.value as ConversationKindFilter)}
              className="h-full w-[100px] appearance-none rounded-xl border border-[var(--dl-border)] bg-surface pl-3 pr-7 text-[13px] font-medium text-text focus-visible:outline-2 focus-visible:outline-accent">
              {conversationKinds.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
            </select>
            <ChevronDown size={15} className="pointer-events-none absolute right-2.5 text-muted" />
          </label>
        </div>
      </header>

      {p2pRoom && (
        <button
          type="button"
          onClick={() => setDirectOverlayOpen(true)}
          className="px-4 py-2 bg-amber-500/14 border-b border-amber-500/25 flex items-center justify-between gap-2 text-left shrink-0 active:opacity-85"
        >
          <span className="flex items-center gap-2 text-[12px] font-semibold text-amber-700 dark:text-amber-300 truncate">
            <Lock size={14} className="shrink-0" />
            <span className="truncate">
              一对一加密直连进行中 · 房间 #{p2pRoom.roomId.slice(0, 8)}
            </span>
          </span>
          <ChevronRight size={15} className="text-amber-600 dark:text-amber-300 shrink-0" />
        </button>
      )}

      {/* Conversation List */}
      <div className="flex-1 overflow-y-auto divide-y divide-[var(--dl-border)]/50">
        {sortedConversations.length === 0 ? (
          <div className="py-20 px-6 text-center">
            <p role="status" className="text-[14px] font-medium text-[var(--dl-text-muted)]">
              {unfiltered ? "暂无会话" : "没有匹配的对话"}
            </p>
            <button
              type="button"
              onClick={() => {
                if (unfiltered) setCreateChatMode("group");
                else {
                  setFilter("all");
                  setKind("all");
                }
              }}
              className="mt-4 min-h-11 px-4 py-2 rounded-xl bg-[var(--dl-accent-soft)] text-[var(--dl-accent)] text-[13px] font-semibold"
            >
              {unfiltered ? "发起新群聊" : "查看全部会话"}
            </button>
          </div>
        ) : (
          sortedConversations.map(({ conv, displayTitle, directPeer, isBotDirect: botChat, isPinned }) => {
            const hasMenu = conv.kind !== "saved" || conv.unreadCount > 0;
            const isMuted = conv.notificationLevel === "muted";
            const isMentionsOnly = conv.notificationLevel === "mentions";
            const draft = drafts[conv.id];
            const typers = typingByConv[conv.id] || [];
            const avatarKind =
              conv.kind === "saved"
                ? "saved"
                : conv.kind === "group"
                ? "group"
                : botChat
                ? "bot"
                : "user";

            return (
              <button
                key={conv.id}
                type="button"
                data-conversation-id={conv.id}
                aria-keyshortcuts={hasMenu ? "Shift+F10" : undefined}
                aria-haspopup={hasMenu ? "dialog" : undefined}
                onClick={(event) => {
                  if (suppressClick.current === conv.id && event.detail !== 0) {
                    suppressClick.current = null;
                    return;
                  }
                  openChat(conv.id);
                }}
                onPointerDown={(event) => {
                  if (!event.isPrimary || event.button !== 0) return;
                  suppressClick.current = null;
                  clearLongPress();
                  if (!hasMenu || event.pointerType === "mouse") return;
                  const { clientX, clientY } = event;
                  startPoint.current = { clientX, clientY };
                  longPressTimerRef.current = setTimeout(() => {
                    if (!useWorkspaceStore.getState().conversations[conv.id]) return;
                    suppressClick.current = conv.id;
                    nativeBridge.haptic("medium");
                    setChatMenu({ kind: "conversation", id: conv.id });
                  }, 450);
                }}
                onPointerMove={(event) => {
                  const start = startPoint.current;
                  if (start && Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) > 10) {
                    clearLongPress();
                  }
                }}
                onPointerUp={clearLongPress}
                onPointerCancel={clearLongPress}
                onContextMenu={(event) => {
                  event.preventDefault();
                  clearLongPress();
                  if (!hasMenu) return;
                  suppressClick.current = conv.id;
                  setChatMenu({ kind: "conversation", id: conv.id });
                }}
                onKeyDown={(event) => {
                  if (!hasMenu || (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10"))) return;
                  event.preventDefault();
                  setChatMenu({ kind: "conversation", id: conv.id });
                }}
                className={`flex w-full select-none items-center gap-3 px-4 py-3 text-left transition-colors active:bg-soft ${
                  isPinned ? "bg-accent-soft/50" : "bg-surface"
                }`}
              >
                <Avatar
                  name={displayTitle}
                  src={conv.avatarUrl || directPeer?.avatarUrl}
                  emoji={conv.avatarEmoji}
                  kind={avatarKind}
                  color={botChat ? directPeer?.avatarColor : undefined}
                  size={48}
                />

                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="text-[15px] font-semibold text-[var(--dl-text)] truncate">
                        {displayTitle}
                      </span>
                      {botChat && (
                        <span className="px-1.5 py-0.2 rounded text-[10px] font-semibold bg-[var(--dl-accent-soft)] text-[var(--dl-accent)] shrink-0">
                          BOT
                        </span>
                      )}
                      {isMuted && (
                        <BellOff
                          size={13}
                          aria-label="已开启免打扰"
                          className="text-[var(--dl-text-muted)] opacity-75 shrink-0"
                        />
                      )}
                      {isMentionsOnly && (
                        <AtSign
                          size={12}
                          aria-label="仅 @我 提醒"
                          className="text-[var(--dl-text-muted)] opacity-75 shrink-0"
                        />
                      )}
                    </div>
                    <div className="flex items-center gap-1 text-[11px] text-[var(--dl-text-muted)] shrink-0">
                      {isPinned && <Pin size={12} aria-label="已置顶会话" className="text-[var(--dl-accent)]" />}
                      <span>{formatConversationTime(conv.lastMessageAt)}</span>
                    </div>
                  </div>

                  <div className="mt-1 flex items-center justify-between gap-2">
                    <div className="text-[13px] text-[var(--dl-text-muted)] truncate flex-1">
                      {typers.length > 0 ? (
                        <span className="text-[var(--dl-accent)] font-medium">
                          {typers[0].state === "thinking"
                            ? `${typers[0].displayName} 正在思考…`
                            : `${typers[0].displayName} 正在输入…`}
                        </span>
                      ) : draft?.text ? (
                        <span>
                          <span className="text-warning font-semibold">[草稿] </span>
                          {draft.text}
                        </span>
                      ) : conv.lastMessageText?.trimEnd().endsWith("[文件][文件]") ? (
                        <AttachmentPreview conv={conv} text={formatRowPreview(conv)} />
                      ) : (
                        formatRowPreview(conv)
                      )}
                    </div>
                    {conv.mentionCount > 0 && (
                      <span aria-label="有人 @我" className="flex h-5 shrink-0 items-center rounded-full bg-warning-soft px-1.5 text-warning">
                        <AtSign size={12} />
                      </span>
                    )}
                    {conv.unreadCount > 0 && (
                      <span
                        data-testid={`conv-unread-${conv.id}`}
                        aria-label={conv.unreadCount + " 条未读"}
                        data-muted={isMuted ? "true" : "false"}
                        className={`flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full px-1.5 text-[11px] font-bold tabular-nums ${
                          isMuted ? "bg-soft text-muted" : "bg-accent text-on-accent"
                        }`}
                      >
                        {conv.unreadCount > 99 ? "99+" : conv.unreadCount}
                      </span>
                    )}
                  </div>
                </div>
              </button>
            );
          })
        )}
      </div>

      {/* Quick + Action Sheet */}
      <BottomSheet open={chatMenu?.kind === "create"} onClose={() => setChatMenu(null)} title="快捷操作">
        <div className="p-3 space-y-1">
          <button
            type="button"
            onClick={() => {
              setChatMenu(null);
              setCreateChatMode("direct");
            }}
            className="w-full px-4 py-3 rounded-2xl flex items-center gap-3 text-[15px] font-medium text-[var(--dl-text)] active:bg-[var(--dl-card)]"
          >
            <MessageSquarePlus size={19} className="text-[var(--dl-accent)]" />
            <span>发起单聊</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setChatMenu(null);
              setCreateChatMode("group");
            }}
            className="w-full px-4 py-3 rounded-2xl flex items-center gap-3 text-[15px] font-medium text-[var(--dl-text)] active:bg-[var(--dl-card)]"
          >
            <Users size={19} className="text-[var(--dl-accent)]" />
            <span>创建群组</span>
          </button>
          {savedConv && (
            <button
              type="button"
              onClick={() => {
                setChatMenu(null);
                openChat(savedConv.id);
              }}
              className="w-full px-4 py-3 rounded-2xl flex items-center gap-3 text-[15px] font-medium text-[var(--dl-text)] active:bg-[var(--dl-card)]"
            >
              <Bookmark size={19} className="text-[var(--dl-accent)]" />
              <span>打开我的收藏</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setChatMenu(null);
              useNavStore.getState().setDirectOverlayOpen(true);
            }}
            className="w-full px-4 py-3 rounded-2xl flex items-center gap-3 text-[15px] font-medium text-[var(--dl-text)] active:bg-[var(--dl-card)]"
          >
            <Lock size={19} className="text-emerald-500" />
            <span>私密直连（端到端加密 P2P）</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setChatMenu(null);
              setBotManageOpen(true);
            }}
            className="w-full px-4 py-3 rounded-2xl flex items-center gap-3 text-[15px] font-medium text-[var(--dl-text)] active:bg-[var(--dl-card)]"
          >
            <Sparkles size={19} className="text-[var(--dl-accent)]" />
            <span>管理我的机器人</span>
          </button>
        </div>
      </BottomSheet>

      {/* Long-Press Conversation Context Sheet */}
      <BottomSheet
        open={Boolean(contextConv)}
        onClose={() => setChatMenu(null)}
        title={contextConv?.title}
      >
        {contextConv && (
          <div className="p-3 space-y-2">
            {contextConv.kind !== "saved" && (
              <div className="p-2.5 rounded-2xl bg-[var(--dl-card)] space-y-2">
                <div className="px-1 text-[11px] font-semibold text-[var(--dl-text-muted)]">
                  消息提醒方式
                </div>
                <div className="grid grid-cols-3 gap-1.5">
                  {(
                    [
                      { id: "all", label: "全部提醒", icon: Bell },
                      { id: "mentions", label: "仅 @我", icon: AtSign },
                      { id: "muted", label: "免打扰", icon: BellOff },
                    ] as const
                  ).map((opt) => {
                    const Icon = opt.icon;
                    const curLevel = contextConv.notificationLevel || "all";
                    const active = curLevel === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => {
                          void handleSelectMuteLevel(contextConv.id, opt.id);
                          setChatMenu(null);
                        }}
                        className={`py-2 px-2 rounded-xl text-[12px] font-medium flex items-center justify-center gap-1 border transition ${
                          active
                            ? "border-[var(--dl-accent)] bg-[var(--dl-accent-soft)] text-[var(--dl-accent)] font-semibold"
                            : "border-[var(--dl-border)] bg-[var(--dl-surface)] text-[var(--dl-text-muted)]"
                        }`}
                      >
                        <Icon size={13} />
                        <span>{opt.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="space-y-1">
              {contextConv.kind !== "saved" && <button
                type="button"
                onClick={() => {
                  void togglePinConversation(contextConv.id);
                  setChatMenu(null);
                }}
                className="w-full px-4 py-3 rounded-2xl flex items-center gap-3 text-[15px] font-medium text-[var(--dl-text)] active:bg-[var(--dl-card)]"
              >
                <Pin size={18} className="text-[var(--dl-accent)]" />
                <span>
                  {pinnedConversationIds.includes(contextConv.id) ? "取消置顶会话" : "置顶该会话"}
                </span>
              </button>}
              {contextConv.unreadCount > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    markRead(contextConv.id, { explicit: true });
                    setChatMenu(null);
                  }}
                  className="w-full px-4 py-3 rounded-2xl flex items-center gap-3 text-[15px] font-medium text-[var(--dl-text)] active:bg-[var(--dl-card)]"
                >
                  <CheckCheck size={18} className="text-emerald-500" />
                  <span>标为已读</span>
                </button>
              )}
              {contextConv.kind === "group" && (
                <LeaveGroupAction key={contextConv.id} conversation={contextConv} />
              )}
            </div>
          </div>
        )}
      </BottomSheet>
    </div>
  );
}
