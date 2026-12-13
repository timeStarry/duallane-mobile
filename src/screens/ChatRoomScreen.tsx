import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  AtSign,
  BellOff,
  Check,
  CheckSquare,
  Copy,
  Edit3,
  Eye,
  EyeOff,
  FileText,
  Forward,
  Image as ImageIcon,
  MessageSquareText,
  MoreHorizontal,
  Paperclip,
  Pin,
  Plus,
  Reply,
  RotateCcw,
  Search,
  Send,
  Slash,
  Smile,
  Star,
  Type,
  X,
} from "lucide-react";
import { Avatar } from "@/components/Avatar";
import { ConnectionNotice } from "@/components/ConnectionNotice";
import { SearchReturnButton } from "@/components/SearchReturnButton";
import { BottomSheet } from "@/components/BottomSheet";
import { isMessageEffectivelyCollapsed, MessageItem } from "@/components/MessageItem";
import { StickerDrawer } from "@/components/StickerDrawer";
import { nativeBridge } from "@/native/bridge";
import { mobileApi, type BotCommandSpec } from "@/shared/api";
import { beginMobileWrite, setMobileDraftActivity } from "@/shared/activity";
import {
  broadcastWarning,
  canEditMessageBody,
  captureUnreadNavigation,
  chatAutocompleteKeyAction,
  composerBlocks,
  insertComposerMention,
  messageComposerSource,
  sameComposerSource,
  reconcileComposerMentions,
  revealChatAutocompleteOption,
  updateReplyMention,
  type UnreadNavigation,
} from "@/shared/chat-navigation";
import { isPendingMediaMessage, isStickerImageMimeType } from "@/shared/workspace-image";
import { isSingleBuiltInSticker } from "@/shared/emotes";
import { formatBytes, formatDateDivider, formatMessageClock, isSameCalendarDay } from "@/shared/format";
import { timelineContinuations } from "@/shared/message-grouping";
import { useThemeStore } from "@/shared/theme-store";
import { useComposerSelection, type ComposerSelection } from "@/shared/use-composer-selection";
import { useMessageViewport } from "@/shared/use-message-viewport";
import { useEmoteStore } from "@/store/emote-store";
import { registerChatBackLayer, useNavStore } from "@/store/nav-store";
import { EMPTY_GAPS, visibleHistoryGaps } from "@/store/history-window";
import { HistoryGap, HistoryNotice } from "./HistoryControls";
import {
  editSourceChanged,
  latestReadAnchorId,
  useWorkspaceStore,
  type TypingIndicatorEntry,
  type V1Message,
  type V1MessageAttachment,
} from "@/store/workspace-store";

const BOTTOM_DISTANCE = 48;
const QUICK_REACTIONS = ["👍", "❤️", "😂", "🎉", "🔥"];
const EXTENDED_REACTIONS = [
  "👀", "👏", "🙏", "🤔", "😮", "😢", "😡", "💯", "✨",
  "🚀", "👌", "🤝", "💡", "✅", "❌", "🫡", "🥳",
];
const EMPTY_MESSAGES: V1Message[] = [];
const EMPTY_SELECTION: string[] = [];
const EMPTY_TYPERS: TypingIndicatorEntry[] = [];
const HUGE_PASTE_CHAR_THRESHOLD = 6000;
type MessageEditDraft = ReturnType<typeof messageComposerSource> & { original: V1Message };

function fitComposerHeight(field: HTMLTextAreaElement) {
  field.style.height = "auto";
  field.style.height = field.value ? `${Math.min(field.scrollHeight, 112)}px` : "44px";
}

interface MentionCandidateItem {
  id: string;
  displayName: string;
  isAll?: boolean;
  avatarUrl?: string;
  avatarColor?: string;
  role?: "owner" | "admin" | "member" | "bot";
}

export function ChatRoomScreen({ conversationId }: { conversationId: string }) {
  const conv = useWorkspaceStore((s) => s.conversations[conversationId]);
  const connection = useWorkspaceStore((s) => s.connectionStatus);
  const previousConnection = useRef(connection);
  const rawMessages = useWorkspaceStore(
    (s) => s.messagesByConv[conversationId] || EMPTY_MESSAGES
  );
  const messages = useMemo(() => rawMessages.filter((m) => !m.hiddenByCurrentUser), [rawMessages]);
  const historyTarget = useWorkspaceStore((s) => s.historyTarget);
  const gapIds = useWorkspaceStore((s) => s.historyGapsByConv[conversationId] ?? EMPTY_GAPS);
  const gaps = useMemo(() => visibleHistoryGaps(rawMessages, gapIds), [rawMessages, gapIds]);
  const members = useWorkspaceStore((s) => s.members);
  const currentUser = useWorkspaceStore((s) => s.currentUser);
  const draft = useWorkspaceStore((s) => s.drafts[conversationId]);
  const editingMessageId = useWorkspaceStore((s) => s.editingMessageId);
  const highlightedMessageId = useWorkspaceStore((s) => s.highlightedMessageId);
  const typers = useWorkspaceStore((s) => s.typingByConv[conversationId] || EMPTY_TYPERS);
  const collapsePrefs = useWorkspaceStore((s) => s.collapsePrefs);
  const messageCollapseOverrides = useWorkspaceStore((s) => s.messageCollapseOverrides);

  const loadConversationMessages = useWorkspaceStore((s) => s.loadConversationMessages);
  const loadOlderMessages = useWorkspaceStore((s) => s.loadOlderMessages);
  const dismissHistoryTarget = useWorkspaceStore((s) => s.dismissHistoryTarget);
  const hasMoreBefore = useWorkspaceStore((s) => s.hasMoreBeforeByConv[conversationId]);
  const loadingOlder = useWorkspaceStore((s) => s.loadingOlderByConv[conversationId]);
  const markRead = useWorkspaceStore((s) => s.markRead);
  const setConversationReading = useWorkspaceStore((s) => s.setConversationReading);
  const setDraft = useWorkspaceStore((s) => s.setDraft);
  const setEditingMessageId = useWorkspaceStore((s) => s.setEditingMessageId);
  const jumpToMessage = useWorkspaceStore((s) => s.jumpToMessage);
  const clearHighlightedMessage = useWorkspaceStore((s) => s.clearHighlightedMessage);
  const setLocalMessageCollapsed = useWorkspaceStore((s) => s.setLocalMessageCollapsed);
  const sendWorkspaceMessage = useWorkspaceStore((s) => s.sendWorkspaceMessage);
  const retryFailedMessage = useWorkspaceStore((s) => s.retryFailedMessage);
  const editWorkspaceMessage = useWorkspaceStore((s) => s.editWorkspaceMessage);
  const recallWorkspaceMessage = useWorkspaceStore((s) => s.recallWorkspaceMessage);
  const toggleReaction = useWorkspaceStore((s) => s.toggleReaction);
  const togglePinMessage = useWorkspaceStore((s) => s.togglePinMessage);

  const favoriteFromMessage = useEmoteStore((s) => s.favoriteFromMessage);
  const replyAutoMention = useEmoteStore((s) => s.settings?.replyAutoMention !== false);

  const closeChat = useNavStore((s) => s.closeChat);
  const actionMessageId = useNavStore((s) => s.actionMessageId);
  const setActionMessageId = useNavStore((s) => s.setActionMessageId);
  const setThreadRootId = useNavStore((s) => s.setThreadRootId);
  const setChatDetailOpen = useNavStore((s) => s.setChatDetailOpen);
  const setForwardingMessageIds = useNavStore((s) => s.setForwardingMessageIds);
  const openSearchInConversation = useNavStore((s) => s.openSearchInConversation);
  const showToast = useNavStore((s) => s.showToast);
  const [topicsSheetOpen, setTopicsSheetOpen] = useState(false);
  const [attachSheetOpen, setAttachSheetOpen] = useState(false);
  const [pinIndex, setPinIndex] = useState(0);
  const [pinBannerHidden, setPinBannerHidden] = useState(false);
  const selectionIds = useNavStore((s) => s.selectionIds);
  const setSelectionIds = useNavStore((s) => s.setSelectionIds);
  const forwardingIds = useNavStore((s) => s.forwardingMessageIds);
  const selectMode = selectionIds !== null;
  const selectedMsgIds = selectionIds ?? EMPTY_SELECTION;
  const [freeSelectId, setFreeSelectId] = useState<string | null>(null);
  const [reactionPickerExpanded, setReactionPickerExpanded] = useState(false);
  const [reviewOriginal, setReviewOriginal] = useState<V1Message | null>(null);
  const [reactionInspector, setReactionInspector] = useState<{ emoji: string; users: string[] } | null>(null);
  const navObscured = useNavStore(
    (s) =>
      s.searchOpen ||
      s.directOverlayOpen ||
      Boolean(s.lightboxMedia) ||
      s.chatDetailOpen ||
      Boolean(s.threadRootId) ||
      s.serverConfigOpen ||
      s.botManageOpen ||
      s.updateSheetOpen ||
      Boolean(s.pendingDirectInvite) ||
      Boolean(s.pendingExternalUrl) ||
      Boolean(s.profileSheetUserId) ||
      Boolean(s.actionMessageId) ||
      Boolean(s.forwardingMessageIds) ||
      Boolean(s.sharedPackId) ||
      Boolean(s.botSetupSessionId) ||
      s.stickerStudioOpen ||
      Boolean(s.createChatMode)
  );
  const obscured = navObscured || topicsSheetOpen || attachSheetOpen || Boolean(freeSelectId || reactionInspector || reviewOriginal);
  const obscuredRef = useRef(obscured);
  obscuredRef.current = obscured;
  const latestRenderedMessageId = latestReadAnchorId(messages);
  const latestRenderedMessageIdRef = useRef(latestRenderedMessageId);
  latestRenderedMessageIdRef.current = latestRenderedMessageId;

  const [stickerOpen, setStickerOpen] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [editDraft, setEditDraft] = useState<MessageEditDraft | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);
  const [loadingInitial, setLoadingInitial] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const refreshFailed = useWorkspaceStore((s) => s.failedHistoryRefreshId === conversationId);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const activeIncomingIds = useWorkspaceStore((s) => s.activeIncomingIds);
  const recalls = useWorkspaceStore((s) => s.recalledMessageIds);
  const [liveBelowIds, setLiveBelowIds] = useState<string[]>([]);
  const liveBelowCount = liveBelowIds.length;
  const [botCommands, setBotCommands] = useState<BotCommandSpec[]>([]);
  const [slashMenu, setSlashMenu] = useState<"typed" | "all" | null>(null);
  const [dismissedMentionText, setDismissedMentionText] = useState<string | null>(null);
  const [menuSelection, setMenuSelection] = useState({ key: "", index: 0 });
  const [unreadNavigation, setUnreadNavigation] = useState<UnreadNavigation | null>();
  const [dismissedUnread, setDismissedUnread] = useState(false);
  const unreadDividerRef = useRef<HTMLDivElement>(null);
  const unreadBarRef = useRef<HTMLDivElement>(null);
  const pendingUnreadJump = useRef<string | null>(null);
  const localUnreadJump = useRef<string | null>(null);
  const programmaticScrollLockUntilRef = useRef(0);
  const [hugePaste, setHugePasteState] = useState<{
    text: string;
    charCount: number;
    byteSize: number;
    selection: ComposerSelection;
    failedMessageId?: string;
  } | null>(null);
  const setHugePaste = useCallback((value: typeof hugePaste) => {
    setMobileDraftActivity(`large-paste:${conversationId}`, Boolean(value));
    setHugePasteState(value);
  }, [conversationId]);
  useEffect(() => () => setMobileDraftActivity(`large-paste:${conversationId}`, false), [conversationId]);
  const [isComposingIme, setIsComposingIme] = useState(false);
  const [remoteThreads, setRemoteThreads] = useState<
    Array<{
      rootMessageId: string;
      threadTitle?: string;
      rootAuthorName: string;
      rootPlainText: string;
      replyCount: number;
      lastRepliedAt: string;
      lastAuthorName: string;
      lastPlainText: string;
    }>
  >([]);

  const listRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const autocompleteRef = useRef<HTMLDivElement | null>(null);
  const visitRef = useRef<{
    conversationId: string;
    unreadCount: number;
    firstUnreadMessageId?: string;
    lastReadSeq?: number;
    lastReadMessageId?: string;
    lastMessageAt?: string;
    incomingAtEntry: ReadonlySet<string>;
    settled: boolean;
    seenIds: Set<string>;
    newestCreatedAt: number;
  } | null>(null);
  const lastTypingSentRef = useRef(0);
  const typingTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const cancelTypingNotice = useCallback(() => {
    clearTimeout(typingTimer.current);
    typingTimer.current = undefined;
  }, []);
  useEffect(() => {
    lastTypingSentRef.current = 0;
    return cancelTypingNotice;
  }, [cancelTypingNotice, conversationId, editingMessageId]);
  const pinnedConvRef = useRef<string>("");
  const nearBottomRef = useRef<boolean>(true);
  const prevTailMsgIdRef = useRef<string>("");

  const editing = !!editingMessageId && editDraft !== null;
  const textValue = editing ? editDraft.text : draft?.text || "";
  const replyId = draft?.replyToMessageId;
  const recalledReply = useWorkspaceStore((s) => Boolean(replyId && s.recalledMessageIds.has(replyId)));
  const replySource = useMemo(() => replyId ? rawMessages.find((m) => m.id === replyId) : undefined, [rawMessages, replyId]);
  const replyUnavailable = Boolean(recalledReply || replySource?.recalledAt || replySource?.hiddenByCurrentUser);
  const replyToId = replyUnavailable ? undefined : replyId;
  const replyTarget = replyUnavailable ? undefined : replySource;
  const replyHistory = historyTarget?.conversationId === conversationId && historyTarget.messageId === replyToId
    ? historyTarget : null;
  const selection = useComposerSelection(textareaRef, textValue, editingMessageId ?? conversationId);
  const beforeInput = useRef<ComposerSelection | null>(null);
  useLayoutEffect(() => {
    beforeInput.current = null;
    const node = textareaRef.current;
    if (!node) return;
    const remember = () => {
      beforeInput.current = { text: node.value, start: node.selectionStart, end: node.selectionEnd };
    };
    // The Android WebView emits native beforeinput for deletions and paste as well as typing.
    node.addEventListener("beforeinput", remember);
    return () => node.removeEventListener("beforeinput", remember);
  }, [conversationId, conv?.id, editingMessageId]);
  const setEdit = useCallback((message: V1Message | null) => {
    setMobileDraftActivity(`edit:${conversationId}`, !!message);
    setReviewOriginal(null);
    setEditingMessageId(message?.id ?? null);
    setEditDraft(message ? { original: message, ...messageComposerSource(message) } : null);
  }, [conversationId, setEditingMessageId]);

  useEffect(() => () => {
    setMobileDraftActivity(`edit:${conversationId}`, false);
    if (useWorkspaceStore.getState().editingMessageId) setEditingMessageId(null);
  }, [conversationId, setEditingMessageId]);
  const reducedMotion = useThemeStore((s) => s.reducedMotion);

  const directPeer = useMemo(() => {
    if (!conv || conv.kind !== "direct") return undefined;
    const peerId = conv.memberIds.find((uid) => uid !== currentUser?.id);
    return peerId ? members[peerId] : undefined;
  }, [conv, members, currentUser]);

  const isBotConversation = useMemo(() => {
    if (!conv) return false;
    return conv.memberIds.some(
      (uid) =>
        uid !== currentUser?.id &&
        (members[uid]?.role === "bot" ||
          uid.startsWith("usr_bot_") ||
          uid.startsWith("usr_system_"))
    );
  }, [conv, members, currentUser]);

  useEffect(() => {
    const state = useWorkspaceStore.getState();
    // Preserve the pre-markRead snapshot across React Strict Mode's second setup.
    const visit = visitRef.current?.conversationId === conversationId
      ? visitRef.current
      : {
          conversationId,
          unreadCount: state.highlightedMessageId ? 0 : state.conversations[conversationId]?.unreadCount || 0,
          firstUnreadMessageId: state.highlightedMessageId ? undefined : state.conversations[conversationId]?.firstUnreadMessageId,
          lastReadSeq: state.conversations[conversationId]?.lastReadSeq,
          lastReadMessageId: state.conversations[conversationId]?.lastReadMessageId,
          lastMessageAt: state.conversations[conversationId]?.lastMessageAt,
          incomingAtEntry: new Set(state.activeIncomingIds),
          settled: false,
          seenIds: new Set<string>(),
          newestCreatedAt: 0,
        };
    visitRef.current = visit;
    visit.settled = false;
    nearBottomRef.current = !state.highlightedMessageId;
    setConversationReading(conversationId, false);
    setShowScrollBottom(false);
    setLiveBelowIds([]);
    setUnreadNavigation(undefined);
    setDismissedUnread(false);
    setDismissedMentionText(null);
    setSlashMenu(null);
    setHugePaste(null);
    let cancelled = false;
    setLoadingInitial(true);
    setLoadFailed(false);
    void loadConversationMessages(conversationId)
      .then((loaded) => {
        if (cancelled || visitRef.current !== visit) return;
        if (!loaded) { setLoadFailed(true); return; }
        const fresh = useWorkspaceStore.getState();
        const freshMessages = (fresh.messagesByConv[conversationId] || []).filter((m) => !m.hiddenByCurrentUser);
        visit.seenIds = new Set(freshMessages.map((message) => message.id));
        visit.newestCreatedAt = Math.max(0, ...freshMessages.map((message) => Date.parse(message.createdAt) || 0));
        visit.settled = true;
      })
      .finally(() => {
        if (!cancelled) setLoadingInitial(false);
      });
    const onVisibilityChange = () => {
      const reading = !document.hidden && !obscuredRef.current && visit.settled && nearBottomRef.current;
      setConversationReading(conversationId, reading);
      if (reading && latestRenderedMessageIdRef.current) markRead(conversationId, { messageId: latestRenderedMessageIdRef.current });
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      cancelled = true;
      setConversationReading(conversationId, false);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [conversationId, loadAttempt, loadConversationMessages, markRead, setConversationReading, setHugePaste]);

  useEffect(() => {
    const visit = visitRef.current;
    if (!visit?.settled || visit.conversationId !== conversationId) return;
    const lastKnownIndex = messages.findLastIndex((message) => visit.seenIds.has(message.id));
    const live = new Set(activeIncomingIds);
    const incoming = messages.filter((message, index) => !visit.seenIds.has(message.id) && !message.recalledAt &&
      message.senderId !== currentUser?.id && message.kind !== "system" &&
      (live.has(message.id) || (index > lastKnownIndex &&
        (lastKnownIndex >= 0 || Date.parse(message.createdAt) >= visit.newestCreatedAt))));
    for (const message of messages) visit.seenIds.add(message.id);
    visit.newestCreatedAt = Math.max(visit.newestCreatedAt, ...messages.map((message) => Date.parse(message.createdAt) || 0));
    const appended = nearBottomRef.current ? [] : incoming.map((item) => item.id);
    const visible = new Set(messages.filter((item) => !item.recalledAt).map((item) => item.id));
    setLiveBelowIds((prev) => {
      if (!appended.length && prev.every((id) => visible.has(id))) return prev;
      return [...prev.filter((id) => visible.has(id)), ...appended];
    });
  }, [activeIncomingIds, conversationId, currentUser?.id, messages]);

  useEffect(() => {
    if (!isBotConversation) {
      setBotCommands([]);
      return;
    }
    let cancelled = false;
    void mobileApi
      .listConversationBotCommands(conversationId)
      .then((res) => { if (!cancelled) setBotCommands(res.commands || []); })
      .catch(() => { if (!cancelled) setBotCommands([]); });
    return () => { cancelled = true; };
  }, [conversationId, isBotConversation]);

  // A jump may fetch the first row and one or more intervening windows.
  // Keep the original visit separate from the scope of the currently loaded page.
  useLayoutEffect(() => {
    const visit = visitRef.current;
    if (loadingInitial || !visit?.settled || visit.conversationId !== conversationId || !visit.unreadCount) return;
    const laterIncomingIds = new Set(activeIncomingIds.filter((id) => !visit.incomingAtEntry.has(id)));
    setUnreadNavigation((previous) => {
      if (previous === null) return null;
      const next = captureUnreadNavigation(
        rawMessages, visit.unreadCount, currentUser?.id, visit.firstUnreadMessageId,
        {
          previous, laterIncomingIds, recalls, gaps, lastReadSeq: visit.lastReadSeq,
          lastReadMessageId: visit.lastReadMessageId, lastMessageAt: visit.lastMessageAt,
        },
      );
      // Empty first page: wait for a real window. An entirely recalled batch stays closed.
      return previous ? next : next ?? undefined;
    });
  }, [activeIncomingIds, conversationId, currentUser?.id, gaps, loadingInitial, rawMessages, recalls]);

  // Synchronous pre-paint bottom pinning on conversation open & incoming/outgoing messages
  const tailMsg = messages.length > 0 ? messages[messages.length - 1] : undefined;
  const tailMsgId = tailMsg?.id || "";
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (highlightedMessageId) {
      prevTailMsgIdRef.current = tailMsgId;
      return;
    }

    const isInitialForConv = pinnedConvRef.current !== conversationId;
    const isOwnNewTail =
      tailMsgId !== prevTailMsgIdRef.current && tailMsg?.senderId === currentUser?.id && tailMsg?.status === "sending";

    if (isInitialForConv || nearBottomRef.current || isOwnNewTail) {
      el.scrollTop = el.scrollHeight;
      nearBottomRef.current = true;
      setConversationReading(conversationId, Boolean(visitRef.current?.settled) && !document.hidden && !obscuredRef.current);
      setShowScrollBottom(false);
      if (messages.length > 0) {
        pinnedConvRef.current = conversationId;
      }
    }
    prevTailMsgIdRef.current = tailMsgId;
  }, [
    conversationId,
    messages.length,
    tailMsgId,
    unreadNavigation,
    tailMsg?.senderId,
    tailMsg?.status,
    currentUser?.id,
    stickerOpen,
    highlightedMessageId,
    setConversationReading,
  ]);

  useEffect(() => {
    const reconnected = connection === "connected" && previousConnection.current !== "connected";
    previousConnection.current = connection;
    if (reconnected && loadFailed) setLoadAttempt((n) => n + 1);
  }, [connection, loadFailed]);

  // Rendering a successfully loaded latest page is the only automatic read
  // boundary. Prefetching, cached shells and merely receiving WS frames are not.
  useEffect(() => {
    const reading = connection === "connected" && !loadingInitial && visitRef.current?.settled === true && nearBottomRef.current &&
      !document.hidden && !obscured && !highlightedMessageId;
    setConversationReading(conversationId, reading);
    if (reading && latestRenderedMessageId) markRead(conversationId, { messageId: latestRenderedMessageId });
  }, [conversationId, connection, loadingInitial, latestRenderedMessageId, obscured, highlightedMessageId, markRead, setConversationReading]);

  const hasConversation = Boolean(conv);
  const followsLatest = useCallback(
    () => hasConversation && nearBottomRef.current && !highlightedMessageId,
    [hasConversation, highlightedMessageId],
  );
  const { isLayoutScroll, rememberPosition } = useMessageViewport(listRef, followsLatest, contentRef);

  const highlightedRow = highlightedMessageId ? messages.find((m) => m.id === highlightedMessageId) : undefined;
  const targetAvailable = !!highlightedRow;
  const unreadUnavailable = !!highlightedMessageId && (recalls.has(highlightedMessageId) || !!highlightedRow?.recalledAt);
  // Scroll to highlighted message when jumping from search, pin, quote, or unread banner
  useEffect(() => {
    if (pendingUnreadJump.current !== historyTarget?.messageId) pendingUnreadJump.current = null;
    if (!highlightedMessageId) return;
    if (pendingUnreadJump.current && unreadUnavailable) {
      dismissHistoryTarget();
      return;
    }
    if (!targetAvailable && historyTarget?.state !== "loading") {
      dismissHistoryTarget();
      return;
    }
    nearBottomRef.current = false;
    pinnedConvRef.current = conversationId;
    setConversationReading(conversationId, false);
    const target = document.getElementById(`msg-${highlightedMessageId}`);
    if (target) {
      programmaticScrollLockUntilRef.current = Date.now() + 800;
      target.scrollIntoView?.({ behavior: "auto", block: "center" });
      if (listRef.current) {
        const list = listRef.current;
        rememberPosition(list.scrollTop);
        // Centering a recent hit may already expose the tail. The ensuing
        // scroll event can be suppressed while the highlight is settling.
        const atTail = list.scrollHeight - list.clientHeight - list.scrollTop <= BOTTOM_DISTANCE;
        nearBottomRef.current = atTail;
        if (atTail) setLiveBelowIds([]);
        setShowScrollBottom(!atTail);
      }
      const timer = window.setTimeout(() => {
        clearHighlightedMessage();
      }, 2400);
      return () => window.clearTimeout(timer);
    }
  }, [conversationId, highlightedMessageId, historyTarget, targetAvailable, unreadUnavailable, setConversationReading, clearHighlightedMessage, dismissHistoryTarget, rememberPosition]);

  const msgById = useMemo(() => {
    const map = new Map<string, V1Message>();
    for (const m of messages) map.set(m.id, m);
    return map;
  }, [messages]);

  const unreadTarget = unreadNavigation && msgById.get(unreadNavigation.firstMessageId);
  const unreadBoundaryId = unreadTarget ? unreadTarget.id : unreadNavigation?.loadedStartId;
  const continuations = useMemo(() => timelineContinuations(rawMessages, gaps, unreadBoundaryId),
    [rawMessages, gaps, unreadBoundaryId]);
  const partialUnread = !!unreadNavigation && !unreadNavigation.exact;
  const unreadLabel = partialUnread ? "当前可回看的新消息" : "以下为新消息";
  const unreadShown = partialUnread ? unreadNavigation.availableCount : unreadNavigation?.count;
  const showUnreadJump = !!unreadNavigation && !dismissedUnread &&
    !loadFailed && !highlightedMessageId && !unreadTarget?.recalledAt;

  const dismissUnreadBar = useCallback(() => {
    const list = listRef.current;
    const height = unreadBarRef.current?.offsetHeight;
    if (list && height && !nearBottomRef.current) {
      // Removing the bar moves the scrollport up. Keep the row under the reader's finger still.
      list.scrollTop = Math.max(0, list.scrollTop - height);
      rememberPosition(list.scrollTop);
    }
    setDismissedUnread(true);
  }, [rememberPosition]);

  // The divider belongs to this visit, even after its button is dismissed.
  // Measure after the opening bottom pin. Never read layout on every scroll.
  useLayoutEffect(() => {
    const list = listRef.current;
    const line = unreadDividerRef.current;
    if (!showUnreadJump || partialUnread || !unreadNavigation || !list || !line || loadingInitial) return;
    const viewport = list.getBoundingClientRect();
    const marker = line.getBoundingClientRect();
    const reclaimed = nearBottomRef.current ? unreadBarRef.current?.offsetHeight ?? 0 : 0;
    if ((list.clientHeight > 0 && list.scrollHeight <= list.clientHeight + reclaimed + 1) ||
        (marker.height > 0 && marker.top >= viewport.top - reclaimed && marker.bottom <= viewport.bottom)) {
      dismissUnreadBar();
      return;
    }
    if (typeof IntersectionObserver === "undefined") return;
    let active = true;
    const observer = new IntersectionObserver((entries) => {
      if (active && entries.some((entry) => entry.target === line && entry.isIntersecting && entry.intersectionRatio >= 0.99)) {
        dismissUnreadBar();
      }
    }, { root: list, threshold: 0.99 });
    observer.observe(line);
    return () => { active = false; observer.disconnect(); };
  }, [showUnreadJump, partialUnread, unreadNavigation, loadingInitial, unreadBoundaryId, dismissUnreadBar]);

  const actionSource = actionMessageId ? msgById.get(actionMessageId) : undefined;
  const actionMsg = actionSource?.recalledAt ? null : actionSource;
  const selectedSource = freeSelectId ? msgById.get(freeSelectId) : undefined;
  const freeSelectText = selectedSource?.recalledAt ? undefined : selectedSource?.plainText;
  const pendingAction = actionMsg?.status === "failed" || actionMsg?.status === "sending";
  const editingMsg = editing && editingMessageId ? msgById.get(editingMessageId) || null : null;
  const editBase = editDraft?.original;
  const originalSource = useMemo(() => editBase && messageComposerSource(editBase), [editBase]);
  const editUnchanged = !!(editing && editDraft && originalSource && sameComposerSource(originalSource, editDraft));
  const editConflict = useMemo(() => Boolean(editBase && editingMsg && editSourceChanged(editBase, editingMsg)),
    [editBase, editingMsg]);

  useEffect(() => {
    if (editing && (!editingMsg || editingMsg.recalledAt)) setEdit(null);
  }, [editing, editingMsg, setEdit]);

  useEffect(() => {
    if (actionMessageId && !actionMsg) setActionMessageId(null);
    if (freeSelectId && !freeSelectText) setFreeSelectId(null);
    const available = (id: string) => {
      const message = msgById.get(id);
      return message && !message.recalledAt && message.status !== "sending" && message.status !== "failed";
    };
    if (selectedMsgIds.some((id) => !available(id))) setSelectionIds(selectedMsgIds.filter(available));
    if (forwardingIds?.some((id) => !available(id))) {
      setForwardingMessageIds(null);
      showToast("部分消息已不可用，请重新确认选择", "warning");
    }
    if (replyUnavailable && draft?.replyToMessageId && useWorkspaceStore.getState().drafts[conversationId] === draft) {
      const next = updateReplyMention(draft);
      setDraft(conversationId, next.text, "", next.mentions);
      showToast("原消息已不可见，已取消回复", "warning");
    }
  }, [actionMessageId, actionMsg, conversationId, draft, freeSelectId, freeSelectText, msgById, replyUnavailable,
      forwardingIds, selectedMsgIds, setActionMessageId, setDraft, setForwardingMessageIds, setSelectionIds, showToast]);

  useEffect(() => {
    const pendingId = hugePaste?.failedMessageId;
    if (pendingId && messages.some((message) =>
      "opt_" + message.clientMessageId === pendingId && (message.status === "sent" || message.status === "read"))) {
      setHugePaste(null);
    }
  }, [hugePaste?.failedMessageId, messages, setHugePaste]);

  useLayoutEffect(() => {
    if (textareaRef.current) fitComposerHeight(textareaRef.current);
  }, [textValue, conversationId, editing]);

  const hasText = Boolean(textValue);
  useLayoutEffect(() => {
    const field = textareaRef.current;
    if (!field || !hasText || typeof ResizeObserver === "undefined") return;
    // Restored drafts can wrap after bot commands arrive or the viewport changes.
    let width = field.clientWidth;
    const observer = new ResizeObserver(() => {
      if (width === field.clientWidth) return;
      width = field.clientWidth;
      if (width) fitComposerHeight(field);
    });
    observer.observe(field);
    return () => observer.disconnect();
  }, [conversationId, hasText]);

  // @Mention Candidate Detection (including @所有人 at top of group chats!)
  const mentionQuery = useMemo(() => {
    if (editing || !conv || conv.kind !== "group") return null;
    const m = textValue.match(/(?:^|\s)@([^\s@]*)$/);
    return m ? m[1].toLowerCase() : null;
  }, [conv, editing, textValue]);

  const mentionCandidates = useMemo<MentionCandidateItem[]>(() => {
    if (mentionQuery === null || !conv || conv.kind !== "group") return [];
    const includeAll =
      !mentionQuery || "所有人".includes(mentionQuery) || "all".includes(mentionQuery);
    const memberHits: MentionCandidateItem[] = conv.memberIds
      .filter((uid) => uid !== currentUser?.id && Boolean(members[uid]))
      .map((uid) => members[uid])
      .filter((u) => u.displayName.toLowerCase().includes(mentionQuery))
      .slice(0, 6)
      .map((u) => ({
        id: u.id,
        displayName: u.displayName,
        avatarUrl: u.avatarUrl,
        avatarColor: u.avatarColor,
        role: u.role,
      }));
    if (includeAll) {
      return [{ id: "all", displayName: "所有人", isAll: true }, ...memberHits];
    }
    return memberHits;
  }, [mentionQuery, conv, members, currentUser]);

  const insertMention = (userId: string, displayName: string) => {
    if (editing || savingEdit) return;
    const next = insertComposerMention(textValue, draft?.mentions || [], userId, displayName, mentionQuery !== null);
    setDraft(conversationId, next.text, replyToId, next.mentions);
    setDismissedMentionText(null);
    textareaRef.current?.focus({ preventScroll: true });
  };

  const visibleBotCommands = useMemo(() => {
    const query = slashMenu === "typed" ? /^\/([^\s]*)$/u.exec(textValue)?.[1]?.toLowerCase() || "" : "";
    return botCommands.filter((command) => command.command.replace(/^\//u, "").toLowerCase().startsWith(query));
  }, [botCommands, slashMenu, textValue]);
  const showSuggestions = !editing && !isComposingIme && !stickerOpen && !selectMode;
  const mentionMenuVisible = showSuggestions && mentionCandidates.length > 0 && dismissedMentionText !== textValue;
  const slashMenuVisible = showSuggestions && !mentionMenuVisible && !!slashMenu && isBotConversation && visibleBotCommands.length > 0;
  const menuCount = mentionMenuVisible ? mentionCandidates.length : slashMenuVisible ? visibleBotCommands.length : 0;
  const menuIds = mentionMenuVisible
    ? mentionCandidates.map((candidate) => candidate.id).join(",")
    : visibleBotCommands.map((command) => `${command.botId || ""}/${command.command}`).join(",");
  const menuKey = `${conversationId}:${mentionMenuVisible ? "mention" : "slash"}:${textValue}:${menuIds}`;
  const activeMenuIndex = menuSelection.key === menuKey ? Math.min(menuSelection.index, menuCount - 1) : 0;
  const menuId = `chat-autocomplete-${conversationId}`;

  useLayoutEffect(() => {
    const list = autocompleteRef.current;
    if (!list || menuCount <= 0) return;
    const option = list.querySelector<HTMLElement>(`[data-autocomplete-index="${activeMenuIndex}"]`);
    if (option) revealChatAutocompleteOption(list, option);
  }, [activeMenuIndex, menuCount, menuKey]);

  useLayoutEffect(() => {
    if (!conv) return;
    if (actionMessageId) {
      if (!reactionPickerExpanded || !actionMsg || pendingAction) return;
      return registerChatBackLayer({
        conversationId, actionMessageId, dismiss: () => setReactionPickerExpanded(false),
      });
    }
    let dismiss: (() => void) | undefined;
    if (reviewOriginal) dismiss = () => setReviewOriginal(null);
    else if (reactionInspector) dismiss = () => setReactionInspector(null);
    else if (freeSelectText) dismiss = () => setFreeSelectId(null);
    else if (topicsSheetOpen) dismiss = () => setTopicsSheetOpen(false);
    else if (attachSheetOpen) dismiss = () => setAttachSheetOpen(false);
    else if (mentionMenuVisible) dismiss = () => setDismissedMentionText(textValue);
    else if (slashMenuVisible) dismiss = () => setSlashMenu(null);
    else if (stickerOpen && !editing && !selectMode) dismiss = () => setStickerOpen(false);
    else if (hugePaste && !editing && !selectMode && !uploading) dismiss = () => setHugePaste(null);
    if (dismiss) return registerChatBackLayer({ conversationId, dismiss });
  }, [actionMessageId, actionMsg, attachSheetOpen, conv, conversationId, editing, freeSelectText, hugePaste,
    mentionMenuVisible, pendingAction, reactionInspector, reactionPickerExpanded, reviewOriginal, selectMode, setHugePaste,
    slashMenuVisible, stickerOpen, textValue, topicsSheetOpen, uploading]);

  const insertBotCommand = (command: BotCommandSpec) => {
    const token = command.command.startsWith("/") ? command.command : `/${command.command}`;
    // Only a known command or its partial token can be replaced. A path such as /tmp/project is body text.
    const prefix = /^\/(\S*)/u.exec(textValue);
    const replace = prefix && botCommands.some((cmd) =>
      cmd.command.replace(/^\//u, "").toLowerCase().startsWith(prefix[1].toLowerCase()));
    const body = replace ? textValue.slice(prefix[0].length) : textValue;
    const next = token + (/^\s/u.test(body) ? "" : " ") + body;
    setDraft(conversationId, next, replyToId, reconcileComposerMentions(textValue, next, draft?.mentions || []));
    setSlashMenu(null);
    textareaRef.current?.focus({ preventScroll: true });
  };

  const returnToLatest = () => {
    dismissHistoryTarget();
    nearBottomRef.current = true;
    setConversationReading(conversationId, Boolean(visitRef.current?.settled) && !document.hidden && !obscured);
    setShowScrollBottom(false);
    setDismissedUnread(true);
    if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight;
    if (visitRef.current?.settled && latestRenderedMessageId) markRead(conversationId, { messageId: latestRenderedMessageId });
  };

  const startReplyToMessage = (target: V1Message) => {
    if (editing || savingEdit || target.status === "sending" || target.status === "failed" ||
        target.recalledAt || target.hiddenByCurrentUser) return;
    const label = members[target.senderId]?.displayName || target.senderName;
    const autoMention = conv?.kind === "group" && replyAutoMention && target.senderId &&
      target.senderId !== currentUser?.id && label
      ? { messageId: target.id, userId: target.senderId, label }
      : undefined;
    const next = updateReplyMention(draft, autoMention);
    setDraft(conversationId, next.text, target.id, next.mentions);
    textareaRef.current?.focus({ preventScroll: true });
  };

  const handleTextChange = (node: HTMLTextAreaElement) => {
    const val = node.value;
    const saved = beforeInput.current;
    beforeInput.current = null;
    const mentions = reconcileComposerMentions(textValue, val, editing ? editDraft.mentions : draft?.mentions || [], {
      caret: node.selectionStart, selection: saved?.text === textValue ? saved : undefined,
    });
    if (editing) {
      setEditDraft({ ...editDraft, text: val, mentions });
      return;
    }
    setDraft(conversationId, val, replyToId, mentions);
    setDismissedMentionText(null);
    if (/^\/[^\s]*$/u.test(val) && isBotConversation && botCommands.length > 0) {
      setSlashMenu("typed");
    } else if (slashMenu) {
      setSlashMenu(null);
    }
    // A paste followed immediately by Send must not race its own typing notice.
    if (!val.trim()) return cancelTypingNotice();
    if (conv?.kind === "saved" || typingTimer.current !== undefined || Date.now() - lastTypingSentRef.current < 2600) return;
    const epoch = useWorkspaceStore.getState().sessionEpoch;
    typingTimer.current = setTimeout(() => {
      typingTimer.current = undefined;
      const workspace = useWorkspaceStore.getState();
      if (!isCurrentComposer(epoch) || document.hidden || workspace.editingMessageId ||
          !workspace.conversations[conversationId] || !workspace.drafts[conversationId]?.text.trim()) return;
      lastTypingSentRef.current = Date.now();
      void mobileApi.sendConversationTyping(conversationId, "typing").catch(() => {});
    }, 250);
  };

  const insertText = (token: string, range?: ComposerSelection) => {
    const next = selection.insert(token, range);
    setDraft(conversationId, next, replyToId, reconcileComposerMentions(textValue, next, draft?.mentions || []));
    setDismissedMentionText(next);
    setSlashMenu(null);
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    beforeInput.current = selection.read();
    if (editing || uploading || isComposingIme) return;
    const pasted = e.clipboardData?.getData("text/plain") || "";
    if (pasted.length > HUGE_PASTE_CHAR_THRESHOLD) {
      e.preventDefault();
      setHugePaste({
        text: pasted,
        selection: selection.read(),
        charCount: pasted.length,
        byteSize: new TextEncoder().encode(pasted).byteLength,
      });
    }
  };

  const isCurrentComposer = (epoch: number) => textareaRef.current !== null &&
    useWorkspaceStore.getState().sessionEpoch === epoch &&
    useNavStore.getState().activeChatId === conversationId;

  const needsMentionReview = () => {
    if (conv?.kind !== "group" || !draft?.mentions?.some((m) => m.unconfirmedBroadcast)) return false;
    showToast(broadcastWarning, "warning");
    return true;
  };

  const handleSendHugePasteAsTxt = async () => {
    if (!hugePaste || uploading || editing || (!hugePaste.failedMessageId && needsMentionReview())) return;
    const epoch = useWorkspaceStore.getState().sessionEpoch;
    const releaseWrite = beginMobileWrite();
    setUploading(true);
    try {
      const pendingId = hugePaste.failedMessageId;
      if (pendingId) {
        const sent = await retryFailedMessage(conversationId, pendingId);
        if (!sent || !isCurrentComposer(epoch)) return;
      } else {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
        const att = await nativeBridge.uploadTextAttachment(conversationId, "pasted-" + stamp + ".txt", hugePaste.text);
        if (!isCurrentComposer(epoch)) return;
        returnToLatest();
        const sent = await sendWorkspaceMessage(conversationId, textValue, replyToId, [att],
          composerBlocks(textValue, draft?.mentions || []), draft ?? null);
        if (!isCurrentComposer(epoch)) return;
        if (!sent) {
          // Retry the accepted attachment with the same client id, not a new
          // upload that would reserve the user's quota a second time.
          const failed = useWorkspaceStore.getState().messagesByConv[conversationId]?.find((m) =>
            m.status === "failed" && m.attachments?.some((file) => file.id === att.id));
          if (failed) setHugePaste({ ...hugePaste, failedMessageId: failed.id });
          return;
        }
      }
      setHugePaste(null);
      showToast("长文本已转为 .txt 附件发送", "success");
    } catch (err) {
      if (isCurrentComposer(epoch)) showToast(err instanceof Error ? err.message : "上传文本附件失败", "danger");
    } finally {
      setUploading(false);
      releaseWrite();
    }
  };

  const sendDisabled = !textValue.trim() || uploading || savingEdit || isComposingIme || editConflict || editUnchanged;

  const handleSend = async () => {
    const trimmed = textValue.trim();
    if (!trimmed || uploading || savingEdit || isComposingIme || (editUnchanged && !editConflict)) return;
    textareaRef.current?.focus({ preventScroll: true });
    nativeBridge.haptic("light");
    if (editing) {
      if (!editingMsg || editingMsg.recalledAt) return;
      if (editConflict) {
        setReviewOriginal(editingMsg);
        return;
      }
      const epoch = useWorkspaceStore.getState().sessionEpoch;
      setSavingEdit(true);
      try {
        const saved = await editWorkspaceMessage(conversationId, editingMsg.id, textValue, editDraft);
        if (saved && isCurrentComposer(epoch) && useWorkspaceStore.getState().editingMessageId === editingMsg.id) {
          setEdit(null);
        }
      } finally {
        setSavingEdit(false);
      }
      return;
    }
    if (needsMentionReview()) return;
    cancelTypingNotice();
    returnToLatest();
    await sendWorkspaceMessage(conversationId, trimmed, replyToId, undefined,
      composerBlocks(textValue, draft?.mentions || []), draft ?? null);
  };

  const handleUploadPick = async (mode: "image" | "file") => {
    if (uploading || editing) return;
    setAttachSheetOpen(false);
    if (needsMentionReview()) return;
    const epoch = useWorkspaceStore.getState().sessionEpoch;
    const releaseWrite = beginMobileWrite();
    let picked: Awaited<ReturnType<typeof nativeBridge.pickMedia>> = [];
    setUploading(true);
    try {
      picked = await nativeBridge.pickMedia(mode, true);
      if (!picked.length || !isCurrentComposer(epoch)) return;
      const uploaded: V1MessageAttachment[] = [];
      for (const file of picked) {
        const att = await nativeBridge.uploadConversationFile(conversationId, file.id);
        if (!isCurrentComposer(epoch)) return;
        uploaded.push(att);
      }
      returnToLatest();
      await sendWorkspaceMessage(conversationId, textValue, replyToId, uploaded,
        composerBlocks(textValue, draft?.mentions || []), draft ?? null);
    } catch (err) {
      if (isCurrentComposer(epoch)) showToast(err instanceof Error ? err.message : "上传文件失败", "danger");
    } finally {
      for (const file of picked) nativeBridge.releasePickedFile(file);
      setUploading(false);
      releaseWrite();
    }
  };

  const jumpToUnread = () => {
    if (!unreadNavigation || !listRef.current) return;
    const list = listRef.current;
    const targetId = unreadNavigation.firstMessageId;
    const target = document.getElementById(`msg-${targetId}`);
    if (!target || !list.contains(target)) {
      pendingUnreadJump.current = targetId;
      setDismissedUnread(true);
      jumpToMessage(conversationId, targetId);
      return;
    }
    localUnreadJump.current = targetId;
    setDismissedUnread(true);
  };

  // A height change can cancel an in-flight WebView scroll. Measure the final list.
  useLayoutEffect(() => {
    const targetId = localUnreadJump.current;
    if (!targetId) return;
    localUnreadJump.current = null;
    const list = listRef.current;
    const target = document.getElementById(`msg-${targetId}`);
    if (!dismissedUnread || unreadNavigation?.firstMessageId !== targetId || !list || !target || !list.contains(target)) return;
    const marker = unreadDividerRef.current?.getBoundingClientRect();
    const anchor = marker?.height ? marker : target.getBoundingClientRect();
    const top = Math.max(0, list.scrollTop + anchor.top - list.getBoundingClientRect().top - 12);
    // Short conversations can stay at the bottom without emitting a scroll event.
    const leavesBottom = list.scrollHeight - list.clientHeight - top > BOTTOM_DISTANCE;
    programmaticScrollLockUntilRef.current = leavesBottom ? Date.now() + 750 : 0;
    setShowScrollBottom(leavesBottom);
    if (leavesBottom) {
      rememberPosition(top);
      nearBottomRef.current = false;
      setConversationReading(conversationId, false);
    }
    const motionReduced = reducedMotion || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (typeof list.scrollTo === "function") list.scrollTo({ top, behavior: motionReduced ? "auto" : "smooth" });
    else list.scrollTop = top;
  }, [conversationId, dismissedUnread, reducedMotion, rememberPosition, setConversationReading, unreadNavigation?.firstMessageId]);

  const visibleTypers = typers.filter((entry) => entry.expiresAt > Date.now());
  const thinkingTypers = visibleTypers.filter((entry) => entry.state === "thinking");
  const statusTypers = thinkingTypers.length > 0 ? thinkingTypers : visibleTypers;
  const typingNames = statusTypers.slice(0, 2).map((entry) => entry.displayName).join("、");
  const typingStatus = `${typingNames}${statusTypers.length > 2 ? `等 ${statusTypers.length} 人` : ""} ${thinkingTypers.length > 0 ? "正在思考…" : "正在输入…"}`;

  if (!conv) return null;

  const displayConvTitle =
    conv.kind === "direct" && directPeer?.displayName ? directPeer.displayName : conv.title;

  const avatarKind =
    conv.kind === "saved"
      ? "saved"
      : conv.kind === "group"
      ? "group"
      : isBotConversation
      ? "bot"
      : "user";

  // Check if actionMsg has favoritable sticker/image
  const getFavoriteInputForMsg = (m: V1Message) => {
    if (isPendingMediaMessage(m)) return null;
    const emBlock = m.blocks?.length === 1 && m.blocks[0].type === "emoji" ? m.blocks[0] : null;
    if (emBlock) {
      if (emBlock.shortcode.startsWith("custom:")) {
        return { messageId: m.id, customEmoteId: emBlock.shortcode.slice("custom:".length) };
      }
      return { messageId: m.id, emoteKey: emBlock.shortcode };
    }
    const singleBuilt = isSingleBuiltInSticker(m.plainText);
    if (singleBuilt) {
      return { messageId: m.id, emoteKey: `${singleBuilt.packId}:${singleBuilt.id}` };
    }
    const imgAtt = m.attachments?.find((a) => a.id && isStickerImageMimeType(a.mimeType));
    if (imgAtt) {
      return { messageId: m.id, attachmentId: imgAtt.id };
    }
    return null;
  };

  const actionMsgCollapsed = actionMsg
    ? isMessageEffectivelyCollapsed(actionMsg, collapsePrefs, messageCollapseOverrides)
    : false;

  return (
    <div className="fixed inset-0 z-30 flex flex-col bg-[var(--dl-bg)] pb-[var(--ime-height)]">
      {/* Sticky Glass Chat Header */}
      <header className="pt-[var(--safe-top)] bg-[var(--dl-surface)] dl-glass border-b border-[var(--dl-border)] shrink-0 z-20">
        <div className="h-14 px-1 flex items-center justify-between">
          <button
            type="button"
            onClick={selectMode ? () => setSelectionIds(null) : closeChat}
            aria-label={selectMode ? "退出多选" : "返回会话列表"}
            className="size-11 rounded-full flex items-center justify-center text-[var(--dl-text)] active:bg-[var(--dl-card)] shrink-0"
          >
            <ArrowLeft size={21} />
          </button>

          <button
            type="button"
            onClick={() => setChatDetailOpen(true)}
            className="flex-1 min-w-0 min-h-11 flex items-center gap-2.5 text-left active:opacity-80"
          >
            <Avatar
              name={displayConvTitle}
              className="max-[359px]:hidden"
              src={conv.avatarUrl || directPeer?.avatarUrl}
              emoji={conv.avatarEmoji}
              kind={avatarKind}
              color={avatarKind === "bot" ? directPeer?.avatarColor : undefined}
              size={38}
            />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="text-[15px] font-bold text-[var(--dl-text)] truncate">
                  {displayConvTitle}
                </span>
                {conv.notificationLevel === "muted" && (
                  <BellOff size={13} className="text-[var(--dl-text-muted)] shrink-0" />
                )}
              </div>
              <div className="text-[11px] text-[var(--dl-text-muted)] truncate">
                {statusTypers.length > 0 ? (
                  <span role="status" aria-live="polite" aria-atomic="true" data-testid="header-typing-status"
                    className="font-medium text-[var(--dl-accent)]">
                    {typingStatus}
                  </span>
                ) : conv.kind === "group" ? (
                  `${conv.memberIds.length} 位成员`
                ) : conv.kind === "saved" ? (
                  "仅自己可见 · 跨端同步"
                ) : isBotConversation ? (
                  directPeer?.botOnline === true ? (
                    <span className="inline-flex items-center gap-1.5">
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" />
                      <span>在线 · AI 智能体实时通道</span>
                    </span>
                  ) : directPeer?.botOnline === false ? (
                    <span className="inline-flex items-center gap-1.5 text-amber-600 dark:text-amber-400">
                      <span className="w-1.5 h-1.5 rounded-full bg-amber-500 shrink-0" />
                      <span className="truncate">离线 · 监听未连接（上线后自动处理）</span>
                    </span>
                  ) : (
                    "AI 智能体实时通道"
                  )
                ) : (
                  "加密传输会话"
                )}
              </div>
            </div>
          </button>

          {(() => {
            const localTopicCount = messages.filter(
              (m) => !m.recalledAt && (m.threadReplyCount || 0) > 0
            ).length;
            return (
              <button
                type="button"
                onClick={() => {
                  setTopicsSheetOpen(true);
                  void mobileApi
                    .listConversationThreads(conversationId)
                    .then((res) => setRemoteThreads(res.threads || []))
                    .catch(() => {});
                }}
                aria-label="本会话话题列表"
                className="relative size-11 rounded-full flex items-center justify-center text-[var(--dl-text)] active:bg-[var(--dl-card)] shrink-0"
              >
                <MessageSquareText size={19} />
                {localTopicCount > 0 && (
                  <span className="absolute top-0.5 right-0.5 px-1 min-w-[14px] h-3.5 rounded-full bg-[var(--dl-accent)] text-on-accent text-[9.5px] font-bold flex items-center justify-center tabular-nums">
                    {localTopicCount}
                  </span>
                )}
              </button>
            );
          })()}

          <button
            type="button"
            onClick={() => openSearchInConversation(conversationId)}
            aria-label="搜索本会话聊天记录"
            className="size-11 rounded-full flex items-center justify-center text-[var(--dl-text)] active:bg-[var(--dl-card)] shrink-0"
          >
            <Search size={18} />
          </button>

          <button
            type="button"
            onClick={() => setChatDetailOpen(true)}
            aria-label="打开会话详情"
            className="size-11 rounded-full flex items-center justify-center text-[var(--dl-text)] active:bg-[var(--dl-card)] shrink-0"
          >
            <MoreHorizontal size={20} />
          </button>
        </div>

        <SearchReturnButton />

        {/* Pinned Message Banner (multi-pin cycling + jumpToMessage + safe local dismiss) */}
        {(() => {
          const pinnedIds = conv.pinnedMessageIds || [];
          if (pinnedIds.length === 0 || pinBannerHidden) return null;
          const activePinIdx = pinIndex % pinnedIds.length;
          const activePinId = pinnedIds[activePinIdx];
          const activePinMsg = msgById.get(activePinId);
          return (
            <div className="pl-3.5 pr-1 py-0.5 border-t border-[var(--dl-border)] bg-[var(--dl-card)]/65 flex items-center justify-between gap-1">
              <button
                type="button"
                onClick={() => {
                  void jumpToMessage(conversationId, activePinId);
                  if (pinnedIds.length > 1) {
                    setPinIndex((i) => (i + 1) % pinnedIds.length);
                  }
                }}
                className="min-h-11 min-w-0 flex-1 flex items-center gap-2 text-left"
              >
                <Pin size={13} className="text-[var(--dl-accent)] shrink-0" />
                <div className="min-w-0">
                  <div className="text-[10px] font-semibold text-[var(--dl-accent)]">
                    置顶消息
                    {pinnedIds.length > 1 ? ` ${activePinIdx + 1}/${pinnedIds.length} · 点击切换` : ""}
                  </div>
                  <div className="text-[12px] text-[var(--dl-text)] truncate">
                    {activePinMsg?.plainText || "点击定位历史置顶消息"}
                  </div>
                </div>
              </button>
              <button
                type="button"
                onClick={() => setPinBannerHidden(true)}
                aria-label="暂时收起置顶横幅"
                className="dl-search-tool text-muted"
              >
                <X size={14} />
              </button>
            </div>
          );
        })()}
      </header>

      <ConnectionNotice />
      <HistoryNotice conversationId={conversationId} failed={loadFailed || refreshFailed} reload={() => {
        if (loadFailed) setLoadAttempt((n) => n + 1);
        else void loadConversationMessages(conversationId, true);
      }} />
      {showUnreadJump && unreadNavigation && (
        <div ref={unreadBarRef} className="flex shrink-0 items-center border-b border-[var(--dl-border)] bg-[var(--dl-accent-soft)] text-[var(--dl-accent)]">
          <button
            type="button"
            onClick={jumpToUnread}
            className="flex min-h-11 min-w-0 flex-1 items-center justify-center gap-1.5 py-1.5 pl-11 pr-1 text-[13px] font-semibold tabular-nums"
          >
            <ArrowUp size={15} aria-hidden="true" className="shrink-0" />
            <span>
              {unreadNavigation.count} 条新消息
              {partialUnread && ` · 当前可回看 ${unreadNavigation.availableCount} 条`}
            </span>
          </button>
          <button
            type="button"
            aria-label="关闭新消息回看提示"
            onClick={dismissUnreadBar}
            className="flex size-11 shrink-0 items-center justify-center rounded-full active:bg-[var(--dl-card)]"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Message Stream */}
      <div
        ref={listRef}
        data-testid="chat-message-scroll"
        onClick={() => {
          if (stickerOpen) setStickerOpen(false);
          if (slashMenu) setSlashMenu(null);
        }}
        onScroll={(e) => {
          const el = e.currentTarget;
          if (isLayoutScroll(el)) return;
          const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
          const wasNearBottom = nearBottomRef.current;
          const isBottom = dist <= BOTTOM_DISTANCE;
          if (Date.now() >= programmaticScrollLockUntilRef.current || !isBottom) {
            nearBottomRef.current = isBottom;
            setConversationReading(conversationId, isBottom && Boolean(visitRef.current?.settled) && !document.hidden && !obscured);
            if (!wasNearBottom && isBottom) {
              setLiveBelowIds([]);
              if (visitRef.current?.settled && latestRenderedMessageId) markRead(conversationId, { messageId: latestRenderedMessageId });
            }
          }
          setShowScrollBottom(!nearBottomRef.current);
          if (
            el.scrollTop < 120 && !highlightedMessageId &&
            hasMoreBefore !== false &&
            !loadingOlder &&
            messages.length >= 20
          ) {
            const anchor = messages[0] && document.getElementById(`msg-${messages[0].id}`);
            const top = anchor?.offsetTop ?? 0;
            void loadOlderMessages(conversationId).then((added) => {
              if (added > 0 && anchor) requestAnimationFrame(() => {
                if (listRef.current === el && el.contains(anchor) && !nearBottomRef.current) {
                  el.scrollTop += anchor.offsetTop - top;
                }
              });
            });
          }
        }}
        className="flex-1 overflow-y-auto overflow-x-hidden min-w-0 py-2 overscroll-contain relative [overflow-anchor:none]"
      >
        <div ref={contentRef} className="min-h-full w-full min-w-0 flex flex-col justify-end">
          {messages.length === 0 ? (
            <div className="py-12 text-center text-[12px] text-[var(--dl-text-muted)]">
              {loadingInitial ? "正在同步近期消息…" : loadFailed ? null : "还没有消息，发一句打个招呼吧。"}
            </div>
          ) : (
            messages.map((msg, idx) => {
              const prev = idx > 0 ? messages[idx - 1] : null;
              const next = idx < messages.length - 1 ? messages[idx + 1] : null;
              const showDate = !prev || !isSameCalendarDay(prev.createdAt, msg.createdAt);
              const gap = gaps.get(msg.id);
              const startsUnread = msg.id === unreadBoundaryId && !msg.recalledAt;
              const groupedWithPrev = continuations.has(msg.id);
              const groupedWithNext = !!next && continuations.has(next.id);
              return (
                <React.Fragment key={msg.id}>
                  {gap && <HistoryGap key={gap} conversationId={conversationId} after={gap} />}
                  {showDate && (
                    <div className="my-2.5 flex justify-center">
                      <span className="px-3 py-0.5 rounded-full text-[11px] font-medium text-[var(--dl-text-muted)] bg-[var(--dl-card)]/85">
                        {formatDateDivider(msg.createdAt)}
                      </span>
                    </div>
                  )}
                  {startsUnread && unreadNavigation && (
                    <div ref={unreadDividerRef} role="separator" aria-label={unreadLabel}
                      aria-description={`${partialUnread ? "当前可回看 " : ""}${unreadShown} 条新消息`}
                      className="my-3 mx-4 flex items-center gap-2 text-xs font-medium text-[var(--dl-accent)]">
                      <span className="h-px flex-1 bg-current opacity-25" aria-hidden="true" />
                      <span>{unreadLabel} · {unreadShown} 条</span>
                      <span className="h-px flex-1 bg-current opacity-25" aria-hidden="true" />
                    </div>
                  )}
                  <MessageItem
                    msg={msg}
                    isOwn={msg.senderId === currentUser?.id}
                    isGroup={conv.kind === "group"}
                    senderColor={members[msg.senderId]?.avatarColor}
                    replyTarget={msg.replyToId ? msgById.get(msg.replyToId) : undefined}
                    highlighted={highlightedMessageId === msg.id}
                    groupedWithPrev={groupedWithPrev}
                    repeatedMinute={continuations.get(msg.id) === "same-minute"}
                    groupedWithNext={groupedWithNext}
                    editing={editing}
                    onQuickReply={startReplyToMessage}
                    onMentionSender={insertMention}
                    onJumpToMessage={(targetId) => {
                      jumpToMessage(conversationId, targetId);
                    }}
                    selectMode={selectMode}
                    selected={selectedMsgIds.includes(msg.id)}
                    onToggleSelect={(id) => {
                      if (!selectedMsgIds.includes(id) && selectedMsgIds.length >= 20) {
                        showToast("每次最多转发 20 条消息", "warning");
                        return;
                      }
                      const ids = new Set(selectedMsgIds);
                      if (!ids.delete(id)) ids.add(id);
                      setSelectionIds(messages.filter((m) => ids.has(m.id)).map((m) => m.id));
                    }}
                    onInspectReaction={(emoji, users) => setReactionInspector({ emoji, users })}
                  />
                </React.Fragment>
              );
            })
          )}
        </div>
      </div>

      {/* Floating Scroll-to-Bottom Button (with live unread-below badge) */}
      {(showScrollBottom || liveBelowCount > 0) && (
        <div className="relative h-0 shrink-0">
          <button
            type="button"
            onPointerDown={(e) => e.preventDefault()}
            onClick={() => {
              setLiveBelowIds([]);
              returnToLatest();
            }}
            aria-label={liveBelowCount > 0 ? `回到底部，查看 ${liveBelowCount} 条新消息` : "回到底部"}
            className="absolute right-3 bottom-3 z-20 min-w-11 h-11 px-3 rounded-full bg-[var(--dl-surface)] border border-[var(--dl-border)] shadow-md flex items-center justify-center gap-1.5 text-[var(--dl-text)] active:scale-95"
          >
            {liveBelowCount > 0 && (
              <span className="text-[12px] font-semibold text-[var(--dl-accent)] tabular-nums">
                {liveBelowCount > 99 ? "99+" : liveBelowCount}
              </span>
            )}
            <ArrowDown size={18} />
          </button>
        </div>
      )}

      {/* Preserve the draft and outstanding uploads while the selection bar takes over. */}
      <div hidden={selectMode} className={selectMode ? undefined : "contents"}>
      {/* Floating @Mention Candidate Bar */}
      {mentionMenuVisible && (
        <div
          ref={autocompleteRef}
          id={menuId}
          role="listbox"
          aria-label="提及成员"
          data-testid="mention-candidate-bar"
          className="mx-3 mb-1.5 rounded-2xl bg-[var(--dl-surface)] border border-[var(--dl-border)] shadow-lg overflow-hidden divide-y divide-[var(--dl-border)]/50 max-h-48 overflow-y-auto z-20"
        >
          {mentionCandidates.map((u, index) => (
            <button
              key={u.id}
              id={`${menuId}-${index}`}
              role="option"
              aria-selected={activeMenuIndex === index}
              data-autocomplete-index={index}
              type="button"
              tabIndex={-1}
              onPointerDown={(e) => e.preventDefault()}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => insertMention(u.id, u.displayName)}
              className={`w-full px-3.5 py-2.5 flex items-center gap-2.5 text-left active:bg-[var(--dl-card)] ${activeMenuIndex === index ? "bg-[var(--dl-accent-soft)]" : ""}`}
            >
              {u.isAll ? (
                <div className="w-7 h-7 rounded-full bg-amber-500/18 text-amber-600 dark:text-amber-300 flex items-center justify-center shrink-0">
                  <AtSign size={15} />
                </div>
              ) : (
                <Avatar
                  name={u.displayName}
                  src={u.avatarUrl}
                  kind={u.role === "bot" ? "bot" : "user"}
                  color={u.avatarColor}
                  size={28}
                />
              )}
              <span className="text-[14px] font-medium text-[var(--dl-text)] truncate">
                {u.isAll ? "@所有人" : u.displayName}
              </span>
              {u.isAll && (
                <span className="ml-auto text-[11px] text-[var(--dl-text-muted)] shrink-0">
                  提醒全体群成员
                </span>
              )}
              {u.role === "bot" && (
                <span className="px-1.5 py-0.2 rounded text-[10px] font-semibold bg-[var(--dl-accent-soft)] text-[var(--dl-accent)]">
                  BOT
                </span>
              )}
            </button>
          ))}
        </div>
      )}

      {/* Floating / Bot Command Picker (ONLY in bot conversations!) */}
      {slashMenuVisible && (
        <div
          ref={autocompleteRef}
          id={menuId}
          role="listbox"
          aria-label="机器人指令"
          className="mx-3 mb-1.5 rounded-2xl bg-[var(--dl-surface)] border border-[var(--dl-border)] shadow-lg overflow-hidden divide-y divide-[var(--dl-border)]/50 max-h-52 overflow-y-auto z-20"
        >
          {visibleBotCommands.map((cmd, index) => (
            <button
              key={`${cmd.botId || "b"}_${cmd.command}`}
              id={`${menuId}-${index}`}
              role="option"
              aria-selected={activeMenuIndex === index}
              data-autocomplete-index={index}
              type="button"
              tabIndex={-1}
              onPointerDown={(e) => e.preventDefault()}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => insertBotCommand(cmd)}
              className={`w-full px-3.5 py-2.5 flex items-center justify-between gap-3 text-left active:bg-[var(--dl-card)] ${activeMenuIndex === index ? "bg-[var(--dl-accent-soft)]" : ""}`}
            >
              <span className="font-mono text-[13px] font-semibold text-[var(--dl-accent)]">
                {cmd.command.startsWith("/") ? cmd.command : `/${cmd.command}`}
              </span>
              <span className="text-[12px] text-[var(--dl-text-muted)] truncate">
                {cmd.description}
              </span>
            </button>
          ))}
        </div>
      )}

      {/* Huge Paste -> .txt Attachment Prompt Banner */}
      {hugePaste && !editing && (
        <div
          data-testid="huge-paste-banner"
          className="px-3.5 py-2.5 bg-[var(--dl-surface)] border-t border-[var(--dl-border)] flex items-center justify-between gap-2 shrink-0"
        >
          <div className="min-w-0 flex-1 flex items-center gap-2">
            <FileText size={16} className="text-[var(--dl-accent)] shrink-0" />
            <div className="min-w-0">
              <div className="text-[12.5px] font-semibold text-[var(--dl-text)] truncate">
                检测到长文本粘贴（{hugePaste.charCount.toLocaleString()} 字 ·{" "}
                {formatBytes(hugePaste.byteSize)}）
              </div>
              <div className="text-[11px] text-[var(--dl-text-muted)] truncate">
                建议转为 .txt 附件发送，保持群聊清晰易读
              </div>
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              disabled={uploading || isComposingIme}
              onClick={() => {
                textareaRef.current?.focus({ preventScroll: true });
                insertText(hugePaste.text.replace(/\r\n?/gu, "\n"), hugePaste.selection);
                setHugePaste(null);
              }}
              className="px-2.5 py-1.5 rounded-xl bg-[var(--dl-card)] text-[11.5px] font-medium text-[var(--dl-text-muted)]"
            >
              直接粘贴
            </button>
            <button
              type="button"
              disabled={uploading || isComposingIme}
              onClick={() => void handleSendHugePasteAsTxt()}
              className="px-2.5 py-1.5 rounded-xl bg-[var(--dl-accent)] text-on-accent text-[11.5px] font-semibold disabled:opacity-50"
            >
              {hugePaste.failedMessageId ? "重试发送 .txt" : "转为 .txt 发送"}
            </button>
            <button
              type="button"
              aria-label="忽略长文本提示"
              disabled={uploading}
              onClick={() => setHugePaste(null)}
              className="p-1 text-[var(--dl-text-muted)]"
            >
              <X size={15} />
            </button>
          </div>
        </div>
      )}

      {/* A restored reply can point outside the loaded history window. */}
      {(editingMsg || (!editing && replyToId)) && (
        <div className="pl-3.5 pr-1 bg-[var(--dl-surface)] border-t border-[var(--dl-border)] flex items-center gap-2 shrink-0">
          {editingMsg ? (
            <div className="min-w-0 flex-1 flex items-center gap-2 text-[12.5px]">
              <Edit3 size={14} className="text-accent shrink-0" />
              {editConflict && !savingEdit ? (
                <>
                  <span role="status" className="flex-1 font-medium text-text">原消息已更新</span>
                  <button type="button" className="min-h-11 px-2 font-medium text-accent"
                    onClick={() => setReviewOriginal(editingMsg)}>核对原文</button>
                </>
              ) : (
                <>
                  <span className="shrink-0 font-medium text-text">编辑消息</span>
                  <span className="truncate text-muted">
                    {editingMsg.attachments?.length ? `保留 ${editingMsg.attachments.length} 个附件` : editingMsg.plainText}
                  </span>
                </>
              )}
            </div>
          ) : (
            <button
              type="button"
              aria-label="定位回复原消息"
              aria-describedby={`reply-preview-${conversationId}`}
              disabled={replyHistory?.state === "loading"}
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => { if (replyToId) jumpToMessage(conversationId, replyToId); }}
              className="min-w-0 min-h-11 flex-1 flex items-center gap-2 text-left text-[12.5px] text-muted"
            >
              <Reply size={15} className="shrink-0 text-accent" />
              <span id={`reply-preview-${conversationId}`} className="min-w-0 flex-1 truncate">
                <span className="font-medium text-text">
                  {replyTarget ? `回复 ${members[replyTarget.senderId]?.displayName || replyTarget.senderName || "成员"}：` : "回复："}
                </span>
                <span>{replyTarget ? replyTarget.plainText || "[媒体消息]" : "原消息尚未加载"}</span>
              </span>
              {!replyTarget && (
                <span className="shrink-0 text-accent">{replyHistory?.state === "loading" ? "定位中…" : "定位"}</span>
              )}
            </button>
          )}
          <button
            type="button"
            aria-label={editingMsg ? "取消编辑" : "取消回复"}
            disabled={savingEdit}
            onPointerDown={(e) => e.preventDefault()}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              if (editingMsg) {
                setEdit(null);
              } else {
                if (replyHistory && replyHistory.state !== "located") dismissHistoryTarget();
                const next = updateReplyMention(draft);
                setDraft(conversationId, next.text, "", next.mentions);
              }
            }}
            className="flex size-11 shrink-0 items-center justify-center rounded-full text-muted active:bg-soft"
          >
            <X size={16} />
          </button>
        </div>
      )}

      {/* Bottom Composer Bar */}
      <div
        className={`bg-[var(--dl-surface)] border-t border-[var(--dl-border)] pl-1 pr-2 py-2 flex items-end gap-0.5 shrink-0 ${
          stickerOpen ? "" : "pb-[calc(var(--safe-bottom)+8px)]"
        }`}
      >
        {!editing && (
          <button
            type="button"
            disabled={uploading}
            onClick={() => setAttachSheetOpen(true)}
            aria-label="发送图片或文件"
            className="disabled:opacity-40 size-11 rounded-full flex items-center justify-center text-[var(--dl-text-muted)] active:bg-[var(--dl-card)] shrink-0"
          >
            <Paperclip size={20} />
          </button>
        )}

        {!editing && isBotConversation && botCommands.length > 0 && (
          <button
            type="button"
            disabled={isComposingIme}
            onClick={() => {
              setStickerOpen(false);
              setDismissedMentionText(textValue);
              setSlashMenu(slashMenuVisible ? null : "all");
            }}
            aria-label="机器人指令"
            aria-expanded={slashMenuVisible}
            className={`size-11 rounded-full flex items-center justify-center shrink-0 ${
              slashMenuVisible
                ? "bg-[var(--dl-accent-soft)] text-[var(--dl-accent)]"
                : "text-[var(--dl-text-muted)] active:bg-[var(--dl-card)]"
            }`}
          >
            <Slash size={18} />
          </button>
        )}

        <div className={`relative flex-1 min-w-0 flex items-center${editing ? " ml-1" : ""}`}>
          {!textValue && !isComposingIme && (
            <span
              aria-hidden="true"
              data-testid="composer-single-line-watermark"
              className="pointer-events-none absolute top-1/2 left-3 right-3 -translate-y-1/2 truncate text-[15px] leading-6 text-[var(--dl-text-muted)] select-none"
            >
              {editing ? "编辑消息…" : uploading ? "正在上传附件…" : `发送消息到 ${displayConvTitle}…`}
            </span>
          )}
          <textarea
            ref={textareaRef}
            rows={1}
            enterKeyHint={editing ? "done" : "send"}
            role="combobox"
            aria-label="消息输入框"
            readOnly={savingEdit}
            aria-autocomplete="list"
            aria-expanded={menuCount > 0}
            aria-controls={menuCount > 0 ? menuId : undefined}
            aria-activedescendant={menuCount > 0 ? `${menuId}-${activeMenuIndex}` : undefined}
            value={textValue}
            onFocus={() => { selection.reset(); setStickerOpen(false); }}
            onCompositionStart={() => setIsComposingIme(true)}
            onCompositionEnd={() => setIsComposingIme(false)}
            onPaste={handlePaste}
            onSelect={(e) => {
              if (e.currentTarget.value === textValue) beforeInput.current = selection.read();
            }}
            onInput={(e) => {
              // React skips onChange for a paste that reproduces the selected text verbatim.
              const saved = beforeInput.current;
              if (e.currentTarget.value === textValue && saved && saved.start !== saved.end) handleTextChange(e.currentTarget);
            }}
            onChange={(e) => handleTextChange(e.currentTarget)}
            onKeyDown={(e) => {
              const composing = isComposingIme || e.nativeEvent.isComposing || e.keyCode === 229;
              const action = chatAutocompleteKeyAction({
                key: e.key, shiftKey: e.shiftKey, isComposing: composing, keyCode: e.keyCode,
              }, menuCount);
              if (action) {
                e.preventDefault();
                if (action === "next" || action === "previous") {
                  setMenuSelection({ key: menuKey, index: (activeMenuIndex + (action === "next" ? 1 : -1) + menuCount) % menuCount });
                } else if (action === "dismiss") {
                  setDismissedMentionText(textValue);
                  setSlashMenu(null);
                } else if (mentionMenuVisible) {
                  const selected = mentionCandidates[activeMenuIndex];
                  if (selected) insertMention(selected.id, selected.displayName);
                } else {
                  const selected = visibleBotCommands[activeMenuIndex];
                  if (selected) insertBotCommand(selected);
                }
                return;
              }
              if (
                e.key === "Enter" &&
                !e.shiftKey &&
                !composing
              ) {
                e.preventDefault();
                void handleSend();
              }
            }}
            placeholder={editing ? "编辑消息…" : uploading ? "正在上传附件…" : `发送消息到 ${displayConvTitle}…`}
            className="w-full min-h-11 max-h-28 py-2.5 px-3 rounded-2xl bg-[var(--dl-card)] text-[15px] text-[var(--dl-text)] placeholder:text-transparent outline-none resize-none leading-6"
          />
        </div>

        {!editing && (
          <button
            type="button"
            onPointerDown={selection.remember}
            onClick={() => {
              if (!stickerOpen) textareaRef.current?.blur();
              setSlashMenu(null);
              setDismissedMentionText(textValue);
              setStickerOpen((v) => !v);
            }}
            disabled={uploading || isComposingIme}
            aria-label="表情与贴纸"
            aria-expanded={stickerOpen}
            className={`disabled:opacity-40 size-11 rounded-full flex items-center justify-center shrink-0 transition-colors duration-150 ${
              stickerOpen
                ? "bg-[var(--dl-accent-soft)] text-[var(--dl-accent)]"
                : "text-[var(--dl-text-muted)] active:bg-[var(--dl-card)]"
            }`}
          >
            <Smile size={21} />
          </button>
        )}

        <button
          type="button"
          disabled={sendDisabled}
          onPointerDown={(e) => e.preventDefault()}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => void handleSend()}
          aria-label={editing ? "保存修改" : "发送消息"}
          className={`size-11 rounded-full bg-[var(--dl-accent)] text-on-accent flex items-center justify-center shrink-0 transition-transform duration-150 ${
            sendDisabled
              ? "opacity-40 pointer-events-none"
              : "active:scale-95"
          }`}
        >
          {editing ? <Check size={21} strokeWidth={2.25} /> : <Send size={18} />}
        </button>
      </div>

      {/* Expandable Sticker & Emoji Drawer */}
      <StickerDrawer
        open={stickerOpen && !editing && !isComposingIme}
        conversationId={conversationId}
        onInsertToken={insertText}
        onSendBuiltInSticker={(tok) => {
          returnToLatest();
          void sendWorkspaceMessage(conversationId, tok, replyToId, undefined, undefined, null);
        }}
      />

      <BottomSheet
        open={!!reviewOriginal && !!editingMsg && !editingMsg.recalledAt}
        onClose={() => setReviewOriginal(null)}
        title="核对原文"
        subtitle="继续编辑后，点保存才会更新消息。"
        footer={reviewOriginal && editDraft && (
          <button type="button" className="min-h-11 w-full rounded-xl bg-[var(--dl-accent)] font-medium text-on-accent"
            onClick={() => {
              // Confirm only the version actually displayed, even if another frame has arrived.
              setEditDraft({ ...editDraft, original: reviewOriginal });
              setReviewOriginal(null);
            }}>保留修改继续编辑</button>
        )}
      >
        {reviewOriginal && editDraft && (
          <div className="space-y-4 p-4 text-[14px] text-text">
            <div>
              <h4 className="mb-1.5 text-[13px] font-medium text-muted">最新原文</h4>
              <p className="whitespace-pre-wrap [overflow-wrap:anywhere] rounded-xl bg-[var(--dl-card)] p-3 leading-relaxed select-text">
                {messageComposerSource(reviewOriginal).text}
              </p>
            </div>
            <div>
              <h4 className="mb-1.5 text-[13px] font-medium text-muted">你的修改</h4>
              <p className="whitespace-pre-wrap [overflow-wrap:anywhere] rounded-xl bg-accent-soft p-3 leading-relaxed select-text">{editDraft.text}</p>
            </div>
          </div>
        )}
      </BottomSheet>

      {/* Photo / File Attach Sheet */}
      <BottomSheet
        open={attachSheetOpen}
        onClose={() => setAttachSheetOpen(false)}
        title="发送附件"
      >
        <div className="p-3 grid grid-cols-2 gap-3">
          <button
            type="button"
            onClick={() => void handleUploadPick("image")}
            className="p-4 rounded-2xl bg-[var(--dl-card)] flex flex-col items-center gap-2 active:scale-[0.98]"
          >
            <ImageIcon size={24} className="text-[var(--dl-accent)]" />
            <span className="text-[14px] font-medium text-[var(--dl-text)]">相册图片</span>
          </button>
          <button
            type="button"
            onClick={() => void handleUploadPick("file")}
            className="p-4 rounded-2xl bg-[var(--dl-card)] flex flex-col items-center gap-2 active:scale-[0.98]"
          >
            <Paperclip size={24} className="text-[var(--dl-accent)]" />
            <span className="text-[14px] font-medium text-[var(--dl-text)]">本地文件</span>
          </button>
        </div>
      </BottomSheet>

      </div>

      {/* Multi-Select Bottom Bar */}
      {selectMode && (
        <div className="px-3 pt-2 pb-[calc(var(--safe-bottom)+8px)] bg-[var(--dl-surface)] border-t border-[var(--dl-border)] flex items-center justify-between gap-2 shrink-0">
          <span role="status" className="text-[13px] font-medium text-[var(--dl-text)] tabular-nums">
            已选 {selectedMsgIds.length} 条
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setSelectionIds(null)}
              className="min-h-11 px-3 py-1.5 rounded-xl bg-[var(--dl-card)] text-[13px] text-[var(--dl-text-muted)]"
            >
              取消
            </button>
            <button
              type="button"
              disabled={selectedMsgIds.length === 0}
              onClick={() => setForwardingMessageIds(selectedMsgIds)}
              className="min-h-11 px-3.5 py-1.5 rounded-xl bg-[var(--dl-accent)] text-on-accent text-[13px] font-semibold disabled:opacity-45"
            >
              转发 ({selectedMsgIds.length})
            </button>
          </div>
        </div>
      )}

      <BottomSheet
        open={Boolean(actionMsg)}
        title={actionMsg ? members[actionMsg.senderId]?.displayName || actionMsg.senderName : undefined}
        subtitle={actionMsg ? `${formatDateDivider(actionMsg.createdAt)} · ${formatMessageClock(actionMsg.createdAt)}` : undefined}
        onClose={() => {
          setActionMessageId(null);
          setReactionPickerExpanded(false);
        }}
      >
        {actionMsg && pendingAction && (
          <div className="space-y-2 p-4">
            <p role="status" className="text-sm font-medium">{actionMsg.status === "failed" ? "消息未发送" : "正在发送消息…"}</p>
            <div className="flex gap-2">
              <button type="button" className="min-h-11 flex-1 rounded-xl bg-soft text-sm font-medium" onClick={() => {
                nativeBridge.copyText(actionMsg.plainText);
                setActionMessageId(null);
              }}>复制</button>
              {actionMsg.status === "failed" && (
                <button type="button" className="min-h-11 flex-1 rounded-xl bg-accent text-sm font-semibold text-on-accent"
                  onClick={() => {
                    setActionMessageId(null);
                    void retryFailedMessage(conversationId, actionMsg.id);
                  }}>重新发送</button>
              )}
            </div>
          </div>
        )}
        {actionMsg && !pendingAction && (
          <div className="p-3 space-y-2">
            {/* Quick Emoji Reactions Bar + Expanded Picker */}
            <div className="px-2 py-2 rounded-2xl bg-[var(--dl-card)] space-y-2">
              <div className="flex items-center justify-around">
                {QUICK_REACTIONS.map((em) => {
                  const reacted = Boolean(actionMsg.reactions?.[em]?.reactedByMe);
                  return (
                    <button
                      key={em}
                      type="button"
                      onClick={() => {
                        void toggleReaction(conversationId, actionMsg.id, em);
                        setActionMessageId(null);
                        setReactionPickerExpanded(false);
                      }}
                      className={`size-11 rounded-full flex items-center justify-center text-[22px] active:scale-125 transition ${
                        reacted ? "bg-[var(--dl-accent-soft)] ring-1 ring-[var(--dl-accent)]" : ""
                      }`}
                    >
                      {em}
                    </button>
                  );
                })}
                <button
                  type="button"
                  onClick={() => setReactionPickerExpanded((v) => !v)}
                  aria-label="更多表情回应"
                  aria-expanded={reactionPickerExpanded}
                  className={`size-11 rounded-full flex items-center justify-center text-[var(--dl-text-muted)] ${
                    reactionPickerExpanded ? "bg-[var(--dl-accent-soft)] text-[var(--dl-accent)]" : ""
                  }`}
                >
                  <Plus size={18} />
                </button>
              </div>
              {reactionPickerExpanded && (
                <div className="grid grid-cols-[repeat(auto-fit,minmax(44px,1fr))] gap-1 pt-1.5 border-t border-[var(--dl-border)]/60">
                  {EXTENDED_REACTIONS.map((em) => {
                    const reacted = Boolean(actionMsg.reactions?.[em]?.reactedByMe);
                    return (
                      <button
                        key={em}
                        type="button"
                        onClick={() => {
                          void toggleReaction(conversationId, actionMsg.id, em);
                          setActionMessageId(null);
                          setReactionPickerExpanded(false);
                        }}
                        className={`h-11 rounded-xl flex items-center justify-center text-[20px] active:scale-110 transition ${
                          reacted ? "bg-[var(--dl-accent-soft)]" : ""
                        }`}
                      >
                        {em}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="grid grid-cols-4 gap-2 pt-1">
              {!editing && (
                <button
                  type="button"
                  onClick={() => {
                    startReplyToMessage(actionMsg);
                    setActionMessageId(null);
                  }}
                  className="p-3 rounded-2xl bg-[var(--dl-card)] flex flex-col items-center gap-1.5 text-[12px] font-medium text-[var(--dl-text)]"
                >
                  <Reply size={18} />
                  <span>回复</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => setThreadRootId(actionMsg.threadRootId || actionMsg.id)}
                className="p-3 rounded-2xl bg-[var(--dl-card)] flex flex-col items-center gap-1.5 text-[12px] font-medium text-[var(--dl-text)]"
              >
                <MessageSquareText size={18} />
                <span>话题</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  nativeBridge.copyText(actionMsg.plainText);
                  setActionMessageId(null);
                  showToast("已复制消息文本", "success");
                }}
                className="p-3 rounded-2xl bg-[var(--dl-card)] flex flex-col items-center gap-1.5 text-[12px] font-medium text-[var(--dl-text)]"
              >
                <Copy size={18} />
                <span>复制</span>
              </button>

              <button
                type="button"
                onClick={() => setForwardingMessageIds([actionMsg.id])}
                className="p-3 rounded-2xl bg-[var(--dl-card)] flex flex-col items-center gap-1.5 text-[12px] font-medium text-[var(--dl-text)]"
              >
                <Forward size={18} />
                <span>转发</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setStickerOpen(false);
                  setSelectionIds([actionMsg.id]);
                }}
                className="p-3 rounded-2xl bg-[var(--dl-card)] flex flex-col items-center gap-1.5 text-[12px] font-medium text-[var(--dl-text)]"
              >
                <CheckSquare size={18} />
                <span>多选</span>
              </button>

              {actionMsg.plainText && (
                <button
                  type="button"
                  onClick={() => {
                    setFreeSelectId(actionMsg.id);
                    setActionMessageId(null);
                  }}
                  className="p-3 rounded-2xl bg-[var(--dl-card)] flex flex-col items-center gap-1.5 text-[12px] font-medium text-[var(--dl-text)]"
                >
                  <Type size={18} />
                  <span>选词复制</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => {
                  void togglePinMessage(conversationId, actionMsg.id);
                  setActionMessageId(null);
                }}
                className="p-3 rounded-2xl bg-[var(--dl-card)] flex flex-col items-center gap-1.5 text-[12px] font-medium text-[var(--dl-text)]"
              >
                <Pin size={18} />
                <span>
                  {conv.pinnedMessageIds.includes(actionMsg.id) ? "取消置顶" : "置顶"}
                </span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setLocalMessageCollapsed(actionMsg.id, !actionMsgCollapsed);
                  setActionMessageId(null);
                }}
                className="p-3 rounded-2xl bg-[var(--dl-card)] flex flex-col items-center gap-1.5 text-[12px] font-medium text-[var(--dl-text)]"
              >
                {actionMsgCollapsed ? <Eye size={18} /> : <EyeOff size={18} />}
                <span>{actionMsgCollapsed ? "在本机展开" : "在本机折叠"}</span>
              </button>

              {(() => {
                const fav = getFavoriteInputForMsg(actionMsg);
                if (!fav) return null;
                return (
                  <button
                    key="fav"
                    type="button"
                    onClick={async () => {
                      setActionMessageId(null);
                      try {
                        await favoriteFromMessage(fav);
                        showToast("已添加到收藏表情", "success");
                      } catch {
                        showToast("收藏表情失败", "warning");
                      }
                    }}
                    className="p-3 rounded-2xl bg-[var(--dl-card)] flex flex-col items-center gap-1.5 text-[12px] font-medium text-[var(--dl-accent)]"
                  >
                    <Star size={18} />
                    <span>存为表情</span>
                  </button>
                );
              })()}

              {!editing && actionMsg.senderId === currentUser?.id && canEditMessageBody(actionMsg) && (
                <button
                  type="button"
                  disabled={uploading || savingEdit}
                  onClick={() => {
                    setEdit(actionMsg);
                    setSlashMenu(null);
                    setStickerOpen(false);
                    setActionMessageId(null);
                    setTimeout(() => textareaRef.current?.focus(), 60);
                  }}
                  className="p-3 rounded-2xl bg-[var(--dl-card)] flex flex-col items-center gap-1.5 text-[12px] font-medium text-[var(--dl-text)]"
                >
                  <Edit3 size={18} />
                  <span>编辑</span>
                </button>
              )}

              {editingMessageId !== actionMsg.id && actionMsg.senderId === currentUser?.id && (
                <button
                  type="button"
                  onClick={() => {
                    void recallWorkspaceMessage(conversationId, actionMsg.id);
                    setActionMessageId(null);
                  }}
                  className="p-3 rounded-2xl bg-rose-500/12 flex flex-col items-center gap-1.5 text-[12px] font-medium text-rose-500"
                >
                  <RotateCcw size={18} />
                  <span>撤回</span>
                </button>
              )}
            </div>
          </div>
        )}
      </BottomSheet>

      {/* Active Conversation Topics Directory Sheet (Feishu Topic List) */}
      <BottomSheet
        open={topicsSheetOpen}
        onClose={() => setTopicsSheetOpen(false)}
        title="本会话话题讨论"
        subtitle="点击任意话题查看讨论串并参与回复"
        maxHeight="80dvh"
      >
        {(() => {
          const localTopics = messages
            .filter((m) => !m.recalledAt && (m.threadReplyCount || 0) > 0)
            .map((m) => {
              const lastPrev =
                m.threadPreviewReplies && m.threadPreviewReplies.length > 0
                  ? m.threadPreviewReplies[m.threadPreviewReplies.length - 1]
                  : undefined;
              return {
                rootMessageId: m.id,
                threadTitle: m.threadTitle,
                rootAuthorName: m.senderName,
                rootPlainText: m.plainText || "[富媒体消息]",
                replyCount: m.threadReplyCount || 0,
                lastRepliedAt: m.threadLastRepliedAt || lastPrev?.createdAt || m.createdAt,
                lastAuthorName: lastPrev?.authorName || "",
                lastPlainText: lastPrev?.plainText || "",
              };
            });
          const byRoot = new Map(localTopics.map((t) => [t.rootMessageId, t]));
          for (const rt of remoteThreads) {
            if (!byRoot.has(rt.rootMessageId)) {
              byRoot.set(rt.rootMessageId, { ...rt, threadTitle: rt.threadTitle });
            }
          }
          const mergedTopics = Array.from(byRoot.values()).sort(
            (a, b) => Date.parse(b.lastRepliedAt) - Date.parse(a.lastRepliedAt)
          );

          return (
            <div className="p-4 space-y-2.5">
              {mergedTopics.length === 0 ? (
                <div className="py-10 text-center text-[13px] text-[var(--dl-text-muted)]">
                  本会话暂无活跃话题。长按任意消息选择「话题」即可开启串消息讨论。
                </div>
              ) : (
                mergedTopics.map((topic) => (
                  <button
                    key={topic.rootMessageId}
                    type="button"
                    onClick={() => {
                      setTopicsSheetOpen(false);
                      jumpToMessage(conversationId, topic.rootMessageId);
                      setThreadRootId(topic.rootMessageId);
                    }}
                    className="w-full p-3.5 rounded-2xl bg-[var(--dl-card)] text-left space-y-1.5 active:opacity-85 transition-opacity duration-150"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-[14px] font-semibold text-[var(--dl-text)]">
                        {topic.threadTitle || `${topic.rootAuthorName}: ${topic.rootPlainText}`}
                      </span>
                      <span className="shrink-0 px-2 py-0.5 rounded-full bg-[var(--dl-accent-soft)] text-[var(--dl-accent)] text-[11px] font-semibold tabular-nums">
                        {topic.replyCount} 条回复
                      </span>
                    </div>
                    {topic.lastPlainText && (
                      <div className="truncate text-[12px] text-[var(--dl-text-muted)] border-l-2 border-[var(--dl-accent)]/40 pl-2">
                        <span className="font-medium text-[var(--dl-text)]">
                          {topic.lastAuthorName ? `${topic.lastAuthorName}: ` : ""}
                        </span>
                        <span>{topic.lastPlainText}</span>
                      </div>
                    )}
                  </button>
                ))
              )}
            </div>
          );
        })()}
      </BottomSheet>

      {/* Free Text Selection Sheet */}
      <BottomSheet
        open={Boolean(freeSelectText)}
        onClose={() => setFreeSelectId(null)}
        title="自由选择文本"
        subtitle="长按下方文字可自由拖拽选取部分内容复制"
      >
        <div className="p-4 space-y-3">
          <div className="p-3.5 rounded-2xl bg-[var(--dl-card)] text-[14px] leading-relaxed text-[var(--dl-text)] whitespace-pre-wrap break-words select-text">
            {freeSelectText}
          </div>
          <button
            type="button"
            onClick={() => {
              if (freeSelectText) {
                nativeBridge.copyText(freeSelectText);
                showToast("已复制全文", "success");
              }
              setFreeSelectId(null);
            }}
            className="w-full min-h-11 py-2.5 rounded-2xl bg-[var(--dl-accent)] text-on-accent text-[14px] font-semibold"
          >
            复制全文
          </button>
        </div>
      </BottomSheet>

      {/* Reaction Reactor List Sheet */}
      <BottomSheet
        open={Boolean(reactionInspector)}
        onClose={() => setReactionInspector(null)}
        title={reactionInspector ? `回应详情 · ${reactionInspector.emoji}` : "回应详情"}
      >
        <div className="p-4 space-y-2">
          {(reactionInspector?.users || []).map((uid) => {
            const u = members[uid];
            const name = u?.displayName || (uid === currentUser?.id ? "我" : uid);
            return (
              <button
                key={uid}
                type="button"
                onClick={() => {
                  setReactionInspector(null);
                  useNavStore.getState().setProfileSheetUserId(uid);
                }}
                className="w-full px-3 py-2.5 rounded-2xl bg-[var(--dl-card)] flex items-center gap-3 text-left active:opacity-80"
              >
                <Avatar
                  name={name}
                  src={u?.avatarUrl}
                  color={u?.avatarColor}
                  kind={u?.role === "bot" ? "bot" : "user"}
                  size={34}
                />
                <span className="text-[14px] font-medium text-[var(--dl-text)] truncate">
                  {name}
                </span>
              </button>
            );
          })}
        </div>
      </BottomSheet>
    </div>
  );
}
