import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  AtSign,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Clock,
  Eye,
  FileText,
  Forward,
  Image as ImageIcon,
  MessageSquareText,
  Package,
  Reply,
  RotateCcw,
  Smile,
} from "lucide-react";
import { saveWorkspaceFile } from "@/store/workspace-source";
import { nativeBridge } from "@/native/bridge";
import {
  extractPackShareIdFromText,
  formatConversationPreviewText,
  getBuiltInEmote,
  isSingleBuiltInSticker,
  ReactionGlyph,
  resolveAssetUrl,
} from "@/shared/emotes";
import { formatBytes, formatMessageClock } from "@/shared/format";
import { ChatMarkdown } from "@/shared/markdown";
import { textBroadcasts, type ReceivedMention } from "@/shared/received-mentions";
import { canPreviewWorkspaceImage, isPendingMediaMessage, isStickerImageMimeType } from "@/shared/workspace-image";
import { useEmoteStore } from "@/store/emote-store";
import { useNavStore } from "@/store/nav-store";
import {
  useWorkspaceStore,
  type CollapsePreferences,
  type V1Message,
  type V1MessageAttachment,
} from "@/store/workspace-store";
import { Avatar } from "./Avatar";
import { CardKitView } from "./CardKitView";
import { WorkspaceCardView } from "./WorkspaceCardView";

export function isLongChatMessageText(text: string): boolean {
  if (!text) return false;
  const lineCount = text.replace(/\r\n/g, "\n").split("\n").length;
  return lineCount > 12 || text.length > 720;
}

function isImageAttachment(file: V1MessageAttachment) {
  return canPreviewWorkspaceImage(file.mimeType, file.url);
}

export function isMessageEffectivelyCollapsed(
  msg: V1Message,
  collapsePrefs: CollapsePreferences,
  overrides: Record<string, boolean>
): boolean {
  const manual = overrides[msg.id];
  if (typeof manual === "boolean") return manual;

  const emojiBlock =
    msg.blocks?.length === 1 && msg.blocks[0].type === "emoji" ? msg.blocks[0] : null;
  const isSticker = Boolean(
    !msg.attachments?.length &&
      (emojiBlock || isSingleBuiltInSticker(msg.plainText))
  );
  if (isSticker && collapsePrefs.collapseStickers) return true;

  const hasImages = msg.attachments?.some(isImageAttachment);
  if (hasImages && collapsePrefs.collapseImages) return true;

  if (collapsePrefs.collapseLongMessages && isLongChatMessageText(msg.plainText)) {
    return true;
  }
  return false;
}

function DeliveryStatusIcon({
  status = "sent",
  onMedia = false,
}: {
  status?: V1Message["status"];
  onMedia?: boolean;
}) {
  const label = { sending: "发送中", sent: "已发送", read: "已读", failed: "发送失败" }[status];
  return (
    <span role="img" aria-label={label} className="inline-flex shrink-0">
      {status === "sending" ? <Clock size={13} /> :
        status === "failed" ? <AlertCircle size={14} className={onMedia ? "text-rose-200" : "text-danger"} /> :
        status === "read" ? <CheckCheck size={15} className={onMedia ? "text-sky-200" : "text-accent"} /> :
        <Check size={14} />}
    </span>
  );
}

type MessageTouch = {
  start: React.Touch;
  phase: "pending" | "moving" | "opened";
  offset: number;
  triggeredHaptic: boolean;
  timer: ReturnType<typeof setTimeout>;
  listeners: AbortController;
};

function replyOffset(start: React.Touch, point: React.Touch) {
  const dx = point.clientX - start.clientX;
  const dy = point.clientY - start.clientY;
  return dx < -10 && -dx > Math.abs(dy) * 1.4 ? Math.max(-64, dx) : 0;
}

export function MessageItem({
  msg,
  isOwn,
  isGroup,
  senderColor,
  replyTarget,
  highlighted,
  groupedWithPrev = false,
  repeatedMinute = false,
  groupedWithNext = false,
  onQuickReply,
  onMentionSender,
  onJumpToMessage,
  selectMode = false,
  editing = false,
  selected = false,
  onToggleSelect,
  onInspectReaction,
}: {
  msg: V1Message;
  isOwn: boolean;
  isGroup: boolean;
  senderColor?: string;
  replyTarget?: V1Message;
  highlighted?: boolean;
  groupedWithPrev?: boolean;
  repeatedMinute?: boolean;
  groupedWithNext?: boolean;
  onQuickReply: (msg: V1Message) => void;
  onMentionSender: (userId: string, displayName: string) => void;
  onJumpToMessage?: (messageId: string) => void;
  selectMode?: boolean;
  editing?: boolean;
  selected?: boolean;
  onToggleSelect?: (messageId: string) => void;
  onInspectReaction?: (emoji: string, users: string[]) => void;
}) {
  const customSrcMap = useEmoteStore((s) => s.customSrcMap);
  const members = useWorkspaceStore((s) => s.members);
  const recalledDrafts = useWorkspaceStore((s) => s.recalledDrafts);
  const collapsePrefs = useWorkspaceStore((s) => s.collapsePrefs);
  const manualOverride = useWorkspaceStore((s) => s.messageCollapseOverrides[msg.id]);
  const setLocalMessageCollapsed = useWorkspaceStore((s) => s.setLocalMessageCollapsed);
  const restoreRecalledDraft = useWorkspaceStore((s) => s.restoreRecalledDraft);
  const toggleReaction = useWorkspaceStore((s) => s.toggleReaction);
  const setActionMessageId = useNavStore((s) => s.setActionMessageId);
  const setThreadRootId = useNavStore((s) => s.setThreadRootId);
  const setSharedPackId = useNavStore((s) => s.setSharedPackId);
  const setLightboxMedia = useNavStore((s) => s.setLightboxMedia);

  // Long-press for actions, swipe left to reply.
  const [swipeOffset, setSwipeOffset] = useState(0);
  const [mediaExpandedSession, setMediaExpandedSession] = useState(false);
  const [longTextExpanded, setLongTextExpanded] = useState(false);

  const touchState = useRef<MessageTouch | null>(null);
  const canReply = !selectMode && !editing && !msg.recalledAt && !msg.hiddenByCurrentUser &&
    msg.kind !== "system" && msg.status !== "sending" && msg.status !== "failed";
  const cancelTouch = useCallback(() => {
    const gesture = touchState.current;
    if (!gesture) return;
    clearTimeout(gesture.timer);
    gesture.listeners.abort();
    touchState.current = null;
    if (gesture.offset) setSwipeOffset(0);
  }, []);

  useEffect(() => cancelTouch, [cancelTouch, canReply, msg.id, msg.recalledAt, selectMode]);

  const { markdownSource, mentionTargets } = useMemo(() => {
    const targets: ReceivedMention[] = [];
    if (msg.blocks && msg.blocks.length > 0) {
      let rebuilt = "";
      for (const b of msg.blocks) {
        if (b.type === "text") {
          if (isGroup && !msg.forwarded) targets.push(...textBroadcasts(b.text, rebuilt.length));
          rebuilt += b.text;
        } else if (b.type === "mention") {
          const label = b.label.startsWith("__duallane_") ? "机器人" : b.label;
          const resolved = msg.forwarded ? label : b.userId === "all" ? "所有人" : members[b.userId]?.displayName || label;
          if (!msg.forwarded && b.userId && resolved && (isGroup || b.userId !== "all")) {
            targets.push({ userId: b.userId, label: resolved, start: rebuilt.length });
          }
          rebuilt += `@${resolved}`;
        } else if (b.type === "link") {
          rebuilt += b.label && b.label !== b.url ? `[${b.label}](${b.url})` : b.url;
        } else if (b.type === "emoji" && msg.blocks.length > 1) {
          rebuilt += `[${b.shortcode}]`;
        }
      }
      if (rebuilt.trim()) {
        return { markdownSource: rebuilt, mentionTargets: targets };
      }
    }
    return {
      markdownSource: msg.plainText,
      mentionTargets: isGroup && !msg.forwarded && !msg.blocks ? textBroadcasts(msg.plainText) : [],
    };
  }, [msg.blocks, msg.plainText, msg.forwarded, members, isGroup]);

  if (msg.kind === "system") {
    return (
      <div className="my-2 flex justify-center px-6">
        <span className="px-3 py-1 rounded-full text-[11px] text-[var(--dl-text-muted)] bg-[var(--dl-card)]/80 border border-[var(--dl-border)]/60 text-center">
          {msg.plainText}
        </span>
      </div>
    );
  }

  if (msg.recalledAt) {
    const canReEdit = isOwn && Boolean(recalledDrafts[msg.id]);
    return (
      <div className="my-2 flex justify-center items-center gap-2 px-6 text-[12px] text-[var(--dl-text-muted)]">
        <span>{isOwn ? "你撤回了一条消息" : `${msg.senderName} 撤回了一条消息`}</span>
        {canReEdit && !selectMode && !editing && (
          <button
            type="button"
            onClick={() => restoreRecalledDraft(msg.conversationId, msg.id)}
            className="min-h-11 text-[var(--dl-accent)] font-medium active:opacity-70"
          >
            重新编辑
          </button>
        )}
      </div>
    );
  }

  // Inspect blocks for standalone sticker / pack share / single frameless image
  const emojiBlock =
    msg.blocks?.length === 1 && msg.blocks[0].type === "emoji" ? msg.blocks[0] : null;
  const builtInSticker = !msg.attachments?.length
    ? emojiBlock && !emojiBlock.shortcode.startsWith("custom:")
      ? getBuiltInEmote(emojiBlock.shortcode) || null
      : isSingleBuiltInSticker(msg.plainText)
    : null;
  const customStickerId =
    emojiBlock && emojiBlock.shortcode.startsWith("custom:")
      ? emojiBlock.shortcode.slice("custom:".length)
      : null;
  const customStickerSrc = customStickerId
    ? customSrcMap[customStickerId] ||
      `/api/workspace/emotes/${encodeURIComponent(customStickerId)}/content`
    : null;

  const packShareBlock = msg.blocks?.find((b) => b.type === "emote_collection");
  const packShareId =
    (packShareBlock?.type === "emote_collection" ? packShareBlock.shareId : null) ||
    extractPackShareIdFromText(msg.plainText);

  const imageAttachments = (msg.attachments || []).filter(isImageAttachment);
  const fileAttachments = (msg.attachments || []).filter((a) => !isImageAttachment(a));
  const pendingMedia = isPendingMediaMessage(msg);
  const previewImage = (img: V1MessageAttachment) => setLightboxMedia({
    source: { conversationId: msg.conversationId, messageId: msg.id, threadRootId: msg.threadRootId },
    src: resolveAssetUrl(img.url),
    title: img.fileName,
    attachmentId: img.id,
    downloadUrl: resolveAssetUrl(img.downloadUrl || img.url),
    favoriteInput: isStickerImageMimeType(img.mimeType) ? { messageId: msg.id, attachmentId: img.id } : undefined,
  });

  const hasCaptionText = Boolean(
    msg.plainText &&
      msg.plainText !== "[文件]" &&
      msg.plainText !== "[表情]" &&
      !msg.plainText.startsWith("[附件]") &&
      !builtInSticker &&
      !customStickerId &&
      !packShareId
  );

  const isFramelessSticker = Boolean(
    (builtInSticker || customStickerSrc) && !msg.replyToId && !msg.card && !fileAttachments.length
  );
  const isFramelessSingleImage = Boolean(
    imageAttachments.length === 1 &&
      fileAttachments.length === 0 &&
      !hasCaptionText &&
      !msg.replyToId &&
      !msg.card
  );

  // Collapse logic (A1: Boss-Key Auto-Hide + Local Per-Message Collapse)
  const manuallyCollapsed = manualOverride === true;
  const manuallyExpanded = manualOverride === false;

  const stickerCollapsed =
    manuallyCollapsed ||
    (!manuallyExpanded &&
      !mediaExpandedSession &&
      collapsePrefs.collapseStickers &&
      Boolean(builtInSticker || customStickerSrc));

  const imagesCollapsed =
    manuallyCollapsed ||
    (!manuallyExpanded &&
      !mediaExpandedSession &&
      collapsePrefs.collapseImages &&
      imageAttachments.length > 0);

  const isLongText = hasCaptionText && isLongChatMessageText(markdownSource);
  const shouldClampLongText =
    !manuallyExpanded &&
    !longTextExpanded &&
    collapsePrefs.collapseLongMessages &&
    isLongText;

  const isWholeCapsuleCollapsed =
    manuallyCollapsed ||
    (isFramelessSticker && stickerCollapsed) ||
    (isFramelessSingleImage && imagesCollapsed);

  const isFrameless = !isWholeCapsuleCollapsed && (isFramelessSticker || isFramelessSingleImage);

  const handleExpandCollapsedCapsule = (ev: React.MouseEvent) => {
    ev.stopPropagation();
    if (manuallyCollapsed) {
      setLocalMessageCollapsed(msg.id, false);
    }
    setMediaExpandedSession(true);
  };

  const openActions = (target: EventTarget) => {
    const gesture = touchState.current;
    if (gesture) {
      if (gesture.phase !== "pending") return;
      gesture.phase = "opened";
      clearTimeout(gesture.timer);
      gesture.listeners.abort();
    }
    const key = target instanceof Element ? target.closest<HTMLElement>("[data-reaction]")?.dataset.reaction : undefined;
    const users = key ? msg.reactions?.[key]?.users : undefined;
    if (key && users?.length && onInspectReaction) onInspectReaction(key, users);
    else setActionMessageId(msg.id);
  };

  const handleTouchStart = (e: React.TouchEvent) => {
    cancelTouch();
    if (selectMode || e.touches.length !== 1) return;
    const target = e.target;
    if (target instanceof Element && target.closest("input,textarea,a,[contenteditable=true]")) return;
    const listeners = new AbortController();
    touchState.current = {
      start: e.touches[0], phase: "pending", offset: 0, triggeredHaptic: false,
      timer: setTimeout(() => openActions(target), 420), listeners,
    };
    // A second finger can land outside this row. Listen only during this gesture.
    const options = { capture: true, passive: true, signal: listeners.signal };
    document.addEventListener("touchstart", cancelTouch, options);
    document.addEventListener("scroll", cancelTouch, options);
    document.addEventListener("visibilitychange", cancelTouch, options);
    window.addEventListener("pagehide", cancelTouch, options);
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    const gesture = touchState.current;
    if (!gesture || gesture.phase === "opened") return;
    const t = e.touches[0];
    if (e.touches.length !== 1 || t.identifier !== gesture.start.identifier) return cancelTouch();
    if (Math.hypot(t.clientX - gesture.start.clientX, t.clientY - gesture.start.clientY) > 10) {
      gesture.phase = "moving";
      clearTimeout(gesture.timer);
    }
    if (!canReply) return;
    const offset = replyOffset(gesture.start, t);
    if (offset === gesture.offset) return;
    gesture.offset = offset;
    setSwipeOffset(offset);
    if (offset <= -48 && !gesture.triggeredHaptic) {
      gesture.triggeredHaptic = true;
      nativeBridge.haptic("medium");
    }
  };

  const handleTouchEnd = (event: React.TouchEvent) => {
    const gesture = touchState.current;
    if (!gesture) return;
    const end = event.changedTouches[0];
    const commit = canReply && gesture.offset <= -48 && event.touches.length === 0 &&
      (!end || (end.identifier === gesture.start.identifier && replyOffset(gesture.start, end) <= -48));
    // WebView may dispatch a compatibility click to a newly mounted sheet under the finger.
    if ((gesture.phase === "opened" || commit) && event.cancelable) event.preventDefault();
    cancelTouch();
    if (commit) onQuickReply(msg);
  };

  const reactionEntries = Object.entries(msg.reactions || {}).filter(([, v]) => v.count > 0);
  const locationRing = highlighted ? "outline-2 outline-offset-2 outline-[var(--dl-accent)]" : "";
  const clockStr = formatMessageClock(msg.createdAt);
  const senderName = members[msg.senderId]?.displayName || msg.senderName;
  const clock = <time dateTime={msg.createdAt} className="shrink-0 text-[11px] tabular-nums">{clockStr}</time>;
  const retryable = isOwn && !selectMode && msg.status === "failed" &&
    !!msg.clientMessageId && msg.id === "opt_" + msg.clientMessageId;
  const receipt = isOwn && (
    <span
      data-testid={`msg-status-${msg.id}`}
      className="mt-1 mr-0.5 flex shrink-0 items-center gap-1 text-[var(--dl-text-muted)]"
    >
      {msg.editedAt && <span className="mr-1 text-xs">已编辑</span>}
      {clock}
      {retryable ? (
        <button
          type="button"
          className="inline-flex min-h-11 min-w-11 items-center justify-center gap-1 rounded-xl px-2 text-[13px] font-medium text-danger active:bg-[var(--dl-card)]"
          onMouseDown={(event) => event.preventDefault()}
          onTouchStart={(event) => event.stopPropagation()}
          onContextMenu={(event) => { event.preventDefault(); event.stopPropagation(); }}
          onClick={() => void useWorkspaceStore.getState().retryFailedMessage(msg.conversationId, msg.id)}
        >
          <RotateCcw size={14} aria-hidden="true" />
          发送失败，重试
        </button>
      ) : <DeliveryStatusIcon status={msg.status} />}
    </span>
  );

  const bubbleRadiusCls = isOwn
    ? groupedWithPrev
      ? "rounded-[18px] rounded-tr-[6px] rounded-br-[6px]"
      : "rounded-[18px] rounded-br-[6px]"
    : groupedWithPrev
    ? "rounded-[18px] rounded-tl-[6px] rounded-bl-[6px]"
    : "rounded-[18px] rounded-bl-[6px]";

  const wholeCapsuleLabel =
    builtInSticker || customStickerSrc
      ? "[贴纸 · 点击展开]"
      : imageAttachments.length > 0 && !hasCaptionText
      ? "[图片 · 点击展开]"
      : "[消息已折叠 · 点击展开]";

  return (
    <div
      id={`msg-${msg.id}`}
      aria-current={highlighted ? "location" : undefined}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      onTouchCancel={cancelTouch}
      onPointerCancel={cancelTouch}
      onContextMenu={(e) => {
        if (e.target instanceof Element && e.target.closest("input,textarea,a,[contenteditable=true]")) return;
        e.preventDefault();
        if (!selectMode) openActions(e.target);
      }}
      style={{
        transform: swipeOffset ? `translateX(${swipeOffset}px)` : undefined,
        transition: swipeOffset ? "none" : "transform 180ms cubic-bezier(0.16,1,0.3,1)",
      }}
      className={`relative flex w-full max-w-full min-w-0 gap-2.5 px-3 select-none ${
        groupedWithPrev ? "pt-0.5" : "pt-1.5"
      } ${groupedWithNext ? "pb-0.5" : "pb-1.5"} ${
        isOwn ? "flex-row-reverse" : "flex-row"
      } ${selectMode ? "min-h-11 pl-[42px]" : ""} ${selectMode && selected ? "bg-[var(--dl-accent-soft)] rounded-2xl transition-colors" : ""}`}
    >
      {/* Swipe-to-reply indicator */}
      {swipeOffset < -14 && (
        <div
          style={{ opacity: Math.min(1, Math.abs(swipeOffset) / 48) }}
          className="absolute right-2 top-1/2 -translate-y-1/2 w-7 h-7 rounded-full bg-[var(--dl-card)] border border-[var(--dl-border)] flex items-center justify-center text-[var(--dl-accent)]"
        >
          <Reply size={14} />
        </div>
      )}

      {/* One action per row during selection, including links, file cards and reactions. */}
      {selectMode && msg.status !== "sending" && msg.status !== "failed" && (
        <button
          type="button"
          onClick={() => onToggleSelect?.(msg.id)}
          aria-label={`选择消息，${msg.senderName}，${clockStr}`}
          aria-pressed={selected}
          className="absolute inset-0 z-10 rounded-xl focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--dl-accent)]"
        >
          <span aria-hidden="true" className={`absolute left-3 top-1/2 -translate-y-1/2 size-5 rounded-full border-2 flex items-center justify-center ${
            selected
              ? "bg-[var(--dl-accent)] border-[var(--dl-accent)] text-on-accent"
              : "border-[var(--dl-text-muted)]/50 bg-transparent"
          }`}>
            {selected && <Check size={12} strokeWidth={3} />}
          </span>
        </button>
      )}
      <div className="contents" inert={selectMode}>

      {/* Keep the avatar gutter aligned through a run of messages. */}
      {!isOwn &&
        (!groupedWithPrev ? (
          <button
            type="button"
            onClick={() => {
              if (msg.senderId) useNavStore.getState().setProfileSheetUserId(msg.senderId);
            }}
            aria-label={`查看 ${msg.senderName} 名片`}
            className="self-start size-11 -mx-[5px] flex items-center justify-center shrink-0"
          >
            <Avatar
              name={msg.senderName}
              src={msg.senderAvatarUrl}
              kind={msg.kind === "bot" ? "bot" : "user"}
              color={senderColor}
              size={34}
            />
          </button>
        ) : (
          <div className={`flex w-[34px] shrink-0 self-center justify-center text-[var(--dl-text-muted)] ${
            repeatedMinute && !highlighted && !selected ? "opacity-0" : ""
          }`}>
            {clock}
          </div>
        ))}

      <div
        className={`flex min-w-0 flex-col ${
          isOwn ? "max-w-[82%] items-end" : "max-w-[78%] items-start"
        }`}
      >
        {!isOwn && !groupedWithPrev && (
          <div className={`flex max-w-full min-w-0 items-center gap-2 px-0.5 text-[var(--dl-text-muted)] ${
            isGroup ? "-mt-1.5" : "mb-0.5"
          }`}>
            {isGroup && editing && (
              <span className="inline-flex h-11 min-w-11 max-w-[180px] items-center text-[13px] font-semibold">
                <span className="truncate">{senderName}</span>
              </span>
            )}
            {isGroup && !editing && (
              <button
                type="button"
                onClick={() => onMentionSender(msg.senderId, senderName)}
                aria-label={`提及 ${senderName}`}
                className="inline-flex h-11 min-w-11 max-w-[180px] items-center gap-1 rounded-lg text-[13px] font-semibold active:text-accent"
              >
                <span className="min-w-0 truncate">{senderName}</span>
                <AtSign aria-hidden="true" size={14} className="shrink-0" />
              </button>
            )}
            {msg.kind === "bot" && (
              <span className="shrink-0 rounded bg-[var(--dl-accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--dl-accent)]">
                BOT
              </span>
            )}
            {clock}
          </div>
        )}

        {msg.forwarded && (
          <span className="mb-1 inline-flex items-center gap-1 px-0.5 text-xs text-muted select-none">
            <Forward aria-hidden="true" size={13} />转发消息
          </span>
        )}

        {/* COLLAPSED CAPSULE (Auto-Hide / Boss-Key / Local Collapse) */}
        {isWholeCapsuleCollapsed ? (
          <div className={`flex items-end gap-1.5 min-w-0 max-w-full rounded-full ${locationRing}`}>
            <button
              type="button"
              onClick={handleExpandCollapsedCapsule}
              className="min-h-11 px-3 py-1.5 rounded-full border border-dashed border-[var(--dl-border)] bg-[var(--dl-surface)] text-[12.5px] font-medium text-[var(--dl-text-muted)] flex items-center gap-1.5 active:scale-95 transition"
            >
              {builtInSticker || customStickerSrc ? (
                <Smile size={14} className="text-[var(--dl-accent)] shrink-0" />
              ) : imageAttachments.length > 0 ? (
                <ImageIcon size={14} className="text-[var(--dl-accent)] shrink-0" />
              ) : (
                <Eye size={14} className="text-[var(--dl-accent)] shrink-0" />
              )}
              <span>{wholeCapsuleLabel}</span>
            </button>
          </div>
        ) : isFrameless ? (
          /* FRAMELESS STANDALONE STICKER OR SINGLE IMAGE */
          <div className={`relative inline-block max-w-full group rounded-2xl ${locationRing}`}>
            {isFramelessSticker ? (
              <button type="button" disabled={pendingMedia} className="block max-w-full rounded-2xl enabled:active:scale-[0.98] transition"
                onClick={() =>
                  setLightboxMedia({
                    source: { conversationId: msg.conversationId, messageId: msg.id, threadRootId: msg.threadRootId },
                    src: resolveAssetUrl(builtInSticker?.src || customStickerSrc || ""),
                    title: builtInSticker?.label || "贴纸",
                    favoriteInput: {
                      messageId: msg.id,
                      ...(customStickerId ? { customEmoteId: customStickerId } : {}),
                      ...(builtInSticker
                        ? { emoteKey: `${builtInSticker.packId}:${builtInSticker.id}` }
                        : {}),
                    },
                  })
                }
              >
                <img src={resolveAssetUrl(builtInSticker?.src || customStickerSrc || "")}
                  alt={builtInSticker?.label || "贴纸"} className="w-32 h-32 max-w-full object-contain drop-shadow-sm" />
              </button>
            ) : (
              <button type="button" disabled={pendingMedia} className="block max-w-full rounded-2xl enabled:active:opacity-95"
                onClick={() => previewImage(imageAttachments[0])}
              >
                <img src={resolveAssetUrl(imageAttachments[0].url)} alt={imageAttachments[0].fileName}
                  className="max-w-[min(240px,100%)] max-h-[300px] rounded-2xl object-cover shadow-sm" />
              </button>
            )}
            {isOwn && !retryable && (
              <div className="absolute bottom-1.5 right-1.5 flex items-center gap-1 rounded-full bg-black/65 px-2 py-0.5 text-white backdrop-blur-xs">
                {msg.editedAt && <span className="text-xs">已编辑</span>}
                {clock}
                <DeliveryStatusIcon status={msg.status} onMedia />
              </div>
            )}
          </div>
        ) : packShareId ? (
          /* STICKER PACK SHARE CARD */
          <div className={`flex items-end gap-1.5 min-w-0 max-w-full rounded-2xl ${locationRing}`}>
            <button
              type="button"
              onClick={() => setSharedPackId(packShareId)}
              className="w-[244px] max-w-full overflow-hidden text-left rounded-2xl border border-[var(--dl-border)] bg-[var(--dl-surface)] p-3 shadow-xs active:scale-[0.99] transition"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-10 h-10 rounded-xl bg-[var(--dl-accent-soft)] text-[var(--dl-accent)] flex items-center justify-center shrink-0">
                  <Package size={20} />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-[14px] font-semibold text-[var(--dl-text)] truncate">
                    {packShareBlock?.type === "emote_collection" && packShareBlock.share?.name
                      ? packShareBlock.share.name
                      : msg.plainText.replace("[表情包]", "").trim() || "共享表情包"}
                  </div>
                  <div className="text-[11px] text-[var(--dl-text-muted)] truncate">
                    {packShareBlock?.type === "emote_collection" && packShareBlock.share?.itemCount
                      ? `共 ${packShareBlock.share.itemCount} 枚贴纸 · 点击预览添加`
                      : "点击预览并一键添加表情包"}
                  </div>
                </div>
              </div>
              {packShareBlock?.type === "emote_collection" &&
                packShareBlock.share?.covers &&
                packShareBlock.share.covers.length > 0 && (
                  <div className="mt-2.5 grid grid-cols-4 gap-1.5 bg-[var(--dl-card)] p-2 rounded-xl">
                    {packShareBlock.share.covers.slice(0, 4).map((cov) => (
                      <img
                        key={cov.id}
                        src={resolveAssetUrl(cov.src)}
                        alt={cov.label}
                        className="w-10 h-10 object-contain mx-auto"
                      />
                    ))}
                  </div>
                )}
            </button>
          </div>
        ) : (
          /* COMPACT FEISHU / TG STANDARD MESSAGE BUBBLE */
          <div className="flex items-end gap-1.5 min-w-0 max-w-full">
            <div
              className={`relative max-w-full min-w-0 overflow-hidden px-3.5 py-2 shadow-2xs [overflow-wrap:anywhere] break-words ${bubbleRadiusCls} ${locationRing} ${
                isOwn
                  ? "bg-[var(--dl-bubble-own)] text-[var(--dl-bubble-own-text)]"
                  : "bg-[var(--dl-bubble-peer)] text-[var(--dl-text)] border border-[var(--dl-border)]"
              }`}
            >
              {(replyTarget || msg.replyToId) && (
                <button
                  type="button"
                  disabled={!msg.replyToId || !onJumpToMessage}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    if (msg.replyToId) onJumpToMessage?.(msg.replyToId);
                  }}
                  className={`mb-1.5 -mx-1 flex min-h-11 w-full max-w-full min-w-0 items-stretch gap-2 overflow-hidden rounded-md px-1 py-0.5 text-left transition ${
                    isOwn ? "active:bg-[var(--dl-text)]/[0.06]" : "active:bg-[var(--dl-accent-soft)]"
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className={`my-[2.5px] w-[2px] shrink-0 rounded-full ${
                      isOwn ? "bg-current/60" : "bg-[var(--dl-accent)]/65"
                    }`}
                  />
                  <span
                    className={`min-w-0 flex-1 self-center text-[13px] leading-[1.45] [overflow-wrap:anywhere] ${
                      isOwn ? "text-inherit" : "text-[var(--dl-text-muted)]"
                    }`}
                  >
                    <span className={`mb-0.5 block truncate text-xs font-semibold ${isOwn ? "text-inherit" : "text-[var(--dl-text)]"}`}>
                      {replyTarget
                        ? `回复 ${members[replyTarget.senderId]?.displayName || replyTarget.senderName}`
                        : "引用消息"}
                    </span>
                    <span className="line-clamp-2 text-balance">
                      {replyTarget
                        ? formatConversationPreviewText(replyTarget.plainText) || "[媒体消息]"
                        : "原消息已不在当前窗口"}
                    </span>
                  </span>
                </button>
              )}

              {/* Sticker inside replied bubble */}
              {(builtInSticker || customStickerSrc) && (
                <div className="mb-1">
                  {stickerCollapsed ? (
                    <button
                      type="button"
                      onClick={handleExpandCollapsedCapsule}
                      className={`min-h-11 px-2.5 py-1 rounded-full text-[12px] font-medium flex items-center gap-1 ${
                        isOwn ? "bg-[var(--dl-text)]/[0.08] text-inherit" : "bg-[var(--dl-card)] text-[var(--dl-text-muted)]"
                      }`}
                    >
                      <Smile size={13} />
                      <span>[贴纸 · 点击展开]</span>
                    </button>
                  ) : (
                    <img
                      src={resolveAssetUrl(builtInSticker?.src || customStickerSrc || "")}
                      alt={builtInSticker?.label || "贴纸"}
                      className="w-24 h-24 object-contain"
                    />
                  )}
                </div>
              )}

              {/* Multi-image or captioned image grid */}
              {imageAttachments.length > 0 && (
                <div className="mb-1.5">
                  {imagesCollapsed ? (
                    <button
                      type="button"
                      onClick={handleExpandCollapsedCapsule}
                      className={`px-3 py-1.5 rounded-xl text-[12.5px] font-medium flex items-center gap-1.5 ${
                        isOwn
                          ? "bg-[var(--dl-text)]/[0.08] text-inherit"
                          : "bg-[var(--dl-card)] text-[var(--dl-text-muted)] border border-dashed border-[var(--dl-border)]"
                      }`}
                    >
                      <ImageIcon size={14} />
                      <span>
                        {imageAttachments.length > 1
                          ? `[图片 ×${imageAttachments.length} · 点击展开]`
                          : "[图片 · 点击展开]"}
                      </span>
                    </button>
                  ) : (
                    <div
                      className={`grid gap-1.5 ${
                        imageAttachments.length > 1 ? "grid-cols-2" : "grid-cols-1"
                      }`}
                    >
                      {imageAttachments.map((img) => (
                        <button
                          key={img.id}
                          type="button"
                          disabled={pendingMedia}
                          className="min-w-0 rounded-xl enabled:active:opacity-95"
                          onClick={(ev) => {
                            ev.stopPropagation();
                            previewImage(img);
                          }}
                        >
                          <img src={resolveAssetUrl(img.url)} alt={img.fileName}
                            className="max-h-48 w-full max-w-full rounded-xl object-cover" />
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Rich Markdown & Auto-Link Body */}
              {hasCaptionText && (
                <div className="text-[15px] max-w-full min-w-0">
                  <div
                    className={
                      shouldClampLongText ? "max-h-[216px] overflow-hidden relative" : ""
                    }
                  >
                    <ChatMarkdown
                      text={markdownSource}
                      tone={isOwn ? "own" : "peer"}
                      lane="workspace"
                      mentions={mentionTargets}
                      onMentionClick={editing ? undefined : (uid, label) => {
                        if (uid === "all" && !isGroup) return;
                        onMentionSender(uid, label);
                      }}
                    />
                  </div>
                  {shouldClampLongText && (
                    <button
                      type="button"
                      onClick={(ev) => {
                        ev.stopPropagation();
                        setLongTextExpanded(true);
                      }}
                      className={`mt-1.5 min-h-11 px-2.5 py-1 rounded-lg text-[12px] font-semibold flex items-center gap-1 ${
                        isOwn
                          ? "bg-[var(--dl-text)]/[0.08] text-inherit"
                          : "bg-[var(--dl-accent-soft)] text-[var(--dl-accent)]"
                      }`}
                    >
                      <ChevronDown size={13} />
                      <span>展开全文</span>
                    </button>
                  )}
                  {!shouldClampLongText && longTextExpanded && isLongText && (
                    <button
                      type="button"
                      onClick={(ev) => {
                        ev.stopPropagation();
                        setLongTextExpanded(false);
                      }}
                      className={`mt-1.5 min-h-11 px-2.5 py-1 rounded-lg text-[12px] font-medium flex items-center gap-1 ${
                        isOwn
                          ? "bg-[var(--dl-text)]/[0.08] text-inherit"
                          : "bg-[var(--dl-card)] text-[var(--dl-text-muted)]"
                      }`}
                    >
                      <ChevronUp size={13} />
                      <span>收起长文</span>
                    </button>
                  )}
                  {!isOwn && msg.editedAt && (
                    <span className="mt-0.5 inline-block text-xs select-none">
                      已编辑
                    </span>
                  )}
                </div>
              )}

              {/* File attachments */}
              {fileAttachments.length > 0 && (
                <div className="space-y-1.5 [&:not(:first-child)]:mt-1.5 max-w-full min-w-0">
                  {fileAttachments.map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      onClick={(ev) => {
                        ev.stopPropagation();
                        void saveWorkspaceFile(f.id, f.fileName);
                      }}
                      className={`w-full max-w-full min-w-0 flex items-center gap-2.5 p-2 rounded-xl text-left overflow-hidden ${
                        isOwn ? "border border-current/20 bg-[var(--dl-text)]/[0.08]" : "bg-[var(--dl-card)]"
                      }`}
                    >
                      <FileText size={20} className="shrink-0 opacity-85" />
                      <div className="min-w-0 flex-1">
                        <div className="line-clamp-2 text-[13px] font-medium [overflow-wrap:anywhere]">{f.fileName}</div>
                        <div className="text-xs tabular-nums">{formatBytes(f.byteSize)}</div>
                      </div>
                    </button>
                  ))}
                </div>
              )}

              {/* Interactive CardKit v1 */}
              {msg.card && <CardKitView card={msg.card} />}
              {!msg.recalledAt && msg.cardReferences?.map((reference) =>
                <WorkspaceCardView key={reference.cardId} reference={reference} />)}

              {!isOwn && !hasCaptionText && msg.editedAt && (
                <div className="mt-0.5 text-xs text-right select-none">已编辑</div>
              )}
            </div>
          </div>
        )}

        {(!isFrameless || retryable) && receipt}

        {/* Channel-forwarded thread reply backlink */}
        {msg.threadRootId && !msg.recalledAt && (
          <button
            type="button"
            onClick={() => setThreadRootId(msg.threadRootId!)}
            className="mt-1 min-h-11 px-2.5 py-0.5 rounded-full text-[11px] font-medium text-[var(--dl-accent)] bg-[var(--dl-accent-soft)] inline-flex items-center gap-1 active:opacity-80"
          >
            <MessageSquareText size={11} className="shrink-0" />
            <span>源自话题讨论 · 查看话题</span>
            <ChevronRight size={11} className="shrink-0" />
          </button>
        )}

        {/* Reactions Row */}
        {reactionEntries.length > 0 && (
          <div
            className={`mt-1 flex flex-wrap gap-1 ${isOwn ? "justify-end" : "justify-start"}`}
          >
            {reactionEntries.map(([key, info]) => (
              <button
                key={key}
                type="button"
                data-reaction={key}
                onClick={() => void toggleReaction(msg.conversationId, msg.id, key)}
                className="inline-flex min-h-11 min-w-11 items-center justify-center active:scale-95"
                aria-pressed={info.reactedByMe}
                aria-label={`${key}，${info.count} 人回应`}
              >
                <span className={`px-2 py-1 rounded-full text-xs flex items-center gap-1 border tabular-nums ${
                  info.reactedByMe
                    ? "bg-[var(--dl-accent-soft)] border-[var(--dl-accent)] text-[var(--dl-accent)] font-semibold"
                    : "bg-[var(--dl-surface)] border-[var(--dl-border)] text-[var(--dl-text-muted)]"
                }`}
              >
                  <ReactionGlyph emoteKey={key} customSrcMap={customSrcMap} />
                  <span>{info.count}</span>
                </span>
              </button>
            ))}
          </div>
        )}

        {/* Feishu-Style Inline Topic Summary & Preview Card */}
        {(msg.threadReplyCount || 0) > 0 && (
          <button
            type="button"
            data-testid="feishu-inline-topic-card"
            onClick={() => setThreadRootId(msg.id)}
            className="mt-1.5 min-h-11 justify-center w-fit min-w-[min(196px,100%)] max-w-full rounded-xl border border-[var(--dl-accent)]/25 bg-[var(--dl-surface)]/95 px-2.5 py-2 text-left flex flex-col gap-1 shadow-2xs active:opacity-85 transition-opacity duration-150"
          >
            {(msg.threadPreviewReplies || []).length > 0 && (
              <div className="space-y-0.5 border-l-2 border-[var(--dl-accent)]/45 pl-2 w-full">
                {(msg.threadPreviewReplies || []).slice(-3).map((rep) => (
                  <div
                    key={rep.id}
                    className="truncate text-[11.5px] leading-snug text-[var(--dl-text-muted)]"
                  >
                    <span className="font-medium text-[var(--dl-text)]">
                      {rep.authorName}:{" "}
                    </span>
                    <span>{rep.plainText}</span>
                  </div>
                ))}
              </div>
            )}
            <div className="flex items-center justify-between gap-2 w-full text-[11px] font-medium text-[var(--dl-accent)]">
              <span className="inline-flex items-center gap-1 tabular-nums min-w-0">
                <MessageSquareText size={12} className="shrink-0" />
                <span className="shrink-0">{msg.threadReplyCount} 条话题回复</span>
                {msg.threadTitle && (
                  <span className="truncate text-[var(--dl-text-muted)] font-normal">
                    · {msg.threadTitle}
                  </span>
                )}
              </span>
              <span className="inline-flex items-center gap-0.5 text-[10.5px] opacity-85 shrink-0">
                <span>参与讨论</span>
                <ChevronRight size={12} />
              </span>
            </div>
          </button>
        )}
      </div>
      </div>
    </div>
  );
}
