import { create } from "zustand";
import { isPreviewableImageMimeType } from "@/shared/workspace-image";
import { projectRecall, protectSummary, recallMatchesSummary, redactRecalled, sourceRecalled, type MessageRecalls } from "./message-recalls";
import { createPinWrites, visiblePreferences } from "./pin-writes";
import { addHistoryPage, insertReceivedMessage, reconcileSnapshot, type HistoryTarget } from "./history-window";
import { nativeBridge, type NativeSessionSnapshot } from "@/native/bridge";
import { createWorkspaceRealtime, type WorkspaceConnection } from "./workspace-realtime";
import {
  clearWorkspaceCache,
  readVerifiedShell,
  readWorkspaceCache,
  workspaceCacheOwner,
  writeWorkspaceCache,
} from "./workspace-cache";
import type { DualLaneCardKitDocument } from "@/shared/card-kit";
import {
  ApiClientError,
  mobileApi,
  type EmoteCollectionShareSummaryDTO,
  type SystemAnnouncementDTO,
  type ThreadViewResponse,
} from "@/shared/api";
import { normalizeReactionEmoteKey } from "@/shared/emotes";
import { broadcastMention } from "@/shared/received-mentions";
import { buildP2PShareUrl, inspectP2PInvite, isValidRoomKey } from "@/shared/p2p-crypto";
import { createPrivateRoom, type PrivateRoomState } from "./private-room";
import { useEmoteStore } from "./emote-store";
import { useNavStore } from "./nav-store";
import { useUpdateStore } from "@/shared/updater";
import { beginMobileWrite, setMobileDraftActivity, setPrivateRoomActivity } from "@/shared/activity";
import { readWorkspaceCardReferences, projectWorkspaceCard, type WorkspaceCardReference } from "@/shared/workspace-cards";
import {
  addsReservedBroadcast, broadcastWarning, canEditMessageBody, composerBlocks, messageComposerSource, recalledComposerSource, reconcileComposerMentions, sameComposerSource,
  type ComposerMention,
} from "@/shared/chat-navigation";

export interface V1User {
  id: string;
  displayName: string;
  rawDisplayName?: string;
  remark?: string;
  handle?: string;
  role: "owner" | "admin" | "member" | "bot";
  avatarUrl?: string;
  avatarColor?: string;
  description?: string;
  bio?: string;
  statusText?: string;
  online?: boolean;
  botOnline?: boolean;
}

export interface TypingIndicatorEntry {
  userId: string;
  displayName: string;
  kind: "human" | "bot";
  state: "typing" | "thinking";
  expiresAt: number;
}

export interface RecalledDraftEntry {
  text: string;
  replyToId?: string;
  mentions?: ComposerMention[];
}

export interface V1MessageAttachment {
  id: string;
  fileName: string;
  mimeType: string;
  byteSize: number;
  url: string;
  downloadUrl?: string;
  width?: number;
  height?: number;
  sourceMessageId?: string;
}

export type V1MessageBlock =
  | { type: "text"; text: string }
  | { type: "mention"; userId: string; label: string }
  | { type: "link"; url: string; label?: string }
  | { type: "emoji"; shortcode: string }
  | {
      type: "emote_collection";
      shareId: string;
      share?: EmoteCollectionShareSummaryDTO;
    };

export interface V1Message {
  id: string;
  forwarded?: boolean;
  clientMessageId?: string;
  conversationId: string;
  creationSeq?: number;
  hiddenByCurrentUser?: boolean;
  kind?: "user" | "bot" | "system";
  senderId: string;
  senderName: string;
  senderAvatarUrl?: string;
  plainText: string;
  blocks?: V1MessageBlock[];
  replyToId?: string;
  topicId?: string;
  threadRootId?: string;
  alsoSendToChannel?: boolean;
  threadTitle?: string;
  threadReplyCount?: number;
  threadLastRepliedAt?: string;
  threadPreviewReplies?: Array<{
    id: string;
    authorId: string;
    authorName: string;
    plainText: string;
    createdAt: string;
  }>;
  editedAt?: string;
  recalledAt?: string;
  createdAt: string;
  status?: "sending" | "sent" | "read" | "failed";
  reactions: Record<string, { count: number; reactedByMe: boolean; users?: string[] }>;
  attachments?: V1MessageAttachment[];
  card?: DualLaneCardKitDocument;
  cardReferences?: WorkspaceCardReference[];
}

export type ConversationNotificationLevel = "all" | "mentions" | "muted";

export interface CollapsePreferences {
  collapseImages: boolean;
  collapseStickers: boolean;
  collapseLongMessages: boolean;
  localOnly: boolean;
}

export interface V1Conversation {
  id: string;
  kind: "saved" | "direct" | "group";
  title: string;
  avatarUrl?: string;
  avatarEmoji?: string;
  unreadCount: number;
  lastReadAt?: string;
  lastReadMessageId?: string;
  lastReadSeq?: number;
  firstUnreadMessageId?: string;
  mentionCount: number;
  pinnedMessageIds: string[];
  memberIds: string[];
  lastMessageId?: string;
  lastMessageText?: string;
  lastMessageAt?: string;
  lastMessageSenderId?: string;
  lastMessageSenderName?: string;
  lastMessageRecalled?: boolean;
  notificationLevel?: ConversationNotificationLevel;
  peerLastReadAt?: string;
  /** A legacy message arrived before the conversation projection. */
  pendingMetadata?: boolean;
  myGroupRole?: string;
  capabilities?: {
    canEditGroup: boolean;
    canInviteMembers: boolean;
    canRemoveMembers: boolean;
    canPin: boolean;
  };
}

function nonnegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function latestReadAnchorId(messages: readonly V1Message[]): string | undefined {
  let last: V1Message | undefined;
  let latestCreation: V1Message | undefined;
  for (const message of messages) {
    if (message.hiddenByCurrentUser || message.status === "sending" || message.status === "failed") continue;
    last = message;
    if (message.creationSeq !== undefined && message.creationSeq > (latestCreation?.creationSeq ?? 0)) {
      latestCreation = message;
    }
  }
  if (!last) return undefined;
  // Only prefer latestCreation when the tail message itself carries a creationSeq;
  // otherwise an older WS message with creationSeq would trap markRead behind newer HTTP messages.
  return last.creationSeq !== undefined ? (latestCreation ?? last).id : last.id;
}

function mentionsViewer(message: V1Message, viewer: string | undefined, canBroadcast: boolean) {
  if (message.forwarded) return false;
  return message.blocks?.some((block) =>
    block.type === "mention"
      ? block.userId === viewer || (canBroadcast && block.userId === "all")
      : canBroadcast && block.type === "text" && broadcastMention.test(block.text)
  ) ?? (canBroadcast && broadcastMention.test(message.plainText));
}

function beyondReadMarker(message: V1Message, conversation: V1Conversation, viewer: string | undefined) {
  return !message.hiddenByCurrentUser && !message.recalledAt && message.senderId !== viewer &&
    message.kind !== "system" && message.creationSeq !== undefined && conversation.lastReadSeq !== undefined &&
    message.creationSeq > conversation.lastReadSeq;
}

function projectedUnread(raw: Record<string, unknown>, previous?: V1Conversation, mentionDelta = 0) {
  const seq = nonnegativeInteger(raw.lastReadSeq);
  if (seq !== undefined && seq < (previous?.lastReadSeq ?? -1)) {
    return { unreadCount: previous?.unreadCount, mentionCount: previous?.mentionCount };
  }
  const count = nonnegativeInteger(raw.unreadCount);
  // Newer projections already include this event. Only legacy responses need a local delta.
  const mentions = nonnegativeInteger(raw.mentionCount) ??
    Math.max(0, (previous?.mentionCount ?? 0) + mentionDelta);
  const mentionCount = count === undefined ? mentions : Math.min(mentions, count);
  return {
    unreadCount: count,
    mentionCount,
    ...(count === 0 || raw.firstUnreadMessageId === null ? { firstUnreadMessageId: undefined }
      : typeof raw.firstUnreadMessageId === "string" ? { firstUnreadMessageId: raw.firstUnreadMessageId } : {}),
    ...(typeof raw.lastReadMessageId === "string" ? { lastReadMessageId: raw.lastReadMessageId } : {}),
    ...(typeof raw.lastReadAt === "string" ? { lastReadAt: raw.lastReadAt } : {}),
    ...(seq !== undefined ? { lastReadSeq: seq } : {}),
  };
}

export interface DraftEntry {
  text: string;
  replyToMessageId?: string;
  mentions?: ComposerMention[];
  retryClientMessageId?: string;
}

interface WorkspaceState extends PrivateRoomState {
  sessionEpoch: number;
  cacheOwner: string;
  cacheSessionId?: string;
  authStatus: "checking" | "unauthenticated" | "authenticated";
  connectionStatus: WorkspaceConnection;
  statusError: string | null;
  pendingInviteCode: string;
  currentUser: V1User | null;
  boundEmail: string;
  systemAnnouncement: SystemAnnouncementDTO | null;
  dismissedAnnouncementKey: string | null;
  quotaUsedBytes: number;
  quotaLimitBytes: number;

  conversations: Record<string, V1Conversation>;
  conversationOrder: string[];
  pinnedConversationIds: string[];
  userPreferences: Record<string, unknown>;
  collapsePrefs: CollapsePreferences;
  messageCollapseOverrides: Record<string, boolean>;
  messagesByConv: Record<string, V1Message[]>;
  cardRevisions: Record<string, number>;
  readingConversationId: string | null;
  setConversationReading: (conversationId: string, reading: boolean) => void;
  members: Record<string, V1User>;
  threadsByRootId: Record<string, ThreadViewResponse>;
  recalledMessageIds: MessageRecalls;

  drafts: Record<string, DraftEntry>;
  editingMessageId: string | null;
  highlightedMessageId: string | null;
  historyTarget: HistoryTarget | null;
  historyGapsByConv: Record<string, readonly string[]>;
  typingByConv: Record<string, TypingIndicatorEntry[]>;
  recalledDrafts: Record<string, RecalledDraftEntry>;

  setPendingInviteCode: (code: string) => void;
  resetForServerChange: () => void;
  bootstrapWorkspace: () => Promise<void>;
  retryWorkspaceConnection: () => void;
  logout: () => Promise<void>;
  activeIncomingIds: readonly string[];
  failedHistoryRefreshId: string | null;
  loadConversationMessages: (conversationId: string, refresh?: boolean) => Promise<boolean>;
  loadOlderMessages: (conversationId: string) => Promise<number>;
  loadHistoryGap: (conversationId: string, after: string) => Promise<boolean>;
  dismissHistoryTarget: () => void;
  hasMoreBeforeByConv: Record<string, boolean>;
  loadingOlderByConv: Record<string, boolean>;
  markRead: (conversationId: string, options?: { explicit?: boolean; messageId?: string }) => void;
  setDraft: (conversationId: string, text: string, replyToMessageId?: string, mentions?: ComposerMention[]) => void;
  setEditingMessageId: (messageId: string | null) => void;
  jumpToMessage: (conversationId: string, messageId: string) => void;
  clearHighlightedMessage: () => void;

  sendWorkspaceMessage: (
    conversationId: string,
    text: string,
    replyToId?: string,
    attachments?: V1MessageAttachment[],
    contentBlocks?: Array<Extract<V1MessageBlock, { type: "text" | "mention" }>>,
    expectedDraft?: DraftEntry | null
  ) => Promise<boolean>;
  retryFailedMessage: (conversationId: string, messageId: string) => Promise<boolean>;
  sendCustomSticker: (
    conversationId: string,
    customEmoteId: string,
    replyToId?: string
  ) => Promise<boolean>;
  sendStickerPackShare: (
    conversationId: string,
    share: EmoteCollectionShareSummaryDTO
  ) => Promise<boolean>;
  editWorkspaceMessage: (conversationId: string, messageId: string, newText: string,
    edit?: { original: V1Message; mentions: ComposerMention[] }) => Promise<boolean>;
  recallWorkspaceMessage: (conversationId: string, messageId: string) => Promise<void>;
  restoreRecalledDraft: (conversationId: string, messageId: string) => void;
  toggleReaction: (conversationId: string, messageId: string, emoji: string) => Promise<void>;
  togglePinMessage: (conversationId: string, messageId: string) => Promise<void>;
  togglePinConversation: (conversationId: string) => Promise<void>;
  setConversationNotificationLevel: (
    conversationId: string,
    level: ConversationNotificationLevel
  ) => Promise<boolean>;
  setMemberRemark: (userId: string, remark: string) => Promise<void>;
  updateCollapsePreferences: (patch: Partial<CollapsePreferences>) => Promise<void>;
  setLocalMessageCollapsed: (messageId: string, collapsed: boolean | null) => void;
  updateUserPreferences: (patch: Record<string, unknown>) => Promise<boolean>;
  startDirectChatWithUser: (userId: string) => Promise<string | null>;
  createGroup: (title: string, memberIds: string[], avatar?: string) => Promise<string | null>;
  updateGroupProfile: (
    conversationId: string,
    patch: { title?: string; avatar?: string | null }
  ) => Promise<void>;
  inviteGroupMembers: (conversationId: string, userIds: string[]) => Promise<void>;
  removeGroupMember: (conversationId: string, userId: string) => Promise<void>;
  leaveGroup: (conversationId: string) => Promise<void>;
  forwardMessage: (messageIds: string[], targetConversationId: string) => Promise<void>;
  loadThread: (rootMessageId: string, signal?: AbortSignal, conversationId?: string) => Promise<void>;
  sendThreadReply: (rootMessageId: string, text: string, alsoSendToChannel: boolean) => Promise<void>;
  triggerCardAction: (
    cardId: string,
    actionId: string,
    payload?: Record<string, unknown>,
    expectedRevision?: number
  ) => Promise<void>;
  applyRealtimeEvent: (eventObj: Record<string, unknown>) => void;
  handleDeepLink: (rawUrl: string) => Promise<void>;
  patchMemberLocal: (userId: string, patch: Partial<V1User>) => void;
  dismissSystemAnnouncement: () => Promise<void>;
  setBoundEmailLocal: (email: string) => void;
}

const COLLAPSE_PREFS_KEY = "duallane:mobile:collapse-prefs:v1";

const DEFAULT_COLLAPSE_PREFS: CollapsePreferences = {
  collapseImages: false,
  collapseStickers: false,
  collapseLongMessages: false,
  localOnly: true,
};

function loadLocalCollapsePrefs(): CollapsePreferences {
  try {
    const raw = window.localStorage.getItem(COLLAPSE_PREFS_KEY);
    if (!raw) return { ...DEFAULT_COLLAPSE_PREFS };
    const parsed = JSON.parse(raw) as Partial<CollapsePreferences>;
    return {
      collapseImages: Boolean(parsed.collapseImages),
      collapseStickers: Boolean(parsed.collapseStickers),
      collapseLongMessages: Boolean(parsed.collapseLongMessages),
      localOnly: parsed.localOnly !== false,
    };
  } catch {
    return { ...DEFAULT_COLLAPSE_PREFS };
  }
}

function saveLocalCollapsePrefs(prefs: CollapsePreferences) {
  try {
    window.localStorage.setItem(COLLAPSE_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // ignore
  }
}

function mergeRemoteCollapsePrefs(
  local: CollapsePreferences,
  userPrefs: Record<string, unknown>
): CollapsePreferences {
  if (local.localOnly) return local;
  const nested =
    userPrefs.autoCollapse && typeof userPrefs.autoCollapse === "object"
      ? (userPrefs.autoCollapse as Record<string, unknown>)
      : {};
  return {
    collapseImages:
      typeof userPrefs.collapseImages === "boolean"
        ? userPrefs.collapseImages
        : typeof nested.collapseImages === "boolean"
        ? nested.collapseImages
        : local.collapseImages,
    collapseStickers:
      typeof userPrefs.collapseStickers === "boolean"
        ? userPrefs.collapseStickers
        : typeof nested.collapseStickers === "boolean"
        ? nested.collapseStickers
        : local.collapseStickers,
    collapseLongMessages:
      typeof userPrefs.collapseLongMessages === "boolean"
        ? userPrefs.collapseLongMessages
        : typeof nested.collapseLongMessages === "boolean"
        ? nested.collapseLongMessages
        : local.collapseLongMessages,
    localOnly: false,
  };
}

function loadMsgCollapseOverrides(owner: string): Record<string, boolean> {
  try {
    const parsed = readWorkspaceCache("msg-collapse-overrides", owner);
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "boolean") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function saveMsgCollapseOverrides(owner: string, overrides: Record<string, boolean>) {
  try {
    const entries = Object.entries(overrides).slice(-240);
    writeWorkspaceCache("msg-collapse-overrides", owner, Object.fromEntries(entries));
  } catch {
    // ignore
  }
}

export function normalizeNotificationLevel(raw: unknown): ConversationNotificationLevel {
  if (raw === "muted" || raw === "mute") return "muted";
  if (raw === "mentions" || raw === "mention") return "mentions";
  return "all";
}

export function computeTotalBadgeUnread(conversations: Record<string, V1Conversation>): number {
  let sum = 0;
  for (const c of Object.values(conversations)) {
    if (c.notificationLevel === "muted") {
      continue;
    }
    if (c.notificationLevel === "mentions") {
      sum += Math.max(0, c.mentionCount || 0);
      continue;
    }
    sum += Math.max(0, c.unreadCount || 0);
  }
  return sum;
}

// Unread counts, message previews and typing change frequently but are not part of the Android notification context.
function notificationMetadataChanged(state: WorkspaceState, prev: WorkspaceState) {
  if (state.authStatus !== prev.authStatus || state.cacheSessionId !== prev.cacheSessionId ||
      state.currentUser !== prev.currentUser || state.members !== prev.members) return true;
  if (state.conversations === prev.conversations) return false;
  const ids = Object.keys(state.conversations);
  if (ids.length !== Object.keys(prev.conversations).length) return true;
  return ids.some((id) => {
    const next = state.conversations[id];
    const last = prev.conversations[id];
    return !last || next.title !== last.title || next.kind !== last.kind ||
      next.notificationLevel !== last.notificationLevel;
  });
}

function syncNativeNotificationState(state: {
  cacheSessionId?: string;
  currentUser: V1User | null;
  conversations: Record<string, V1Conversation>;
  members: Record<string, V1User>;
}) {
  if (!state.currentUser?.id) return;
  const muteMap: Record<string, ConversationNotificationLevel> = {};
  const convTitles: Record<string, string> = {};
  const convKinds: Record<string, string> = {};
  for (const c of Object.values(state.conversations)) {
    muteMap[c.id] = c.notificationLevel || "all";
    if (c.title) convTitles[c.id] = c.title;
    convKinds[c.id] = c.kind;
  }
  const memberNames: Record<string, string> = {};
  for (const m of Object.values(state.members)) {
    if (m.id && m.displayName) {
      memberNames[m.id] = m.displayName;
    }
  }
  nativeBridge.syncNotificationContext({
    cacheSessionId: state.cacheSessionId,
    currentUserId: state.currentUser.id,
    currentUserDisplayName: state.currentUser.displayName || "我",
    muteMap,
    memberNames,
    convTitles,
    convKinds,
  });
}

function loadCachedDrafts(owner: string): Record<string, DraftEntry> {
  try {
    const parsed = readWorkspaceCache("drafts", owner);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const drafts: Record<string, DraftEntry> = {};
    for (const [id, value] of Object.entries(parsed)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const entry = value as Record<string, unknown>;
      if (typeof entry.text !== "string") continue;
      const draftText = entry.text;
      const mentions = Array.isArray(entry.mentions) ? entry.mentions.filter((item): item is ComposerMention => {
        if (!item || typeof item !== "object") return false;
        const mention = item as Record<string, unknown>;
        return typeof mention.userId === "string" && typeof mention.label === "string" &&
          Number.isSafeInteger(mention.start) && Number.isSafeInteger(mention.end) && Number(mention.start) >= 0 &&
          Number(mention.end) <= draftText.length && draftText.slice(Number(mention.start), Number(mention.end)) === `@${mention.label}`;
      }) : undefined;
      drafts[id] = {
        text: draftText, replyToMessageId: typeof entry.replyToMessageId === "string" ? entry.replyToMessageId : undefined, mentions,
        ...(typeof entry.retryClientMessageId === "string" && /^cli_[a-z0-9-]{1,64}$/i.test(entry.retryClientMessageId)
          ? { retryClientMessageId: entry.retryClientMessageId } : {}),
      };
    }
    return drafts;
  } catch {
    return {};
  }
}

function loadCachedMessages(owner: string): Record<string, V1Message[]> {
  try {
    const parsed = readWorkspaceCache("messages", owner);
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, V1Message[]> = {};
    for (const [cid, list] of Object.entries(parsed)) {
      if (Array.isArray(list)) {
        // An interrupted process cannot still own an in-flight request.
        out[cid] = (list as V1Message[]).map((message) =>
          message.status === "sending" ? { ...message, status: "failed" } : message);
      }
    }
    return out;
  } catch {
    return {};
  }
}

let persistMessagesTimer: ReturnType<typeof setTimeout> | null = null;

function schedulePersistMessages(
  owner: string,
  messagesByConv: Record<string, V1Message[]>,
  conversationOrder: string[],
  gaps: WorkspaceState["historyGapsByConv"],
  immediate = false,
) {
  if (persistMessagesTimer) clearTimeout(persistMessagesTimer);
  const persist = () => {
    try {
      const ids =
        conversationOrder.length > 0
          ? conversationOrder.slice(0, 28)
          : Object.keys(messagesByConv).slice(0, 28);
      const snapshot: Record<string, V1Message[]> = {};
      for (const cid of ids) {
        const list = messagesByConv[cid];
        if (list && list.length > 0) {
          // Never cache two disconnected windows as though they were adjacent.
          const lastGap = gaps[cid]?.at(-1);
          const start = lastGap ? list.findIndex((m) => m.id === lastGap) + 1 : 0;
          snapshot[cid] = list.slice(Math.max(start, list.length - 45));
        }
      }
      writeWorkspaceCache("messages", owner, snapshot);
    } catch {
      // ignore storage quota errors
    }
  };
  if (immediate) persist();
  else persistMessagesTimer = setTimeout(persist, 240);
}

function isSummaryMessage(conversation: V1Conversation, messages: V1Message[], id: string): boolean {
  if (conversation.lastMessageId) return conversation.lastMessageId === id;
  const tail = messages.findLast((message) => !message.hiddenByCurrentUser);
  return tail?.id === id && (!conversation.lastMessageAt || conversation.lastMessageAt === tail.createdAt);
}

// Keep the fractional second separate. Date.parse loses PostgreSQL microseconds,
// and converting an entire epoch to nanoseconds would exceed Number's safe range.
function editVersion(stamp?: string) {
  if (!stamp) return;
  const parts = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(Z|[+-]\d\d:\d\d)$/i.exec(stamp);
  if (!parts) return;
  const at = Date.parse(parts[1] + parts[3]);
  if (Number.isFinite(at)) return { at, nanos: Number((parts[2] ?? "").padEnd(9, "0")) };
}

function compareEditVersions(left?: string, right?: string) {
  if (left === right) return 0;
  const a = editVersion(left);
  const b = editVersion(right);
  if (!a || !b) return Number(!!a) - Number(!!b);
  return a.at - b.at || a.nanos - b.nanos;
}

function matchesEditBody(message: V1Message, expected: ReturnType<typeof messageComposerSource>) {
  return sameComposerSource(messageComposerSource(message), expected);
}

export function editSourceChanged(original: V1Message, current: V1Message) {
  return current !== original && (compareEditVersions(current.editedAt, original.editedAt) !== 0 ||
    !matchesEditBody(current, messageComposerSource(original)));
}

function knownConversations<T>(data: Record<string, T>, conversations: Record<string, V1Conversation>) {
  return Object.fromEntries(Object.entries(data).filter(([id]) => Object.hasOwn(conversations, id)));
}

export function computeOwnMessageStatus(
  convKind: V1Conversation["kind"] | undefined,
  peerLastReadAt: string | undefined,
  createdAt: string
): "sent" | "read" {
  if (convKind === "saved") return "read";
  if (peerLastReadAt) {
    const msgMs = Date.parse(createdAt);
    const peerMs = Date.parse(peerLastReadAt);
    if (Number.isFinite(msgMs) && Number.isFinite(peerMs) && msgMs <= peerMs) {
      return "read";
    }
  }
  return "sent";
}

function isMentionBoundaryChar(ch: string | undefined): boolean {
  if (!ch) return true;
  return /[\s,.;:!?，。；：！？、)）\]】]/u.test(ch);
}

export function buildTextAndMentionBlocks(
  text: string,
  conv: V1Conversation | undefined,
  members: Record<string, V1User>,
  currentUserId?: string
): Array<Record<string, unknown>> {
  if (!text) return [];
  if (!text.includes("@")) return [{ type: "text", text }];
  const names = new Map<string, string | null>();
  for (const uid of new Set(conv?.memberIds)) {
    const name = members[uid]?.displayName?.trim();
    if (name && !/^(?:all|所有人)$/i.test(name)) names.set(name, names.has(name) ? null : uid);
  }
  const candidates = [...names].flatMap(([displayName, id]) =>
    id && id !== currentUserId ? [{ id, displayName }] : []);
  if (conv?.kind === "group") candidates.push({ id: "all", displayName: "所有人" });
  candidates.sort((a, b) => b.displayName.length - a.displayName.length);
  if (!candidates.length) return [{ type: "text", text }];

  const blocks: Array<Record<string, unknown>> = [];
  let textStart = 0;
  let cursor = 0;

  while (cursor < text.length) {
    const atIdx = text.indexOf("@", cursor);
    if (atIdx === -1) break;
    if (atIdx > 0 && !/\s/u.test(text[atIdx - 1]!)) {
      cursor = atIdx + 1;
      continue;
    }

    let matched: { id: string; displayName: string } | null = null;
    for (const c of candidates) {
      if (text.startsWith(c.displayName, atIdx + 1)) {
        const nextChar = text[atIdx + 1 + c.displayName.length];
        if (isMentionBoundaryChar(nextChar)) {
          matched = c;
          break;
        }
      }
    }

    if (matched) {
      if (atIdx > textStart) {
        const plainSlice = text.slice(textStart, atIdx);
        if (plainSlice) blocks.push({ type: "text", text: plainSlice });
      }
      blocks.push({
        type: "mention",
        userId: matched.id,
        label: matched.displayName,
      });
      cursor = atIdx + 1 + matched.displayName.length;
      textStart = cursor;
    } else {
      cursor = atIdx + 1;
    }
  }

  if (textStart < text.length) {
    const tail = text.slice(textStart);
    if (tail) blocks.push({ type: "text", text: tail });
  }

  return blocks.length > 0 ? blocks : [{ type: "text", text }];
}

function sanitizeSyntheticHandle(val: unknown): string | undefined {
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  if (!trimmed || trimmed.startsWith("__duallane_")) return undefined;
  return trimmed;
}

function sanitizeSyntheticMentionsInText(
  rawText: string,
  members: Record<string, V1User>,
  blocks?: V1MessageBlock[]
): string {
  if (!rawText || !rawText.includes("__duallane_")) return rawText;
  if (blocks && blocks.some((b) => b.type === "mention")) {
    let rebuilt = "";
    for (const b of blocks) {
      if (b.type === "text") rebuilt += b.text;
      else if (b.type === "mention") {
        const resolved =
          b.userId === "all"
            ? "所有人"
            : members[b.userId]?.displayName || sanitizeSyntheticHandle(b.label) || "机器人";
        rebuilt += `@${resolved}`;
      } else if (b.type === "link") rebuilt += b.label || b.url;
      else if (b.type === "emoji") rebuilt += `[${b.shortcode}]`;
    }
    if (rebuilt.trim()) return rebuilt;
  }
  return rawText.replace(/@__duallane_[a-zA-Z0-9_-]+/g, "@机器人");
}

function mapRawBlocks(
  rawContent: unknown,
  members?: Record<string, V1User>
): V1MessageBlock[] | undefined {
  if (!rawContent || typeof rawContent !== "object") return undefined;
  const blocksRaw = (rawContent as Record<string, unknown>).blocks;
  if (!Array.isArray(blocksRaw) || blocksRaw.length === 0) return undefined;
  const out: V1MessageBlock[] = [];
  for (const b of blocksRaw as Array<Record<string, unknown>>) {
    if (!b || typeof b !== "object") continue;
    const t = String(b.type || "");
    if (t === "text" && typeof b.text === "string") {
      out.push({ type: "text", text: b.text });
    } else if (t === "mention" && typeof b.userId === "string" && b.userId.trim()) {
      const uid = b.userId;
      const rawLabel = typeof b.label === "string" ? b.label.trim() : "";
      // Rows resolve current aliases for presentation. Edits must retain the server label.
      const resolvedLabel =
        uid === "all"
          ? "所有人"
          : sanitizeSyntheticHandle(rawLabel) ||
            members?.[uid]?.displayName ||
            (uid.startsWith("usr_bot_") ? "机器人" : uid);
      out.push({
        type: "mention",
        userId: uid,
        label: resolvedLabel,
      });
    } else if (t === "link" && b.url) {
      out.push({
        type: "link",
        url: String(b.url),
        label: b.label ? String(b.label) : undefined,
      });
    } else if (t === "emoji" && b.shortcode) {
      out.push({ type: "emoji", shortcode: String(b.shortcode) });
    } else if (t === "emote_collection" && b.shareId) {
      out.push({
        type: "emote_collection",
        shareId: String(b.shareId),
        share:
          b.share && typeof b.share === "object"
            ? (b.share as EmoteCollectionShareSummaryDTO)
            : undefined,
      });
    }
  }
  // A non-empty, unrecognized block list is not a legacy text-only message.
  return out;
}

function mapRawReactions(raw: unknown): Record<string, { count: number; reactedByMe: boolean; users?: string[] }> {
  const out: Record<string, { count: number; reactedByMe: boolean; users?: string[] }> = {};
  if (!Array.isArray(raw)) return out;
  for (const item of raw as Array<Record<string, unknown>>) {
    const key = String(item.emoteKey || item.emoji || item.key || "");
    if (!key) continue;
    const count = Number(item.count || 0);
    if (count > 0) {
      const users = Array.isArray(item.users)
        ? item.users.map(String).filter(Boolean)
        : undefined;
      out[key] = {
        count,
        reactedByMe: Boolean(item.reactedByCurrentUser ?? item.reactedByMe),
        ...(users && users.length > 0 ? { users } : {}),
      };
    }
  }
  return out;
}

function mapRawAttachments(
  raw: unknown,
  fallbackMessageId?: string
): V1MessageAttachment[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  return (raw as Array<Record<string, unknown>>).map((a) => {
    const id = String(a.id || "");
    const mimeType = String(a.mimeType || "application/octet-stream");
    const defaultDownloadUrl = id ? `/api/workspace/files/${encodeURIComponent(id)}/download` : "";
    const defaultPreviewUrl =
      id && isPreviewableImageMimeType(mimeType)
        ? `/api/workspace/files/${encodeURIComponent(id)}/preview`
        : defaultDownloadUrl;
    const downloadUrl = String(a.downloadUrl || a.url || defaultDownloadUrl);
    const url = String(a.previewUrl || a.url || a.downloadUrl || defaultPreviewUrl);
    return {
      id,
      fileName: String(a.fileName || a.name || "附件"),
      mimeType,
      byteSize: Number(a.byteSize || a.size || 0),
      url,
      downloadUrl,
      width: typeof a.width === "number" ? a.width : undefined,
      height: typeof a.height === "number" ? a.height : undefined,
      sourceMessageId: a.sourceMessageId ? String(a.sourceMessageId) : fallbackMessageId,
    };
  });
}

function upsertRawMemberRecord(
  target: Record<string, V1User>,
  m: Record<string, unknown> | null | undefined
): string {
  if (!m || typeof m !== "object") return "";
  const id = String(m.id || m.userId || "");
  if (!id) return "";
  const prev = target[id];
  const rawKind = String(m.kind || "");
  const rawRole = String(m.role || prev?.role || "member");
  const role: V1User["role"] =
    rawKind === "bot" || rawRole === "bot"
      ? "bot"
      : rawRole === "owner" || rawRole === "admin"
      ? rawRole
      : "member";
  const cleanGithubLogin = sanitizeSyntheticHandle(m.githubLogin);
  const cleanHandle = sanitizeSyntheticHandle(m.handle);
  const hasExplicitRemark = "remark" in m;
  const cleanRemark = hasExplicitRemark
    ? sanitizeSyntheticHandle(m.remark)
    : prev?.remark;
  const baseName =
    sanitizeSyntheticHandle(m.nickname) ||
    sanitizeSyntheticHandle(m.displayName) ||
    sanitizeSyntheticHandle(m.name) ||
    cleanGithubLogin ||
    cleanHandle ||
    prev?.rawDisplayName;
  const candidateName = cleanRemark || baseName;
  const resolvedName = candidateName
    ? String(candidateName)
    : prev?.displayName && !prev.displayName.startsWith("usr_") && !prev.displayName.startsWith("__duallane_")
    ? prev.displayName
    : role === "bot"
    ? "机器人"
    : id;
  const resolvedRawName = baseName ? String(baseName) : prev?.rawDisplayName || resolvedName;
  const hasExplicitAvatar = "avatarUrl" in m;
  const nextAvatarUrl = hasExplicitAvatar
    ? typeof m.avatarUrl === "string" && m.avatarUrl.trim()
      ? m.avatarUrl.trim()
      : undefined
    : prev?.avatarUrl;
  const hasExplicitColor = "avatarColor" in m;
  const nextAvatarColor = hasExplicitColor
    ? typeof m.avatarColor === "string" && m.avatarColor.trim()
      ? m.avatarColor.trim().toLowerCase()
      : undefined
    : prev?.avatarColor;
  const nextDescription =
    typeof m.description === "string" ? m.description.trim() || undefined : prev?.description;
  const nextBotOnline =
    typeof m.botOnline === "boolean" ? m.botOnline : prev?.botOnline;
  const nextOnline =
    role === "bot"
      ? undefined
      : typeof m.online === "boolean"
      ? m.online
      : prev?.online;
  const nextBio =
    typeof m.bio === "string" ? m.bio.trim() || undefined : prev?.bio;
  const nextStatusText =
    typeof m.statusText === "string" ? m.statusText.trim() || undefined : prev?.statusText;
  target[id] = {
    id,
    displayName: resolvedName,
    rawDisplayName: resolvedRawName,
    remark: cleanRemark ? String(cleanRemark) : undefined,
    handle: cleanGithubLogin || cleanHandle || prev?.handle,
    role,
    avatarUrl: nextAvatarUrl,
    avatarColor: nextAvatarColor,
    description: nextDescription,
    ...(nextBio ? { bio: nextBio } : {}),
    ...(nextStatusText ? { statusText: nextStatusText } : {}),
    ...(typeof nextOnline === "boolean" ? { online: nextOnline } : {}),
    ...(nextBotOnline !== undefined ? { botOnline: nextBotOnline } : {}),
  };
  return id;
}

function splitConversationAvatar(
  kind: V1Conversation["kind"],
  rawConv: Record<string, unknown>,
  members: Record<string, V1User>,
  memberIds: string[],
  currentUserId?: string
): { avatarUrl?: string; avatarEmoji?: string } {
  const rawVal = rawConv.avatarUrl ?? rawConv.avatarEmoji ?? rawConv.avatar;
  if (typeof rawVal === "string" && rawVal.trim()) {
    const val = rawVal.trim();
    if (
      val.startsWith("/") ||
      val.startsWith("blob:") ||
      val.startsWith("data:") ||
      val.startsWith("http://") ||
      val.startsWith("https://")
    ) {
      return { avatarUrl: val, avatarEmoji: undefined };
    }
    return { avatarUrl: undefined, avatarEmoji: val };
  }
  if (kind === "direct") {
    const otherObj =
      rawConv.otherMember && typeof rawConv.otherMember === "object"
        ? (rawConv.otherMember as Record<string, unknown>)
        : undefined;
    if (otherObj?.avatarUrl && typeof otherObj.avatarUrl === "string") {
      return { avatarUrl: otherObj.avatarUrl };
    }
    const peerId = memberIds.find((uid) => uid && uid !== currentUserId);
    if (peerId && members[peerId]?.avatarUrl) {
      return { avatarUrl: members[peerId].avatarUrl };
    }
  }
  return {};
}

export function mapRawMessage(
  conversationId: string,
  m: Record<string, unknown>,
  members: Record<string, V1User>,
  statusContext?: {
    currentUserId?: string;
    convKind?: V1Conversation["kind"];
    peerLastReadAt?: string;
  }
): V1Message {
  const authorObj = (m.author && typeof m.author === "object" ? m.author : {}) as Record<
    string,
    unknown
  >;
  const rawKind = typeof m.kind === "string" ? m.kind : undefined;
  const kind: V1Message["kind"] =
    rawKind === "system" ? "system" : rawKind === "bot" ? "bot" : "user";
  const senderId = String(m.authorId || m.senderId || authorObj.id || "");
  const id = String(m.id || "");
  const createdAt = String(m.createdAt || new Date().toISOString());
  const recalledAt =
    typeof m.recalledAt === "string" && m.recalledAt.trim() ? m.recalledAt.trim() : undefined;
  const isOwn = Boolean(statusContext?.currentUserId && senderId === statusContext.currentUserId);
  const resolvedStatus: V1Message["status"] = isOwn
    ? computeOwnMessageStatus(statusContext?.convKind, statusContext?.peerLastReadAt, createdAt)
    : "read";
  const rawAvatar =
    typeof m.authorAvatarUrl === "string" && m.authorAvatarUrl.trim()
      ? m.authorAvatarUrl.trim()
      : typeof authorObj.avatarUrl === "string" && authorObj.avatarUrl.trim()
      ? authorObj.avatarUrl.trim()
      : typeof m.senderAvatarUrl === "string" && m.senderAvatarUrl.trim()
      ? m.senderAvatarUrl.trim()
      : undefined;

  const mappedBlocks = recalledAt ? [] : mapRawBlocks(m.content, members);
  const rawPlain = String(m.plainText || m.text || "");
  const sanitizedPlain = sanitizeSyntheticMentionsInText(rawPlain, members, mappedBlocks);

  return {
    id,
    clientMessageId: m.clientMessageId ? String(m.clientMessageId) : undefined,
    ...(m.forwarded === true && !recalledAt && { forwarded: true }),
    conversationId,
    creationSeq: nonnegativeInteger(m.creationSeq),
    hiddenByCurrentUser: typeof m.hiddenByCurrentUser === "boolean" ? m.hiddenByCurrentUser : undefined,
    kind,
    senderId,
    senderName:
      members[senderId]?.displayName ||
      sanitizeSyntheticHandle(m.authorRemark) ||
      sanitizeSyntheticHandle(m.authorNickname) ||
      sanitizeSyntheticHandle(m.authorName) ||
      sanitizeSyntheticHandle(m.authorDisplayName) ||
      sanitizeSyntheticHandle(authorObj.displayName) ||
      sanitizeSyntheticHandle(m.senderName) ||
      (kind === "system" ? "系统通知" : kind === "bot" ? "机器人" : "成员"),
    senderAvatarUrl: members[senderId]?.avatarUrl || rawAvatar,
    plainText: recalledAt ? "消息已撤回" : sanitizedPlain,
    blocks: mappedBlocks,
    replyToId: recalledAt
      ? undefined
      : m.replyToMessageId
      ? String(m.replyToMessageId)
      : m.replyToId
      ? String(m.replyToId)
      : undefined,
    topicId: typeof m.topicId === "string" && m.topicId ? m.topicId : undefined,
    threadRootId: m.threadRootId ? String(m.threadRootId) : undefined,
    alsoSendToChannel: typeof m.alsoSendToChannel === "boolean" ? m.alsoSendToChannel : undefined,
    threadTitle: !recalledAt && m.threadTitle ? String(m.threadTitle) : undefined,
    threadReplyCount: recalledAt ? 0 : Number(m.threadReplyCount || m.replyCount || 0),
    threadLastRepliedAt: m.threadLastRepliedAt ? String(m.threadLastRepliedAt) : undefined,
    threadPreviewReplies: !recalledAt && Array.isArray(m.threadPreviewReplies)
      ? m.threadPreviewReplies
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
          .map((item) => {
            const aid = String(item.authorId || "");
            return {
              id: String(item.id || ""),
              authorId: aid,
              authorName:
                members[aid]?.displayName ||
                sanitizeSyntheticHandle(item.authorName) ||
                "成员",
              plainText: String(item.plainText || ""),
              createdAt: String(item.createdAt || createdAt),
            };
          })
      : undefined,
    editedAt: m.editedAt ? String(m.editedAt) : undefined,
    recalledAt,
    createdAt,
    status: resolvedStatus,
    reactions: recalledAt ? {} : mapRawReactions(m.reactions),
    attachments: recalledAt ? undefined : mapRawAttachments(m.attachments, id),
    card: recalledAt ? undefined : (m.card as DualLaneCardKitDocument | undefined),
    cardReferences: recalledAt ? undefined : readWorkspaceCardReferences(m.content),
  };
}

export function parseRawSystemAnnouncement(rawAnn: unknown): SystemAnnouncementDTO | null {
  if (!rawAnn || typeof rawAnn !== "object" || Array.isArray(rawAnn)) return null;
  const a = rawAnn as Record<string, unknown>;
  const id = String(a.id || "").trim();
  const title = String(a.title || "").trim();
  const content = String(a.content || "").trim();
  if (!id || (!title && !content)) return null;
  const displayMode: "once" | "always" = a.displayMode === "always" ? "always" : "once";
  return {
    id,
    enabled: Boolean(a.enabled),
    displayMode,
    badge: typeof a.badge === "string" && a.badge.trim() ? a.badge.trim() : undefined,
    title,
    content,
    ctaLabel: typeof a.ctaLabel === "string" && a.ctaLabel.trim() ? a.ctaLabel.trim() : undefined,
    ctaUrl: typeof a.ctaUrl === "string" && a.ctaUrl.trim() ? a.ctaUrl.trim() : undefined,
    updatedAt: typeof a.updatedAt === "string" ? a.updatedAt : undefined,
    updatedBy: typeof a.updatedBy === "string" ? a.updatedBy : undefined,
    shouldShow: typeof a.shouldShow === "boolean" ? a.shouldShow : Boolean(a.enabled),
  };
}

export function parseBootstrapPayload(raw: Record<string, unknown>) {
  const authObj = (raw.auth || {}) as Record<string, unknown>;
  const workspaceEnabled = authObj.enabled !== false;
  const boundEmail =
    typeof authObj.boundEmail === "string" ? authObj.boundEmail.trim() : "";
  const systemAnnouncement = parseRawSystemAnnouncement(raw.announcement);
  const userObj = (authObj.currentUser || raw.currentUser || raw.user || {}) as Record<
    string,
    unknown
  >;
  const currentUser: V1User | null = userObj.id
    ? {
        id: String(userObj.id),
        displayName: String(userObj.nickname || userObj.displayName || userObj.name || "我"),
        handle: userObj.githubLogin
          ? String(userObj.githubLogin)
          : userObj.handle
          ? String(userObj.handle)
          : undefined,
        role: (userObj.role as V1User["role"]) || "member",
        avatarUrl: userObj.avatarUrl ? String(userObj.avatarUrl) : undefined,
      }
    : null;

  const policyObj = (raw.policy || {}) as Record<string, unknown>;
  const quotaUsedBytes = Number(policyObj.usedTodayBytes || 0);
  const quotaLimitBytes = Number(policyObj.dailyQuotaBytes || 512 * 1024 * 1024);

  const members: Record<string, V1User> = {};
  const rawMembers = Array.isArray(raw.members) ? raw.members : [];
  for (const m of rawMembers as Array<Record<string, unknown>>) {
    upsertRawMemberRecord(members, m);
  }
  if (currentUser && !members[currentUser.id]) {
    members[currentUser.id] = currentUser;
  }

  const { conversations, conversationOrder, messagesByConv } = mapConversationRows(
    Array.isArray(raw.conversations) ? raw.conversations : [], members, currentUser,
  );

  const eventCursor = Number(raw.eventCursor || 0);
  const userPreferences: Record<string, unknown> =
    raw.preferences && typeof raw.preferences === "object" && !Array.isArray(raw.preferences)
      ? { ...(raw.preferences as Record<string, unknown>) }
      : {};
  const pinnedConversationIds: string[] = Array.isArray(userPreferences.pinnedConversationIds)
    ? userPreferences.pinnedConversationIds.map(String).filter(Boolean)
    : [];

  return {
    workspaceEnabled,
    currentUser,
    boundEmail,
    systemAnnouncement,
    quotaUsedBytes,
    quotaLimitBytes,
    members,
    conversations,
    conversationOrder,
    messagesByConv,
    eventCursor,
    userPreferences,
    pinnedConversationIds,
  };
}

function mapConversationRows(rawConvs: unknown[], members: Record<string, V1User>, currentUser: V1User | null) {
  const conversations: Record<string, V1Conversation> = {};
  const conversationOrder: string[] = [];
  const messagesByConv: Record<string, V1Message[]> = {};
  for (const c of rawConvs as Array<Record<string, unknown>>) {
    const id = String(c.id || "");
    if (!id) continue;
    conversationOrder.push(id);
    const rawType = String(c.kind || c.type || "group");
    const kind: V1Conversation["kind"] =
      rawType === "saved" ? "saved" : rawType === "direct" ? "direct" : "group";
    const lastMsg = (c.lastMessage || {}) as Record<string, unknown>;
    const rawMemberList = Array.isArray(c.members)
      ? (c.members as Array<Record<string, unknown>>).map((item) =>
          upsertRawMemberRecord(members, item)
        )
      : Array.isArray(c.memberIds)
      ? c.memberIds.map(String)
      : [];
    const otherId = kind === "direct" && c.otherMember && typeof c.otherMember === "object"
      ? upsertRawMemberRecord(members, c.otherMember as Record<string, unknown>) : undefined;
    const cleanedMemberIds = !rawMemberList.length && otherId && otherId !== currentUser?.id
      ? [currentUser?.id, otherId].filter((value): value is string => Boolean(value))
      : [...new Set(rawMemberList.filter(Boolean))];
    const peerId = kind === "direct" ? cleanedMemberIds.find((uid) => uid !== currentUser?.id) : undefined;
    const peer = peerId ? members[peerId] : undefined;
    const resolvedAvatar = splitConversationAvatar(
      kind,
      c,
      members,
      cleanedMemberIds,
      currentUser?.id
    );
    const peerLastReadAt =
      typeof c.peerLastReadAt === "string" && c.peerLastReadAt.trim()
        ? c.peerLastReadAt.trim()
        : undefined;
    const rawMsgs = Array.isArray(c.latestMessages)
      ? c.latestMessages
      : Array.isArray(c.messages)
      ? c.messages
      : [];
    const mappedConvMsgs = rawMsgs.map((msg) =>
      mapRawMessage(id, msg as Record<string, unknown>, members, {
        currentUserId: currentUser?.id,
        convKind: kind,
        peerLastReadAt,
      })
    );
    messagesByConv[id] = mappedConvMsgs;

    const tailMsg = mappedConvMsgs.length > 0 ? mappedConvMsgs[mappedConvMsgs.length - 1] : undefined;
    const lastAuthorObj =
      lastMsg.author && typeof lastMsg.author === "object"
        ? (lastMsg.author as Record<string, unknown>)
        : undefined;
    const rawLastSenderId = String(
      c.lastMessageSenderId ||
        c.lastMessageAuthorId ||
        lastMsg.authorId ||
        lastMsg.senderId ||
        lastAuthorObj?.id ||
        tailMsg?.senderId ||
        ""
    ).trim();
    const resolvedLastSenderName =
      (rawLastSenderId ? members[rawLastSenderId]?.displayName : undefined) ||
      sanitizeSyntheticHandle(c.lastMessageSenderName) ||
      sanitizeSyntheticHandle(c.lastMessageAuthorName) ||
      sanitizeSyntheticHandle(lastMsg.authorRemark) ||
      sanitizeSyntheticHandle(lastMsg.authorNickname) ||
      sanitizeSyntheticHandle(lastMsg.authorName) ||
      sanitizeSyntheticHandle(lastAuthorObj?.displayName) ||
      sanitizeSyntheticHandle(lastMsg.senderName) ||
      tailMsg?.senderName ||
      undefined;
    const rawNotificationLevel =
      c.notificationLevel ?? c.muteLevel ?? (c.muted === true ? "muted" : undefined);
    const resolvedLastText = c.lastMessagePlainText
      ? sanitizeSyntheticMentionsInText(String(c.lastMessagePlainText), members)
      : c.lastMessageText
      ? sanitizeSyntheticMentionsInText(String(c.lastMessageText), members)
      : lastMsg.plainText
      ? sanitizeSyntheticMentionsInText(String(lastMsg.plainText), members)
      : tailMsg
      ? tailMsg.recalledAt
        ? tailMsg.senderId === currentUser?.id
          ? "你撤回了一条消息"
          : `${tailMsg.senderName} 撤回了一条消息`
        : tailMsg.plainText
      : undefined;
    const resolvedRecalled = Boolean(
      c.lastMessageRecalled ||
        lastMsg.recalledAt ||
        (tailMsg?.recalledAt && !c.lastMessagePlainText && !c.lastMessageText) ||
        resolvedLastText === "消息已撤回" ||
        (resolvedLastText && resolvedLastText.endsWith("撤回了一条消息"))
    );

    const unread = projectedUnread(c);
    const unreadCount = unread.unreadCount ?? 0;
    conversations[id] = {
      id,
      kind,
      title:
        kind === "saved"
          ? "我的收藏"
          : String(c.displayTitle || peer?.remark || c.title || c.name || peer?.displayName || "未命名对话"),
      avatarUrl: resolvedAvatar.avatarUrl,
      avatarEmoji: resolvedAvatar.avatarEmoji,
      ...unread,
      unreadCount,
      mentionCount: Math.min(unreadCount, unread.mentionCount ?? 0),
      pinnedMessageIds: Array.isArray(c.pinnedMessageIds) ? c.pinnedMessageIds.map(String) : [],
      memberIds: cleanedMemberIds,
      lastMessageId: String(c.lastMessageId || lastMsg.id ||
        ((!c.lastMessageAt || c.lastMessageAt === tailMsg?.createdAt) && tailMsg?.id) || "") || undefined,
      lastMessageText: resolvedLastText,
      lastMessageAt: c.lastMessageAt
        ? String(c.lastMessageAt)
        : lastMsg.createdAt
        ? String(lastMsg.createdAt)
        : tailMsg?.createdAt,
      lastMessageSenderId: rawLastSenderId || undefined,
      lastMessageSenderName: resolvedLastSenderName,
      lastMessageRecalled: resolvedRecalled,
      notificationLevel: normalizeNotificationLevel(rawNotificationLevel),
      peerLastReadAt,
      ...(typeof c.myGroupRole === "string" && c.myGroupRole ? { myGroupRole: c.myGroupRole } : {}),
      ...(c.capabilities && typeof c.capabilities === "object"
        ? {
            capabilities: {
              canEditGroup: Boolean((c.capabilities as Record<string, unknown>).canEditGroup),
              canInviteMembers: Boolean((c.capabilities as Record<string, unknown>).canInviteMembers),
              canRemoveMembers: Boolean((c.capabilities as Record<string, unknown>).canRemoveMembers),
              canPin: Boolean((c.capabilities as Record<string, unknown>).canPin),
            },
          }
        : {}),
    };
  }

  return { conversations, conversationOrder, messagesByConv };
}

function projectConversation(
  state: WorkspaceState,
  id: string,
  row: Record<string, unknown>,
  includeSummary: boolean,
) {
  const previous = state.conversations[id];
  const members = { ...state.members };
  // Event projections may contain the last 20 messages. Only a new room needs
  // its preview. Its history and unread progress have their own ordered writers.
  const latest = Array.isArray(row.latestMessages) ? row.latestMessages : [];
  const input = {
    ...row, id, type: row.type ?? previous?.kind,
    latestMessages: includeSummary && !previous ? latest.slice(-1) : [],
  };
  const parsed = mapConversationRows([input], members, state.currentUser);
  const next = protectSummary(parsed.conversations[id], previous, parsed.messagesByConv[id], state.recalledMessageIds);
  const hasMembers = Array.isArray(row.members) || Array.isArray(row.memberIds) || next.memberIds.length > 0;
  const hasTitle = [row.displayTitle, row.title, row.name].some((value) => typeof value === "string" && value.trim());
  const hasAvatar = "avatarEmoji" in row || "avatarUrl" in row || "avatar" in row;
  const other = next.kind === "direct" ? next.memberIds.find((uid) => uid !== state.currentUser?.id) : undefined;
  const peer = other ? members[other] : undefined;
  const title = next.kind === "saved" || hasTitle ? next.title : peer?.displayName || previous?.title || "新对话";
  const memberIds = hasMembers ? next.memberIds : previous?.memberIds ?? [];
  const complete = (previous && !previous.pendingMetadata) || next.kind === "saved" ||
    (memberIds.length > 0 && (hasTitle || !!peer));
  const identity = {
    kind: next.kind, title, memberIds,
    avatarEmoji: hasAvatar ? next.avatarEmoji : previous?.avatarEmoji,
    avatarUrl: hasAvatar || (next.kind === "direct" && (hasMembers || row.otherMember))
      ? next.avatarUrl : previous?.avatarUrl,
    pendingMetadata: !complete || undefined,
  };
  const conversation: V1Conversation = previous ? {
    ...previous, ...identity,
    notificationLevel: previous.notificationLevel ?? next.notificationLevel,
  } : {
    ...next, ...identity,
    notificationLevel: !complete && row.notificationLevel === undefined ? undefined : next.notificationLevel,
  };
  return { members, conversation };
}

interface InitialShellHydration {
  currentUser: V1User;
  boundEmail: string;
  members: Record<string, V1User>;
  conversations: Record<string, V1Conversation>;
  conversationOrder: string[];
  pinnedConversationIds: string[];
  userPreferences: Record<string, unknown>;
}

function loadInitialShellHydration(snapshot: NativeSessionSnapshot): InitialShellHydration | null {
  try {
    const cached = readVerifiedShell(snapshot) as Partial<InitialShellHydration> | null;
    if (!cached) return null;
    if (!cached.currentUser?.id || !cached.conversations || !Array.isArray(cached.conversationOrder)) {
      return null;
    }
    return {
      currentUser: cached.currentUser,
      boundEmail: typeof cached.boundEmail === "string" ? cached.boundEmail : "",
      members: cached.members || {},
      conversations: cached.conversations || {},
      conversationOrder: cached.conversationOrder,
      pinnedConversationIds: Array.isArray(cached.pinnedConversationIds)
        ? cached.pinnedConversationIds
        : [],
      userPreferences: cached.userPreferences || {},
    };
  } catch {
    return null;
  }
}

export const useWorkspaceStore = create<WorkspaceState>((set, get) => {
  function applyMessageRecall(
    messageId: string, conversationId: string, at: string, raw: Record<string, unknown>,
    projection: Record<string, unknown> = {},
  ) {
    const state = get();
    const rows = state.messagesByConv[conversationId] || [];
    const target = rows.find((row) => row.id === messageId);
    const rootId = typeof raw.threadRootId === "string" ? raw.threadRootId : target?.threadRootId;
    const next = projectRecall(state, conversationId, messageId, at, rootId);
    const conversation = state.conversations[conversationId];
    const summary = conversation && recallMatchesSummary(conversation, rows, projection, messageId);
    const senderId = target?.senderId || String(raw.authorId || raw.senderId ||
      (summary && conversation.lastMessageSenderId) || "");
    const senderName = target?.senderName || state.members[senderId]?.displayName ||
      (summary && conversation.lastMessageSenderName);
    const preview = senderId && senderId === state.currentUser?.id
      ? "你撤回了一条消息" : senderName ? senderName + " 撤回了一条消息" : "消息已撤回";
    const first = next.recalledMessageIds !== state.recalledMessageIds;
    if (first) {
      const nav = useNavStore.getState();
      const media = nav.lightboxMedia;
      if (media && sourceRecalled(next.recalledMessageIds,
        media.source?.messageId || media.favoriteInput?.messageId, media.source?.threadRootId)) {
        nav.setLightboxMedia(null);
      }
    }
    if (!conversation) {
      if (first) set(next);
      return;
    }
    const arrived = pendingReads.get(conversationId)?.arrived.delete(messageId);
    const wasUnread = first && (arrived || conversation.firstUnreadMessageId === messageId ||
      (target && beyondReadMarker(target, conversation, state.currentUser?.id)));
    const dropMention = wasUnread && target && mentionsViewer(target, state.currentUser?.id, conversation.kind === "group");
    const projected: Partial<V1Conversation> = projectedUnread(projection, conversation, dropMention ? -1 : 0);
    const unreadCount = projected.unreadCount ?? Math.max(0, conversation.unreadCount - Number(Boolean(wasUnread)));
    const unread = {
      ...projected, unreadCount, mentionCount: Math.min(unreadCount, projected.mentionCount ?? conversation.mentionCount),
      ...(!unreadCount || (projected.firstUnreadMessageId ?? conversation.firstUnreadMessageId) === messageId
        ? { firstUnreadMessageId: undefined } : {}),
    };
    set({
      ...next,
      conversations: { ...state.conversations, [conversationId]: {
        ...conversation, ...unread,
        ...(summary ? {
          lastMessageId: messageId, lastMessageText: preview, lastMessageRecalled: true,
          lastMessageSenderId: undefined, lastMessageSenderName: undefined,
        } : {}),
      } },
    });
    persistShell();
  }

  function mapHistory(state: WorkspaceState, conversationId: string, rows: Array<Record<string, unknown>>) {
    const conv = state.conversations[conversationId];
    const members = state.members;
    const messages = rows.map((raw) => {
      const message = mapRawMessage(conversationId, raw, members, {
        currentUserId: state.currentUser?.id,
        convKind: conv?.kind,
        peerLastReadAt: conv?.peerLastReadAt,
      });
      return redactRecalled(message, state.recalledMessageIds);
    });
    return { messages, members };
  }

  async function readHistoryWindow(
    conversationId: string,
    cursor: { target: HistoryTarget } | { after: string },
  ) {
    const initial = get();
    const target = "target" in cursor ? cursor.target : null;
    const after = "after" in cursor ? cursor.after : undefined;
    if (!initial.conversations[conversationId]) return false;
    try {
      const res = await mobileApi.listMessages(conversationId, target
        ? { around: target.messageId, limit: 80 }
        : { after, limit: 60 });
      const snap = get();
      const gaps = snap.historyGapsByConv[conversationId] || [];
      if (snap.sessionEpoch !== initial.sessionEpoch || useNavStore.getState().activeChatId !== conversationId ||
        !snap.conversations[conversationId] || !Array.isArray(res.messages) || !res.messages.length ||
        (target && snap.historyTarget !== target) || (after && !gaps.includes(after))) return false;
      const current = snap.messagesByConv[conversationId] || [];
      const page = mapHistory(snap, conversationId, res.messages);
      const merged = addHistoryPage(current, gaps, page.messages, after);
      if (target && !merged.messages.some((m) => m.id === target.messageId && !m.hiddenByCurrentUser)) return false;
      if (after && merged.gaps.includes(after)) return false;
      set({
        messagesByConv: { ...snap.messagesByConv, [conversationId]: merged.messages },
        historyGapsByConv: { ...snap.historyGapsByConv, [conversationId]: merged.gaps },
        ...(target && {
          historyTarget: { ...target, state: "located" as const },
          hasMoreBeforeByConv: { ...snap.hasMoreBeforeByConv, [conversationId]: true },
        }),
      });
      return true;
    } catch {
      return false;
    }
  }

  const historyRequests = new Map<string, {
    epoch: number;
    request: Promise<boolean>;
    settle: (result: boolean | Promise<boolean>) => void;
  }>();
  const pendingReads = new Map<string, { messageId?: string; queuedMessageId?: string; arrived: Set<string> }>();
  const notificationWrites = new Map<string, {
    confirmed: ConversationNotificationLevel;
    submitted: ConversationNotificationLevel;
    desired: ConversationNotificationLevel;
    acknowledged: boolean;
    latest: object;
    done: Promise<void>;
  }>();
  const showNotificationLevel = (id: string, level: ConversationNotificationLevel) => {
    set((state) => {
      const room = state.conversations[id];
      if (!room || room.notificationLevel === level) return state;
      return { conversations: { ...state.conversations, [id]: { ...room, notificationLevel: level } } };
    });
  };
  const seenCreatedMessages = new Set<string>();
  const canReadConversation = (conversationId: string) => {
    const nav = useNavStore.getState();
    return get().connectionStatus === "connected" && !get().highlightedMessageId &&
      get().readingConversationId === conversationId && nav.activeChatId === conversationId &&
      !nav.searchOpen && !nav.directOverlayOpen && !nav.lightboxMedia && !nav.chatDetailOpen &&
      !nav.threadRootId && !nav.serverConfigOpen && !nav.botManageOpen &&
      !nav.updateSheetOpen && !nav.pendingDirectInvite && !nav.pendingExternalUrl &&
      !nav.actionMessageId && !nav.forwardingMessageIds && !nav.sharedPackId &&
      !nav.botSetupSessionId && !nav.stickerStudioOpen && !nav.createChatMode &&
      (typeof document === "undefined" || (!document.hidden && document.visibilityState !== "hidden"));
  };
  let persistShellTimer: ReturnType<typeof setTimeout> | null = null;
  const persistShell = () => {
    const snap = get();
    if (snap.authStatus !== "authenticated" || !snap.currentUser) return;
    const shell = pinWrites.confirmedShell();
    if (notificationWrites.size) {
      shell.conversations = { ...shell.conversations };
      for (const [id, write] of notificationWrites) {
        const room = shell.conversations[id];
        if (room) shell.conversations[id] = { ...room, notificationLevel: write.confirmed };
      }
    }
    writeWorkspaceCache("shell", snap.cacheOwner, {
      currentUser: snap.currentUser,
      boundEmail: snap.boundEmail,
      members: snap.members,
      ...shell,
      conversationOrder: snap.conversationOrder.slice(0, 80),
    });
  };
  const schedulePersistShellCache = () => {
    if (persistShellTimer) clearTimeout(persistShellTimer);
    persistShellTimer = setTimeout(persistShell, 320);
  };
  const confirmRead = (conversationId: string, response: Record<string, unknown>, unchanged?: V1Conversation) => {
    set((state) => {
      const conversation = state.conversations[conversationId];
      if (!conversation) return state;
      const readAt = typeof response.readAt === "string" ? response.readAt : "";
      const readMs = Date.parse(readAt);
      const previousReadMs = Date.parse(conversation.lastReadAt || "");
      const readSeq = nonnegativeInteger(response.lastReadSeq);
      if (readSeq !== undefined && conversation.lastReadSeq !== undefined && readSeq < conversation.lastReadSeq) return state;
      if (readSeq === undefined && Number.isFinite(previousReadMs) && (!Number.isFinite(readMs) || readMs < previousReadMs)) return state;
      const lastReadMessageId = typeof response.lastReadMessageId === "string" ? response.lastReadMessageId : "";
      // A realtime projection of the newly committed marker already includes
      // changes that could have happened after the HTTP snapshot was taken.
      if (unchanged && (readSeq !== undefined
        ? unchanged.lastReadSeq !== readSeq && conversation.lastReadSeq === readSeq
        : lastReadMessageId && unchanged.lastReadMessageId !== lastReadMessageId &&
          conversation.lastReadMessageId === lastReadMessageId)) return state;
      const messages = state.messagesByConv[conversationId] || [];
      const boundaryIndex = messages.findIndex((message) => message.id === lastReadMessageId);
      const newerMessages = messages.filter((message, index) =>
        (readSeq !== undefined && message.creationSeq !== undefined ? message.creationSeq > readSeq : boundaryIndex >= 0 && index > boundaryIndex) &&
        message.senderId !== state.currentUser?.id && message.kind !== "system" && !message.recalledAt && !message.hiddenByCurrentUser &&
        (message.creationSeq !== undefined || !message.threadRootId) && (message.status === "sent" || message.status === "read"));
      const hasNewerMessage = Number.isFinite(readMs) && Date.parse(conversation.lastMessageAt || "") > readMs;
      const clearsSnapshot = Number.isFinite(readMs) ? !hasNewerMessage : conversation === unchanged;
      // The same receipt can reach us over the socket before the HTTP response.
      // Only live arrivals beyond its marker survive, never arbitrary cached rows.
      const arrived = pendingReads.get(conversationId)?.arrived;
      const concurrent = newerMessages.filter((message) => arrived?.has(message.id));
      const snapshotCount = nonnegativeInteger(response.unreadCount) ?? Math.max(newerMessages.length, clearsSnapshot ? 0 : conversation.unreadCount);
      const unreadCount = Math.max(concurrent.length, snapshotCount);
      const concurrentMentions = concurrent.filter((message) =>
        mentionsViewer(message, state.currentUser?.id, conversation.kind === "group")).length;
      const snapshotMentions = nonnegativeInteger(response.mentionCount) ??
        (unreadCount === concurrent.length ? concurrentMentions : conversation.mentionCount);
      const mentionCount = Math.min(unreadCount, Math.max(concurrentMentions, snapshotMentions));
      return { conversations: { ...state.conversations, [conversationId]: {
        ...conversation, unreadCount, mentionCount,
        ...(Number.isFinite(readMs) ? { lastReadAt: previousReadMs > readMs ? conversation.lastReadAt : readAt } : {}),
        ...(lastReadMessageId ? { lastReadMessageId } : {}),
        ...(readSeq !== undefined ? { lastReadSeq: readSeq } : {}),
        firstUnreadMessageId: unreadCount === 0 ? undefined : typeof response.firstUnreadMessageId === "string"
          ? response.firstUnreadMessageId : concurrent[0]?.id,
      } } };
    });
    schedulePersistShellCache();
  };
  let needsSnapshot = false;
  let snapshotRetries = 0;
  let snapshotRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let lastResumeSyncAt = 0;
  const recoverSnapshot = () => {
    needsSnapshot = true;
    set({ connectionStatus: "reconnecting" });
    return get().bootstrapWorkspace();
  };
  const realtime = createWorkspaceRealtime({
    authenticated: () => get().authStatus === "authenticated",
    status: (connectionStatus) => {
      if (get().connectionStatus !== connectionStatus) set({ connectionStatus });
    },
    applyEvent: (event) => get().applyRealtimeEvent(event),
    snapshotRequired: recoverSnapshot,
  });
  const resetSnapshotRetries = () => {
    if (snapshotRetryTimer !== undefined) clearTimeout(snapshotRetryTimer);
    snapshotRetryTimer = undefined;
    snapshotRetries = 0;
    needsSnapshot = false;
  };

  if (typeof window !== "undefined") {
    const handleForegroundResume = () => {
      const state = get();
      if (state.authStatus !== "authenticated") return;
      if (state.connectionStatus === "offline") {
        state.retryWorkspaceConnection();
        return;
      }
      // Android resume, visibility and online can arrive together. A fresh
      // snapshot opens one authenticated socket at the recovered cursor.
      const now = Date.now();
      if (needsSnapshot || now - lastResumeSyncAt < 3000) return;
      lastResumeSyncAt = now;
      void state.bootstrapWorkspace();
    };
    nativeBridge.onAppResumed(handleForegroundResume);
    window.addEventListener("online", handleForegroundResume);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") {
          handleForegroundResume();
        }
      });
    }
  }

  let bootstrapVersion = 0;
  let pendingBootstrap: number | undefined;
  let pendingConversation: { id: string; origin: string; login: string } | undefined;
  const openVisibleConversation = (id: string) => {
    if (get().authStatus !== "authenticated" || !Object.hasOwn(get().conversations, id)) return;
    useNavStore.getState().setActiveTab("chats");
    useNavStore.getState().openChat(id);
  };

  let updateTimer: ReturnType<typeof setTimeout> | undefined;
  const typingTimers = new Set<ReturnType<typeof setTimeout>>();
  const revokedConversations = new Set<string>();
  const pinWrites = createPinWrites<V1Conversation>(
    get, set, mobileApi, (text) => useNavStore.getState().showToast(text, "danger"), schedulePersistShellCache,
  );
  // Only an automatic expiry on the same server can carry an active room
  // into guest mode. This guard is never persisted or sent to the peer.
  let expiredRoom: { userId: string; origin: string; epoch: number } | undefined;
  const resetSession = (
    authStatus: "checking" | "unauthenticated", statusError: string | null = null, preserveDirect = false,
  ) => {
    pendingConversation = undefined;
    if (persistMessagesTimer) clearTimeout(persistMessagesTimer);
    if (persistShellTimer) clearTimeout(persistShellTimer);
    if (updateTimer) clearTimeout(updateTimer);
    persistMessagesTimer = persistShellTimer = null;
    for (const timer of typingTimers) clearTimeout(timer);
    typingTimers.clear();
    draftRevisions.clear();
    for (const pending of historyRequests.values()) pending.settle(false);
    historyRequests.clear();
    pendingReads.clear();
    notificationWrites.clear();
    revokedConversations.clear();
    pinWrites.reset();
    seenCreatedMessages.clear();
    realtime.stop();
    resetSnapshotRetries();
    lastResumeSyncAt = 0;
    const user = get().currentUser;
    const resumeGuest = preserveDirect && useNavStore.getState().directOverlayOpen;
    const keepRoom = preserveDirect && (resumeGuest || Boolean(get().p2pRoom));
    if (!keepRoom) get().leaveP2PRoom();
    const { p2pEpoch, p2pRoom, p2pMessages, p2pDraft } = get();
    expiredRoom = keepRoom && user
      ? { userId: user.id, origin: nativeBridge.getSessionSnapshot().apiOrigin, epoch: p2pEpoch }
      : undefined;
    clearWorkspaceCache();
    useEmoteStore.getState().clearCache();
    useNavStore.setState({
      ...useNavStore.getInitialState(),
      entryLane: resumeGuest ? "direct_guest" : "welcome",
    });
    nativeBridge.setCanGoBack(useNavStore.getState().canPopBack());
    set({
      ...useWorkspaceStore.getInitialState(),
      p2pEpoch, p2pRoom, p2pMessages, p2pDraft,
      authStatus,
      statusError,
      collapsePrefs: loadLocalCollapsePrefs(),
      sessionEpoch: get().sessionEpoch + 1,
    });
  };

  const endWorkspace = (statusError: string | null = null) => {
    pendingConversation = undefined;
    if (get().currentUser) {
      resetSession("unauthenticated", statusError, true);
    } else {
      // An anonymous private room or invite may already be open during startup.
      set({ authStatus: "unauthenticated", statusError });
    }
  };

  nativeBridge.onSessionExpired((before) => {
    const state = get();
    if (!state.currentUser || state.authStatus !== "authenticated") return;
    if (before.cacheSessionId && state.cacheSessionId !== before.cacheSessionId) return;
    const owner = workspaceCacheOwner({ ...before, cacheSessionId: state.cacheSessionId }, state.currentUser.id);
    if (state.cacheOwner !== owner) return;
    bootstrapVersion++;
    endWorkspace();
  });

  const draftRevisions = new Map<string, number>();
  const pruneRemovedConversations = (conversations: Record<string, V1Conversation>) => {
    const state = get();
    const removed = Object.keys(state.conversations).filter((id) => !Object.hasOwn(conversations, id));
    if (!removed.length) return;
    const removedMessageIds = new Set<string>();
    for (const id of removed) {
      revokedConversations.add(id);
      pinWrites.forget(id);
      nativeBridge.clearConversationNotification(id);
      pendingReads.delete(id);
      notificationWrites.delete(id);
      historyRequests.get(id)?.settle(false);
      historyRequests.delete(id);
      draftRevisions.delete(id);
      for (const message of state.messagesByConv[id] || []) removedMessageIds.add(message.id);
    }
    const nav = useNavStore.getState();
    if (nav.chatMenu?.kind === "conversation" && removed.includes(nav.chatMenu.id)) nav.setChatMenu(null);
    if (nav.activeChatId && removed.includes(nav.activeChatId)) nav.closeChat();
    const previewRoom = nav.lightboxMedia?.source?.conversationId;
    if (previewRoom && removed.includes(previewRoom)) nav.setLightboxMedia(null);
    const drafts = knownConversations(state.drafts, conversations);
    writeWorkspaceCache("drafts", state.cacheOwner, drafts);
    set({
      drafts,
      messagesByConv: knownConversations(state.messagesByConv, conversations),
      historyGapsByConv: knownConversations(state.historyGapsByConv, conversations),
      hasMoreBeforeByConv: knownConversations(state.hasMoreBeforeByConv, conversations),
      loadingOlderByConv: knownConversations(state.loadingOlderByConv, conversations),
      typingByConv: knownConversations(state.typingByConv, conversations),
      ...visiblePreferences(state, conversations),
      threadsByRootId: Object.fromEntries(Object.entries(state.threadsByRootId).filter(([id, thread]) =>
        !removedMessageIds.has(id) && !thread.replies.some((reply) => removed.includes(reply.conversationId)))),
      recalledDrafts: Object.fromEntries(Object.entries(state.recalledDrafts).filter(([id]) => !removedMessageIds.has(id))),
      ...(state.editingMessageId && removedMessageIds.has(state.editingMessageId) ? { editingMessageId: null } : {}),
      ...(state.readingConversationId && removed.includes(state.readingConversationId) ? { readingConversationId: null } : {}),
      ...(state.historyTarget && removed.includes(state.historyTarget.conversationId)
        ? { historyTarget: null, highlightedMessageId: null } : {}),
    });
  };

  function removeConversation(conversationId: string) {
    if (!get().conversations[conversationId]) return;
    const interrupted = pendingBootstrap === bootstrapVersion;
    ++bootstrapVersion;
    const conversations = { ...get().conversations };
    delete conversations[conversationId];
    pruneRemovedConversations(conversations);
    set({ conversations, conversationOrder: get().conversationOrder.filter((id) => id !== conversationId) });
    persistShell();
    // A leave can invalidate the only recovery request after sync.required.
    if (interrupted) void get().bootstrapWorkspace();
  }

  const updateDraft = (conversationId: string, draft: DraftEntry | undefined) => {
    if (!get().conversations[conversationId]) return;
    draftRevisions.set(conversationId, (draftRevisions.get(conversationId) || 0) + 1);
    const next = { ...get().drafts };
    if (draft) next[conversationId] = draft;
    else delete next[conversationId];
    writeWorkspaceCache("drafts", get().cacheOwner, next);
    set({ drafts: next });
  };

  const sendContent = async (conversationId: string, content: {
    text: string;
    blocks: V1MessageBlock[];
    replyToId?: string;
    attachments?: V1MessageAttachment[];
    expectedDraft?: DraftEntry | null;
    retry?: V1Message;
  }): Promise<boolean> => {
    const initial = get();
    const { currentUser: user, sessionEpoch } = initial;
    const { text, blocks, replyToId, attachments, retry, expectedDraft } = content;
    if (!user || (!text && !attachments?.length)) return false;
    const previous = initial.conversations[conversationId];
    const isCurrent = () => get().sessionEpoch === sessionEpoch && get().currentUser?.id === user.id &&
      (!previous || !!get().conversations[conversationId]);
    const draft = initial.drafts[conversationId];
    const consumed = draft && draft === expectedDraft ? draft : undefined;
    const clientMessageId = retry?.clientMessageId || "cli_" + crypto.randomUUID();
    const tempId = "opt_" + clientMessageId;
    const optimistic: V1Message = {
      id: tempId, clientMessageId, conversationId, senderId: user.id, senderName: user.displayName,
      senderAvatarUrl: user.avatarUrl, plainText: text || "[附件] " + attachments![0].fileName,
      blocks, replyToId, attachments, createdAt: retry?.createdAt || new Date().toISOString(),
      status: "sending", reactions: {},
    };
    const list = initial.messagesByConv[conversationId] || [];
    const nextList = retry ? list.map((item) => item.id === tempId ? optimistic : item) : [...list, optimistic];
    const updateSummary = previous && (!retry || isSummaryMessage(previous, list, tempId));
    const releaseWrite = beginMobileWrite();
    if (consumed) updateDraft(conversationId, undefined);
    const revision = draftRevisions.get(conversationId);
    set({
      messagesByConv: { ...initial.messagesByConv, [conversationId]: nextList },
      ...(updateSummary ? {
        conversations: {
          ...initial.conversations,
          [conversationId]: {
            ...previous,
            lastMessageId: tempId, lastMessageText: optimistic.plainText, lastMessageAt: optimistic.createdAt,
            lastMessageSenderId: user.id, lastMessageSenderName: user.displayName, lastMessageRecalled: false,
          },
        },
        conversationOrder: [conversationId, ...initial.conversationOrder.filter((id) => id !== conversationId)],
      } : {}),
    });

    try {
      // "all" is a local composer target. The server accepts only real member
      // IDs in mention blocks, and recognizes broadcasts in ordinary text.
      const requestBlocks: Record<string, unknown>[] = [];
      for (const block of blocks) {
        if (block.type === "text" || (block.type === "mention" && block.userId === "all")) {
          const fragment = block.type === "text" ? block.text : "@所有人";
          const previous = requestBlocks.at(-1);
          if (previous?.type === "text") previous.text = String(previous.text) + fragment;
          else requestBlocks.push({ type: "text", text: fragment });
        } else {
          requestBlocks.push(block.type === "emote_collection" ? { type: block.type, shareId: block.shareId } : { ...block });
        }
      }
      for (const attachment of attachments || []) {
        if (attachment.id) requestBlocks.push({ type: "attachment", attachmentId: attachment.id });
      }
      const res = await mobileApi.sendMessage(conversationId, text, {
        replyToMessageId: replyToId,
        clientMessageId,
        attachmentIds: attachments?.map((a) => a.id),
        blocks: requestBlocks.length ? requestBlocks : undefined,
      });
      if (!isCurrent()) return false;
      const raw = (res.message || {}) as Record<string, unknown>;
      const realId = raw.id ? String(raw.id) : tempId;
      const state = get();
      const current = state.messagesByConv[conversationId] || [];
      const conversation = state.conversations[conversationId];
      // A socket echo can land before HTTP and contain a later edit or recall.
      const echo = current.find((m) => m.id !== tempId && m.senderId === user.id &&
        (m.id === realId || m.clientMessageId === clientMessageId));
      const mapped = raw.id ? mapRawMessage(conversationId, {
        ...raw, authorId: user.id, authorName: user.displayName, clientMessageId,
        createdAt: raw.createdAt || optimistic.createdAt,
        plainText: raw.plainText || raw.text || optimistic.plainText,
      }, state.members, { currentUserId: user.id, convKind: conversation?.kind, peerLastReadAt: conversation?.peerLastReadAt }) : null;
      const confirmed = echo || redactRecalled({
        ...optimistic, ...mapped,
        blocks: mapped?.blocks ?? optimistic.blocks,
        attachments: mapped?.attachments ?? optimistic.attachments,
        replyToId: mapped?.replyToId ?? optimistic.replyToId,
        status: computeOwnMessageStatus(conversation?.kind, conversation?.peerLastReadAt, mapped?.createdAt || optimistic.createdAt),
      }, state.recalledMessageIds);
      const sameTail = conversation && isSummaryMessage(conversation, current, tempId);
      set({
        messagesByConv: {
          ...state.messagesByConv,
          [conversationId]: echo
            ? current.filter((m) => m.id !== tempId)
            : current.map((m) => m.id === tempId ? confirmed : m),
        },
        ...(sameTail ? {
          conversations: {
            ...state.conversations,
            [conversationId]: {
              ...conversation, lastMessageId: confirmed.id, lastMessageText: confirmed.plainText,
              lastMessageAt: confirmed.createdAt, lastMessageRecalled: !!confirmed.recalledAt,
            },
          },
        } : {}),
      });
      return true;
    } catch {
      if (!isCurrent()) return false;
      const state = get();
      const current = state.messagesByConv[conversationId] || [];
      if (current.some((m) => m.senderId === user.id && m.clientMessageId === clientMessageId && m.id !== tempId)) {
        return true;
      }
      set({
        messagesByConv: {
          ...state.messagesByConv,
          [conversationId]: current.map((m) => m.id === tempId ? { ...m, status: "failed" } : m),
        },
      });
      // Restore only the draft this send consumed. A later change, including
      // the user intentionally clearing the next draft, always wins.
      if (consumed && revision === draftRevisions.get(conversationId) && !get().drafts[conversationId]) {
        updateDraft(conversationId, { ...consumed, retryClientMessageId: clientMessageId });
      }
      useNavStore.getState().showToast("消息未发出，可在消息下方重试", "danger");
      return false;
    } finally {
      releaseWrite();
    }
  };

  return {
    sessionEpoch: 0,
    cacheOwner: "",
    authStatus: "checking",
    connectionStatus: "connected",
    statusError: null,
    pendingInviteCode: "",
    currentUser: null,
    boundEmail: "",
    systemAnnouncement: null,
    dismissedAnnouncementKey: null,
    quotaUsedBytes: 0,
    quotaLimitBytes: 512 * 1024 * 1024,

    conversations: {},
    conversationOrder: [],
    pinnedConversationIds: [],
    userPreferences: {},
    collapsePrefs: loadLocalCollapsePrefs(),
    messageCollapseOverrides: {},
    messagesByConv: {},
    hasMoreBeforeByConv: {},
    activeIncomingIds: [],
    failedHistoryRefreshId: null,
    loadingOlderByConv: {},
    cardRevisions: {},
    readingConversationId: null,
    members: {},
    threadsByRootId: {},
    recalledMessageIds: new Map<string, string>(),

    drafts: {},
    editingMessageId: null,
    highlightedMessageId: null,
    historyTarget: null,
    historyGapsByConv: {},
    typingByConv: {},
    recalledDrafts: {},

    ...createPrivateRoom(set, get),

    setPendingInviteCode: (pendingInviteCode) => set({ pendingInviteCode }),

    retryWorkspaceConnection: () => {
      if (get().authStatus !== "authenticated" || get().connectionStatus !== "offline") return;
      lastResumeSyncAt = Date.now();
      snapshotRetries = 0;
      set({ connectionStatus: "reconnecting", statusError: null });
      void get().bootstrapWorkspace();
    },

    resetForServerChange: () => {
      bootstrapVersion++;
      resetSession("unauthenticated");
    },

    bootstrapWorkspace: async () => {
      const version = ++bootstrapVersion;
      if (snapshotRetryTimer !== undefined) clearTimeout(snapshotRetryTimer);
      snapshotRetryTimer = undefined;
      const snap = nativeBridge.getSessionSnapshot();
      const existing = get();
      if (expiredRoom && expiredRoom.epoch !== existing.p2pEpoch) expiredRoom = undefined;
      if (expiredRoom && expiredRoom.origin !== snap.apiOrigin) resetSession("checking");
      if (nativeBridge.isNativeAndroid() && !snap.authenticated) {
        // The vault forgets its login identifier on expiry, even when the API origin did not change.
        const previousLogin = { ...snap, cacheSessionId: existing.cacheSessionId };
        if (existing.currentUser && existing.cacheOwner &&
            existing.cacheOwner !== workspaceCacheOwner(previousLogin, existing.currentUser.id)) {
          resetSession("unauthenticated");
        } else endWorkspace();
        return;
      }
      if (existing.currentUser && existing.cacheOwner &&
          existing.cacheOwner !== workspaceCacheOwner(snap, existing.currentUser.id)) {
        resetSession("checking");
      }
      if (get().authStatus === "checking" && !get().currentUser) {
        const cached = loadInitialShellHydration(snap);
        if (cached) {
          const cacheOwner = workspaceCacheOwner(snap, cached.currentUser.id);
          set({
            ...cached,
            authStatus: "authenticated",
            connectionStatus: "reconnecting",
            sessionEpoch: get().sessionEpoch + 1,
            cacheOwner,
            cacheSessionId: snap.cacheSessionId,
            drafts: knownConversations(loadCachedDrafts(cacheOwner), cached.conversations),
            messagesByConv: knownConversations(loadCachedMessages(cacheOwner), cached.conversations),
            messageCollapseOverrides: loadMsgCollapseOverrides(cacheOwner),
          });
        }
      }
      const pinBaseline = pinWrites.capture();
      const baseline = get().messagesByConv;
      const wasUnauthenticated = get().authStatus !== "authenticated";
      const stillCurrent = () => {
        if (version !== bootstrapVersion) return false;
        const latest = nativeBridge.getSessionSnapshot();
        if (latest.apiOrigin === snap.apiOrigin && latest.cacheSessionId === snap.cacheSessionId &&
            latest.authenticated === snap.authenticated) return true;
        if (latest.apiOrigin === snap.apiOrigin && !latest.authenticated) endWorkspace();
        else resetSession("unauthenticated");
        return false;
      };

      pendingBootstrap = version;
      try {
        const raw = await mobileApi.getBootstrap();
        if (!stillCurrent()) return;
        const parsed = parseBootstrapPayload(raw);
        if (!parsed.workspaceEnabled || !parsed.currentUser) {
          endWorkspace(!parsed.workspaceEnabled ? "当前服务尚未启用共享空间" : null);
          return;
        }
        const cacheOwner = workspaceCacheOwner(snap, parsed.currentUser.id);
        if ((get().currentUser && get().currentUser?.id !== parsed.currentUser.id) ||
            (expiredRoom && expiredRoom.epoch === get().p2pEpoch && expiredRoom.userId !== parsed.currentUser.id)) {
          resetSession("checking");
        }
        expiredRoom = undefined;

        const hasSaved = Object.values(parsed.conversations).some((c) => c.kind === "saved");
        if (!hasSaved) {
          try {
            const savedRes = await mobileApi.ensureSavedConversation();
            if (savedRes.conversationId && !parsed.conversations[savedRes.conversationId]) {
              parsed.conversations[savedRes.conversationId] = {
                id: savedRes.conversationId,
                kind: "saved",
                title: "我的收藏",
                unreadCount: 0,
                mentionCount: 0,
                pinnedMessageIds: [],
                memberIds: [parsed.currentUser.id],
              };
              parsed.conversationOrder.unshift(savedRes.conversationId);
              parsed.messagesByConv[savedRes.conversationId] = [];
            }
          } catch {
            // non-fatal
          }
        }

        if (version !== bootstrapVersion) return;
        let userPreferences = parsed.userPreferences;
        let pinnedConversationIds = parsed.pinnedConversationIds;
        const hasEmbeddedPreferences = Boolean(
          raw && typeof raw === "object" && "preferences" in raw
        );
        if (!hasEmbeddedPreferences && Object.keys(userPreferences).length === 0) {
          try {
            const prefRes = await mobileApi.getPreferences();
            if (prefRes.preferences) {
              userPreferences = prefRes.preferences;
              if (Array.isArray(prefRes.preferences.pinnedConversationIds)) {
                pinnedConversationIds = prefRes.preferences.pinnedConversationIds
                  .map(String)
                  .filter(Boolean);
              }
            }
          } catch {
            // non-fatal
          }
        }

        if (!stillCurrent()) return;
        const prevState = get();
        const sameUser = prevState.currentUser?.id === parsed.currentUser.id;
        if (sameUser && parsed.eventCursor < realtime.deliveredSeq) {
          // This response predates an applied event. Pruning now could erase its
          // new chat and draft. Pause delivery before taking a fresh snapshot,
          // so even a busy chat needs only one replacement request.
          realtime.stop();
          return recoverSnapshot();
        }
        if (!sameUser) useEmoteStore.getState().clearCache();
        const previousDrafts = sameUser ? prevState.drafts : loadCachedDrafts(cacheOwner);
        const drafts = knownConversations(previousDrafts, parsed.conversations);
        const prevMessages = prevState.messagesByConv;
        const mergedMessages: Record<string, V1Message[]> = {};
        const historyGapsByConv: WorkspaceState["historyGapsByConv"] = {};
        const mergedConversations: Record<string, V1Conversation> = {};

        for (const cid of Object.keys(parsed.conversations)) {
          const incomingConv = parsed.conversations[cid];
          const prevConv = sameUser ? prevState.conversations[cid] : undefined;
          const prevSeq = prevConv?.lastReadSeq;
          const incSeq = incomingConv.lastReadSeq;
          const keepLocalRead =
            Boolean(prevConv) &&
            (pendingReads.has(cid) ||
              (prevSeq !== undefined && (incSeq === undefined || prevSeq > incSeq)));
          mergedConversations[cid] = keepLocalRead && prevConv
            ? {
                ...incomingConv,
                unreadCount: prevConv.unreadCount,
                mentionCount: prevConv.mentionCount,
                firstUnreadMessageId: prevConv.firstUnreadMessageId,
                lastReadMessageId: prevConv.lastReadMessageId,
                lastReadAt: prevConv.lastReadAt,
                lastReadSeq: prevConv.lastReadSeq,
              }
            : incomingConv;
          const pendingLevel = sameUser && notificationWrites.get(cid)?.desired;
          if (pendingLevel) mergedConversations[cid] = { ...mergedConversations[cid], notificationLevel: pendingLevel };

          const inc = (parsed.messagesByConv[cid] || []).map((row) => redactRecalled(row, prevState.recalledMessageIds));
          mergedConversations[cid] = protectSummary(mergedConversations[cid], prevConv, inc, prevState.recalledMessageIds);
          const prevList = sameUser ? prevMessages[cid] || [] : [];
          const confirmed = new Set(inc.filter((m) => m.senderId === parsed.currentUser?.id && m.clientMessageId)
            .map((m) => m.clientMessageId));
          if (drafts[cid]?.retryClientMessageId && confirmed.has(drafts[cid].retryClientMessageId)) delete drafts[cid];
          if (prevConv?.lastMessageId?.startsWith("opt_") && prevList.some((message) =>
            message.id === prevConv.lastMessageId && message.status === "sending" && !confirmed.has(message.clientMessageId))) {
            mergedConversations[cid] = {
              ...mergedConversations[cid], lastMessageId: prevConv.lastMessageId, lastMessageText: prevConv.lastMessageText,
              lastMessageAt: prevConv.lastMessageAt, lastMessageSenderId: prevConv.lastMessageSenderId,
              lastMessageSenderName: prevConv.lastMessageSenderName, lastMessageRecalled: false,
            };
          }
          const history = reconcileSnapshot(
            prevList, prevState.historyGapsByConv[cid] || [], inc, sameUser ? baseline[cid] || [] : [],
          );
          mergedMessages[cid] = history.messages;
          if (history.gaps.length) historyGapsByConv[cid] = history.gaps;
        }

        ({ userPreferences, pinnedConversationIds } = pinWrites.reconcile(
          sameUser ? pinBaseline : undefined, mergedConversations, { userPreferences, pinnedConversationIds },
        ));
        pruneRemovedConversations(mergedConversations);
        for (const id of parsed.conversationOrder) revokedConversations.delete(id);
        set((prev) => ({
          sessionEpoch: sameUser ? prev.sessionEpoch : prev.sessionEpoch + 1,
          cacheOwner,
          cacheSessionId: snap.cacheSessionId,
          drafts,
          messageCollapseOverrides: sameUser ? prev.messageCollapseOverrides : loadMsgCollapseOverrides(cacheOwner),
          authStatus: "authenticated",
          connectionStatus: "reconnecting",
          statusError: null,
          currentUser: parsed.currentUser,
          boundEmail: parsed.boundEmail,
          systemAnnouncement: parsed.systemAnnouncement,
          dismissedAnnouncementKey: wasUnauthenticated ? null : prev.dismissedAnnouncementKey,
          quotaUsedBytes: parsed.quotaUsedBytes,
          quotaLimitBytes: parsed.quotaLimitBytes,
          members: parsed.members,
          conversations: mergedConversations,
          conversationOrder: parsed.conversationOrder,
          pinnedConversationIds,
          userPreferences,
          collapsePrefs: mergeRemoteCollapsePrefs(prev.collapsePrefs, userPreferences),
          messagesByConv: mergedMessages,
          historyGapsByConv,
        }));

        persistShell();
        if (Object.keys(drafts).length !== Object.keys(previousDrafts).length) {
          writeWorkspaceCache("drafts", cacheOwner, drafts);
        }

        useEmoteStore.getState().hydrateTabOrderFromPreferences(userPreferences.emoteTabOrder);
        void useEmoteStore.getState().refreshLibrary(true);
        resetSnapshotRetries();
        realtime.start(parsed.eventCursor);

        const target = pendingConversation;
        pendingConversation = undefined;
        if (target && target.origin === snap.apiOrigin && target.login === snap.cacheSessionId &&
            Object.hasOwn(parsed.conversations, target.id)) openVisibleConversation(target.id);

        // Prewarm member & conversation avatars into persistent native MediaDiskCache
        const avatarUrls: string[] = [];
        if (parsed.currentUser.avatarUrl) avatarUrls.push(parsed.currentUser.avatarUrl);
        for (const cid of parsed.conversationOrder.slice(0, 24)) {
          const av = parsed.conversations[cid]?.avatarUrl;
          if (av) avatarUrls.push(av);
        }
        for (const m of Object.values(parsed.members).slice(0, 32)) {
          if (m.avatarUrl) avatarUrls.push(m.avatarUrl);
        }
        if (avatarUrls.length > 0) {
          nativeBridge.prefetchMedia(avatarUrls);
        }

        // V1 returns summaries and a new event cursor, without a message page.
        // A populated cache can still be missing edits, recalls and arrivals.
        const active = useNavStore.getState().activeChatId;
        if (active && mergedConversations[active]) void get().loadConversationMessages(active, true);
        const prefetchIds = parsed.conversationOrder
          .filter((cid) => cid !== active && (mergedMessages[cid]?.length || 0) < 2)
          .slice(0, active ? 7 : 8);
        for (const cid of prefetchIds) void get().loadConversationMessages(cid);

        // Silent background update check once session is ready
        if (updateTimer) clearTimeout(updateTimer);
        updateTimer = setTimeout(() => {
          void useUpdateStore.getState().checkForUpdates(true);
        }, 1800);
      } catch (err) {
        if (!stillCurrent()) return;
        pendingConversation = undefined;
        if (err instanceof ApiClientError && err.status === 401) {
          endWorkspace();
          return;
        }
        // Keep a failed membership refresh on the same retry path as sync.required.
        // An old socket must not report recovery or advance past a missing room.
        if (needsSnapshot) realtime.stop();
        const retry = needsSnapshot && get().currentUser && snapshotRetries < 4;
        if (retry) {
          if (snapshotRetryTimer) clearTimeout(snapshotRetryTimer);
          snapshotRetryTimer = setTimeout(() => {
            snapshotRetryTimer = undefined;
            if (needsSnapshot) void get().bootstrapWorkspace();
          }, 1800 * 2 ** snapshotRetries);
          snapshotRetries += 1;
        }
        set({
          connectionStatus: retry ? "reconnecting" : "offline",
          statusError: err instanceof Error ? err.message : "连接服务失败",
          authStatus: get().currentUser ? "authenticated" : "unauthenticated",
        });
      } finally {
        if (pendingBootstrap === version) pendingBootstrap = undefined;
      }
    },

    logout: async () => {
      bootstrapVersion++;
      resetSession("unauthenticated");
      nativeBridge.logout();
    },

    setConversationReading: (conversationId, reading) => set((state) => ({
      readingConversationId: reading ? conversationId : state.readingConversationId === conversationId ? null : state.readingConversationId,
    })),

    loadConversationMessages: (conversationId, refresh = false) => {
      const initial = get();
      const pending = historyRequests.get(conversationId);
      if (!refresh && pending?.epoch === initial.sessionEpoch) return pending.request;
      const baseline = initial.messagesByConv[conversationId] || [];
      // Keep an already mounted chat waiting on the replacement page, even
      // when the old transport has not returned yet.
      let settle!: (result: boolean | Promise<boolean>) => void;
      const request = new Promise<boolean>((resolve) => { settle = resolve; });
      historyRequests.set(conversationId, { epoch: initial.sessionEpoch, request, settle });
      if (pending) pending.settle(pending.epoch === initial.sessionEpoch ? request : false);
      void mobileApi.listMessages(conversationId, 90).then((res) => {
        const snap = get();
        if (snap.sessionEpoch !== initial.sessionEpoch || historyRequests.get(conversationId)?.request !== request ||
          !snap.conversations[conversationId] || !Array.isArray(res.messages)) return false;
        const { messages: mapped } = mapHistory(snap, conversationId, res.messages);
        const local = snap.messagesByConv[conversationId] || [];
        const keep = refresh || (snap.historyTarget?.conversationId === conversationId && snap.historyTarget.state !== "failed");
        const { messages, gaps } = reconcileSnapshot(
          local, snap.historyGapsByConv[conversationId] || [], mapped, baseline, keep ? "reading" : "latest",
        );
        set({
          messagesByConv: { ...snap.messagesByConv, [conversationId]: messages },
          historyGapsByConv: { ...snap.historyGapsByConv, [conversationId]: gaps },
          hasMoreBeforeByConv: keep && messages[0] && messages[0].id !== mapped[0]?.id && messages[0].id === local[0]?.id
            ? snap.hasMoreBeforeByConv
            : { ...snap.hasMoreBeforeByConv, [conversationId]: mapped.length >= 90 },
        });
        return true;
      }).catch(() => false).then((ok) => {
        if (historyRequests.get(conversationId)?.request === request) {
          historyRequests.delete(conversationId);
          if (useNavStore.getState().activeChatId === conversationId && get().sessionEpoch === initial.sessionEpoch) {
            set({ failedHistoryRefreshId: !ok && refresh ? conversationId : null });
          }
        }
        settle(ok);
      });
      return request;
    },

    loadOlderMessages: async (conversationId) => {
      const initial = get();
      const existing = initial.messagesByConv[conversationId] || [];
      const oldest = existing.find((m) => m.status !== "sending" && m.status !== "failed");
      if (!oldest || initial.loadingOlderByConv[conversationId] ||
        initial.hasMoreBeforeByConv[conversationId] === false) return 0;
      set({ loadingOlderByConv: { ...initial.loadingOlderByConv, [conversationId]: true } });
      try {
        const res = await mobileApi.listMessages(conversationId, { before: oldest.id, limit: 60 });
        const snap = get();
        const current = snap.messagesByConv[conversationId] || [];
        if (snap.sessionEpoch !== initial.sessionEpoch || !snap.conversations[conversationId] ||
          !Array.isArray(res.messages) || current.find((m) => m.status !== "sending" && m.status !== "failed")?.id !== oldest.id) return 0;
        const page = mapHistory(snap, conversationId, res.messages);
        const ids = new Set(current.map((m) => m.id));
        const older = page.messages.filter((m) => !ids.has(m.id));
        set({
          messagesByConv: { ...snap.messagesByConv, [conversationId]: [...older, ...current] },
          hasMoreBeforeByConv: { ...snap.hasMoreBeforeByConv, [conversationId]: page.messages.length >= 60 },
        });
        return older.length;
      } catch {
        return 0;
      } finally {
        if (initial.sessionEpoch === get().sessionEpoch) {
          set((s) => ({ loadingOlderByConv: { ...s.loadingOlderByConv, [conversationId]: false } }));
        }
      }
    },

    loadHistoryGap: (conversationId, after) => readHistoryWindow(conversationId, { after }),

    markRead: (conversationId, options) => {
      if (!options?.explicit && !canReadConversation(conversationId)) return;
      const conv = get().conversations[conversationId];
      if (!conv || (!options?.explicit && conv.unreadCount === 0 && conv.mentionCount === 0)) return;
      const messageId = options?.explicit ? undefined : options?.messageId || latestReadAnchorId(get().messagesByConv[conversationId] || []);
      if (!options?.explicit && !messageId) return;
      const pending = pendingReads.get(conversationId);
      if (pending) { if (messageId && messageId !== pending.messageId) pending.queuedMessageId = messageId; return; }
      const attempt: { messageId?: string; queuedMessageId?: string; arrived: Set<string> } = { messageId, arrived: new Set() };
      const actorId = get().currentUser?.id;
      pendingReads.set(conversationId, attempt);
      void mobileApi.markConversationRead(conversationId, messageId).then((response) => {
        if (get().currentUser?.id !== actorId || pendingReads.get(conversationId) !== attempt) return;
        confirmRead(conversationId, response, conv);
        if (get().conversations[conversationId]?.unreadCount === 0) nativeBridge.clearConversationNotification(conversationId);
      }).catch(() => {
        // A failed write must leave the authoritative unread projection intact.
      }).finally(() => {
        if (pendingReads.get(conversationId) !== attempt) return;
        pendingReads.delete(conversationId);
        if (attempt.queuedMessageId && canReadConversation(conversationId)) {
          get().markRead(conversationId, { messageId: attempt.queuedMessageId });
        }
      });
    },

    setDraft: (conversationId, text, replyToMessageId, mentions) => {
      const previous = get().drafts[conversationId];
      const reply = replyToMessageId ?? previous?.replyToMessageId;
      updateDraft(conversationId, text || reply ? {
        text, replyToMessageId: reply || undefined,
        mentions: mentions ?? (previous?.text === text ? previous.mentions : undefined),
      } : undefined);
    },

    setEditingMessageId: (editingMessageId) => set({ editingMessageId }),

    jumpToMessage: (conversationId, messageId) => {
      const state = get();
      if (!state.conversations[conversationId] || !messageId) return;
      useNavStore.getState().openChat(conversationId);
      const local = get().messagesByConv[conversationId]?.find((m) => m.id === messageId);
      const target: HistoryTarget = {
        conversationId,
        messageId,
        state: local?.hiddenByCurrentUser ? "failed" : local ? "located" : "loading",
      };
      set({ historyTarget: target, highlightedMessageId: target.state === "failed" ? null : messageId });
      if (target.state !== "loading") return;
      void readHistoryWindow(conversationId, { target }).then((found) => {
        if (!found && get().historyTarget === target) {
          set({ historyTarget: { ...target, state: "failed" }, highlightedMessageId: null });
        }
      });
    },

    clearHighlightedMessage: () => set({ highlightedMessageId: null }),
    dismissHistoryTarget: () => set({ historyTarget: null, highlightedMessageId: null }),

    sendWorkspaceMessage: async (conversationId, text, replyToId, attachments, contentBlocks, expectedDraft) => {
      const { currentUser, conversations, members, drafts } = get();
      if (!currentUser) return false;
      const trimmed = text.trim();
      const draft = drafts[conversationId];
      const matches = draft?.text.trim() === trimmed && (draft.replyToMessageId || "") === (replyToId || "") &&
        (expectedDraft === undefined || expectedDraft === draft);
      if (matches && draft.retryClientMessageId && !attachments?.length) {
        const failed = get().messagesByConv[conversationId]?.find((m) =>
          m.clientMessageId === draft.retryClientMessageId && m.senderId === currentUser.id);
        if (failed && !failed.attachments?.length) return get().retryFailedMessage(conversationId, failed.id);
      }
      const blocks: Array<Record<string, unknown>> = contentBlocks ?? (trimmed
        ? buildTextAndMentionBlocks(trimmed, conversations[conversationId], members, currentUser.id)
        : []);
      return sendContent(conversationId, {
        text: trimmed, replyToId, attachments: attachments?.length ? attachments : undefined,
        expectedDraft: matches ? draft : null,
        blocks: blocks.map((block) => block.type === "mention"
          ? { type: "mention", userId: String(block.userId), label: String(block.label) }
          : { type: "text", text: String(block.text || "") }),
      });
    },

    sendCustomSticker: async (conversationId, customEmoteId, replyToId) => {
      const cleaned = customEmoteId.trim();
      if (!cleaned) return false;
      const shortcode = cleaned.startsWith("custom:") ? cleaned : "custom:" + cleaned;
      return sendContent(conversationId, { text: "[表情]", blocks: [{ type: "emoji", shortcode }], replyToId });
    },

    sendStickerPackShare: async (conversationId, share) => {
      if (!share?.id) return false;
      return sendContent(conversationId, {
        text: "[表情包] " + share.name,
        blocks: [{ type: "emote_collection", shareId: share.id, share }],
      });
    },

    retryFailedMessage: async (conversationId, messageId) => {
      const state = get();
      const retry = state.messagesByConv[conversationId]?.find((m) => m.id === messageId);
      if (!retry?.clientMessageId || retry.id !== "opt_" + retry.clientMessageId || retry.status !== "failed" ||
        retry.senderId !== state.currentUser?.id || retry.recalledAt) return false;
      const draft = state.drafts[conversationId];
      return sendContent(conversationId, {
        retry, text: retry.attachments?.length && !retry.blocks?.length ? "" : retry.plainText,
        blocks: retry.blocks || [], replyToId: retry.replyToId, attachments: retry.attachments,
        expectedDraft: draft?.retryClientMessageId === retry.clientMessageId ? draft : null,
      });
    },

    editWorkspaceMessage: async (conversationId, messageId, newText, edit) => {
      const trimmed = newText.trim();
      const { currentUser, sessionEpoch, messagesByConv } = get();
      const before = messagesByConv[conversationId]?.find((m) => m.id === messageId);
      if (!trimmed || !before || before.recalledAt || before.senderId !== currentUser?.id) return false;
      const original = edit?.original ?? before;
      if (original.id !== messageId || original.conversationId !== conversationId) return false;
      const source = messageComposerSource(original);
      const mentions = edit?.mentions ?? reconcileComposerMentions(source.text, newText, source.mentions);
      const blocks = composerBlocks(newText, mentions);
      const expectedEditedAt = original.editedAt || "";
      const conflict = () => {
        useNavStore.getState().showToast("原消息已更新，你的修改已保留，请核对原文", "warning");
        return false;
      };
      // An edit may remove an original recipient. It may not add or substitute one.
      let index = 0;
      for (const block of blocks) {
        if (block.type !== "mention") continue;
        while (index < source.mentions.length && (source.mentions[index].userId !== block.userId ||
          source.mentions[index].label !== block.label)) index++;
        if (index === source.mentions.length) {
          useNavStore.getState().showToast("原文中的提及对象已变化，请删除对应提及后再保存", "warning");
          return false;
        }
        index++;
      }
      if (mentions.some((m) => m.unconfirmedBroadcast) || addsReservedBroadcast(original, blocks)) {
        useNavStore.getState().showToast(broadcastWarning, "warning");
        return false;
      }
      const submitted = messageComposerSource({ plainText: trimmed, blocks });
      if (editSourceChanged(original, before)) return matchesEditBody(before, submitted) || conflict();
      const release = beginMobileWrite();
      let receipt: Awaited<ReturnType<typeof mobileApi.editMessage>>;
      try {
        receipt = await mobileApi.editMessage(messageId, trimmed, {
          expectedEditedAt, ...(source.mentions.length ? { blocks } : {}),
        });
        if (receipt.ok !== true || (receipt.editedAt !== undefined && !editVersion(receipt.editedAt))) {
          throw new Error("Invalid edit receipt");
        }
      } catch (error) {
        if (sessionEpoch !== get().sessionEpoch) return false;
        if (error instanceof ApiClientError && error.status === 409 && error.code === "v1.message_changed") {
          // Fetch only the conflicted row. Never change the user's scroll position or read marker.
          const current = () => get().messagesByConv[conversationId]?.find((m) => m.id === messageId);
          const latest = current();
          if (!latest || latest.recalledAt) return false;
          if (!editSourceChanged(original, latest)) {
            const page = await mobileApi.listMessages(conversationId, { around: messageId, limit: 3 }).catch(() => null);
            if (sessionEpoch !== get().sessionEpoch || !current()) return false;
            const row = page?.messages?.find((m) => m.id === messageId);
            if (row && (!row.conversationId || row.conversationId === conversationId) &&
                (row.recalledAt || (typeof row.editedAt === "string" && compareEditVersions(row.editedAt, expectedEditedAt) > 0))) {
              get().applyRealtimeEvent({ type: "message.edited", payload: { conversationId, message: row } });
            }
          }
          const refreshed = current();
          if (!refreshed || refreshed.recalledAt) return false;
          if (editSourceChanged(original, refreshed)) return conflict();
          useNavStore.getState().showToast("未能获取最新原文，修改已保留，请稍后重试", "warning");
          return false;
        }
        useNavStore.getState().showToast("未能保存修改，内容已保留", "danger");
        return false;
      } finally {
        release();
      }
      if (sessionEpoch !== get().sessionEpoch) return false;
      const list = get().messagesByConv[conversationId] || [];
      const current = list.find((m) => m.id === messageId);
      if (!current || current.recalledAt) return false;
      // A socket echo can beat HTTP. Only a strictly newer receipt can supersede it.
      const order = compareEditVersions(receipt.editedAt, current.editedAt);
      // A matching version proves a preview-only echo belongs to this write. Keep its Markdown source.
      const samePreview = receipt.editedAt && order === 0 && !current.blocks && receipt.plainText === current.plainText;
      if ((receipt.editedAt && order < 0) || (!samePreview && order <= 0 && editSourceChanged(original, current))) {
        return matchesEditBody(current, submitted) || conflict();
      }
      const conversation = get().conversations[conversationId];
      const preview = typeof receipt.plainText === "string" && receipt.plainText.trim() ? receipt.plainText : trimmed;
      const edited: V1Message = {
        ...current, plainText: preview, blocks,
        // Legacy acknowledgements have no revision. Never send a local clock value as a precondition.
        editedAt: receipt.editedAt || current.editedAt,
      };
      set((state) => ({
        messagesByConv: { ...state.messagesByConv, [conversationId]: list.map((m) => m.id === messageId ? edited : m) },
        ...(conversation && isSummaryMessage(conversation, list, messageId) ? {
          conversations: { ...state.conversations, [conversationId]: { ...conversation, lastMessageText: preview } },
        } : {}),
      }));
      return true;
    },

    recallWorkspaceMessage: async (conversationId, messageId) => {
      const { currentUser, sessionEpoch, messagesByConv } = get();
      const existing = messagesByConv[conversationId]?.find((m) => m.id === messageId);
      if (!existing || existing.recalledAt || existing.senderId !== currentUser?.id) return;
      try {
        await mobileApi.recallMessage(messageId);
      } catch {
        if (sessionEpoch === get().sessionEpoch) useNavStore.getState().showToast("撤回失败，请稍后重试", "danger");
        return;
      }
      if (sessionEpoch !== get().sessionEpoch) return;
      if (!get().conversations[conversationId]) return;
      applyMessageRecall(messageId, conversationId, new Date().toISOString(), { authorId: existing.senderId });
      if (canEditMessageBody(existing)) set((state) => ({
        recalledDrafts: {
          ...state.recalledDrafts, [messageId]: { ...recalledComposerSource(existing), replyToId: existing.replyToId },
        },
      }));
    },

    restoreRecalledDraft: (conversationId, messageId) => {
      const saved = get().recalledDrafts[messageId];
      if (!saved) return;
      if (get().drafts[conversationId]) {
        useNavStore.getState().showToast("请先处理输入框中的草稿", "warning");
        return;
      }
      get().setDraft(conversationId, saved.text, saved.replyToId || "", saved.mentions);
    },

    toggleReaction: async (conversationId, messageId, emoji) => {
      const epoch = get().sessionEpoch;
      const key = normalizeReactionEmoteKey(emoji);
      if (!key) return;
      nativeBridge.haptic("light");
      const myUserId = get().currentUser?.id;
      const targetMsg = (get().messagesByConv[conversationId] || []).find((m) => m.id === messageId);
      const prevReactions = targetMsg ? { ...targetMsg.reactions } : null;

      set((s) => ({
        messagesByConv: {
          ...s.messagesByConv,
          [conversationId]: (s.messagesByConv[conversationId] || []).map((m) => {
            if (m.id !== messageId) return m;
            const cur = m.reactions[key];
            const nextReactions = { ...m.reactions };
            const prevUsers = Array.isArray(cur?.users) ? cur.users : [];
            if (cur?.reactedByMe) {
              const nextUsers = myUserId ? prevUsers.filter((id) => id !== myUserId) : prevUsers;
              if (cur.count <= 1) delete nextReactions[key];
              else
                nextReactions[key] = {
                  count: cur.count - 1,
                  reactedByMe: false,
                  ...(nextUsers.length > 0 ? { users: nextUsers } : {}),
                };
            } else {
              const nextUsers =
                myUserId && !prevUsers.includes(myUserId) ? [...prevUsers, myUserId] : prevUsers;
              nextReactions[key] = {
                count: (cur?.count || 0) + 1,
                reactedByMe: true,
                ...(nextUsers.length > 0 ? { users: nextUsers } : {}),
              };
            }
            return { ...m, reactions: nextReactions };
          }),
        },
      }));
      try {
        await mobileApi.reactToMessage(messageId, key);
      } catch {
        if (epoch !== get().sessionEpoch || !get().conversations[conversationId]) return;
        if (prevReactions) {
          set((s) => ({
            messagesByConv: {
              ...s.messagesByConv,
              [conversationId]: (s.messagesByConv[conversationId] || []).map((m) =>
                m.id === messageId ? { ...m, reactions: prevReactions } : m
              ),
            },
          }));
        }
      }
    },

    togglePinMessage: pinWrites.togglePinMessage,
    togglePinConversation: pinWrites.togglePinConversation,

    setConversationNotificationLevel: async (conversationId, level) => {
      const { sessionEpoch, conversations } = get();
      const room = conversations[conversationId];
      if (!room) return false;
      const ticket = {};
      const active = notificationWrites.get(conversationId);
      const write = active ?? {
        confirmed: room.notificationLevel ?? "all", submitted: level, desired: level,
        acknowledged: false, latest: ticket, done: Promise.resolve(),
      };
      write.latest = ticket;
      write.desired = level;
      notificationWrites.set(conversationId, write);
      const current = () => get().sessionEpoch === sessionEpoch && notificationWrites.get(conversationId) === write;
      showNotificationLevel(conversationId, level);
      // One writer per conversation. A device confirmation can arrive before HTTP completes.
      if (!active) write.done = (async () => {
        while (current()) {
          write.submitted = write.desired;
          write.acknowledged = false;
          try {
            await mobileApi.updateConversationNotification(conversationId, write.submitted);
          } catch (error) {
            if (!current()) return;
            if (!write.acknowledged) {
              if (write.submitted !== write.desired) continue;
              notificationWrites.delete(conversationId);
              showNotificationLevel(conversationId, write.confirmed);
              throw error;
            }
          }
          if (!current()) return;
          write.confirmed = write.submitted;
          schedulePersistShellCache();
          if (write.submitted === write.desired) notificationWrites.delete(conversationId);
        }
      })();
      try {
        await write.done;
      } catch (err) {
        if (get().sessionEpoch !== sessionEpoch || write.latest !== ticket) return false;
        throw err;
      }
      return get().sessionEpoch === sessionEpoch && write.latest === ticket &&
        write.confirmed === level && get().conversations[conversationId]?.notificationLevel === level;
    },

    setMemberRemark: async (userId, remark) => {
      const epoch = get().sessionEpoch;
      const clean = remark.trim();
      await mobileApi.setMemberRemark(userId, clean);
      if (epoch !== get().sessionEpoch) return;
      set((s) => {
        const prevUser = s.members[userId];
        if (!prevUser) return s;
        const baseName = prevUser.rawDisplayName || prevUser.displayName;
        const nextDisplayName = clean || baseName;
        const updatedUser: V1User = {
          ...prevUser,
          displayName: nextDisplayName,
          rawDisplayName: baseName,
          remark: clean || undefined,
        };
        const nextConvs = { ...s.conversations };
        for (const [cid, conv] of Object.entries(nextConvs)) {
          let changed = false;
          let nextTitle = conv.title;
          let nextLastSenderName = conv.lastMessageSenderName;
          if (conv.kind === "direct" && conv.memberIds.includes(userId)) {
            nextTitle = nextDisplayName;
            changed = true;
          }
          if (conv.lastMessageSenderId === userId) {
            nextLastSenderName = nextDisplayName;
            changed = true;
          }
          if (changed) {
            nextConvs[cid] = {
              ...conv,
              title: nextTitle,
              lastMessageSenderName: nextLastSenderName,
            };
          }
        }
        return {
          members: {
            ...s.members,
            [userId]: updatedUser,
          },
          conversations: nextConvs,
        };
      });
    },

    updateCollapsePreferences: async (patch) => {
      const next: CollapsePreferences = {
        ...get().collapsePrefs,
        ...patch,
      };
      saveLocalCollapsePrefs(next);
      set({ collapsePrefs: next });
      if (!next.localOnly) {
        await get().updateUserPreferences({
          collapseImages: next.collapseImages,
          collapseStickers: next.collapseStickers,
          collapseLongMessages: next.collapseLongMessages,
          autoCollapse: {
            collapseImages: next.collapseImages,
            collapseStickers: next.collapseStickers,
            collapseLongMessages: next.collapseLongMessages,
          },
        });
      }
    },

    setLocalMessageCollapsed: (messageId, collapsed) => {
      if (!messageId) return;
      set((s) => {
        const next = { ...s.messageCollapseOverrides };
        if (collapsed === null) {
          delete next[messageId];
        } else {
          next[messageId] = collapsed;
        }
        saveMsgCollapseOverrides(s.cacheOwner, next);
        return { messageCollapseOverrides: next };
      });
    },

    updateUserPreferences: pinWrites.updateUserPreferences,

    startDirectChatWithUser: async (userId) => {
      const existing = Object.values(get().conversations).find(
        (c) => c.kind === "direct" && c.memberIds.includes(userId)
      );
      if (existing) {
        useNavStore.getState().setActiveTab("chats");
        useNavStore.getState().openChat(existing.id);
        return existing.id;
      }
      const epoch = get().sessionEpoch;
      const res = await mobileApi.createDirectConversation(userId);
      if (epoch !== get().sessionEpoch) return null;
      const c = (res.conversation || res) as Record<string, unknown>;
      const cid = String(c.id || "");
      if (cid) {
        await get().bootstrapWorkspace();
        if (epoch !== get().sessionEpoch || !get().conversations[cid]) return null;
        useNavStore.getState().setActiveTab("chats");
        useNavStore.getState().openChat(cid);
        return cid;
      }
      return null;
    },

    createGroup: async (title, memberIds, avatar) => {
      const epoch = get().sessionEpoch;
      const res = await mobileApi.createGroupConversation(title.trim(), memberIds, avatar);
      if (epoch !== get().sessionEpoch) return null;
      const c = (res.conversation || res) as Record<string, unknown>;
      const cid = String(c.id || "");
      await get().bootstrapWorkspace();
      if (epoch !== get().sessionEpoch || !get().conversations[cid]) return null;
      if (cid) {
        useNavStore.getState().setActiveTab("chats");
        useNavStore.getState().openChat(cid);
        return cid;
      }
      return null;
    },

    updateGroupProfile: async (conversationId, patch) => {
      const epoch = get().sessionEpoch;
      await mobileApi.updateGroupConversation(conversationId, patch);
      if (epoch !== get().sessionEpoch) return;
      set((s) => {
        const prev = s.conversations[conversationId];
        if (!prev) return s;
        return {
          conversations: {
            ...s.conversations,
            [conversationId]: {
              ...prev,
              ...(patch.title ? { title: patch.title } : {}),
              ...(patch.avatar !== undefined
                ? { avatarEmoji: patch.avatar || undefined, avatarUrl: undefined }
                : {}),
            },
          },
        };
      });
    },

    inviteGroupMembers: async (conversationId, userIds) => {
      const epoch = get().sessionEpoch;
      await mobileApi.addGroupMembers(conversationId, userIds);
      if (epoch !== get().sessionEpoch) return;
      await get().bootstrapWorkspace();
    },

    removeGroupMember: async (conversationId, userId) => {
      const epoch = get().sessionEpoch;
      await mobileApi.removeGroupMember(conversationId, userId);
      if (epoch !== get().sessionEpoch) return;
      set((s) => {
        const prev = s.conversations[conversationId];
        if (!prev) return s;
        return {
          conversations: {
            ...s.conversations,
            [conversationId]: {
              ...prev,
              memberIds: prev.memberIds.filter((id) => id !== userId),
            },
          },
        };
      });
    },

    leaveGroup: async (conversationId) => {
      const epoch = get().sessionEpoch;
      await mobileApi.leaveGroupConversation(conversationId);
      if (epoch !== get().sessionEpoch) return;
      removeConversation(conversationId);
    },

    forwardMessage: async (messageIds, targetConversationId) => {
      const epoch = get().sessionEpoch;
      await mobileApi.forwardMessages(messageIds, targetConversationId);
      if (epoch !== get().sessionEpoch) return;
    },

    loadThread: async (rootMessageId, signal, conversationId) => {
      const initial = get();
      if (initial.recalledMessageIds.has(rootMessageId)) return;
      const baseline = initial.threadsByRootId[rootMessageId]?.replies || [];
      const view = await mobileApi.getThread(rootMessageId);
      const state = get();
      if (signal?.aborted || state.sessionEpoch !== initial.sessionEpoch || state.recalledMessageIds.has(rootMessageId)) return;
      if (view.rootMessageId !== rootMessageId || !Array.isArray(view.replies) ||
        (conversationId && !state.conversations[conversationId]) ||
        view.replies.some((r) => r.threadRootId !== rootMessageId || !state.conversations[r.conversationId] ||
          (conversationId && r.conversationId !== conversationId))) {
        throw new Error("话题已不可用");
      }
      // A send can finish between reading the thread and receiving its response.
      const seen = new Set([...baseline, ...view.replies].map((r) => r.id));
      const pending = state.threadsByRootId[rootMessageId]?.replies.filter((r) => !seen.has(r.id)) || [];
      const received = pending.length ? [...view.replies, ...pending] : view.replies;
      const replies = received.filter((reply) => !state.recalledMessageIds.has(reply.id));
      set({ threadsByRootId: {
        ...state.threadsByRootId,
        [rootMessageId]: { ...view, replyCount: replies.length, replies },
      } });
    },

    sendThreadReply: async (rootMessageId, text, alsoSendToChannel) => {
      const initial = get();
      if (initial.recalledMessageIds.has(rootMessageId)) throw new Error("话题已不可用");
      const reply = await mobileApi.replyThread(rootMessageId, text.trim(), alsoSendToChannel);
      const state = get();
      if (state.sessionEpoch !== initial.sessionEpoch) return;
      if (sourceRecalled(state.recalledMessageIds, reply.id, rootMessageId)) return;
      if (!reply.id || reply.threadRootId !== rootMessageId || !state.conversations[reply.conversationId]) {
        throw new Error("话题已不可用");
      }
      const existing = state.threadsByRootId[rootMessageId];
      if (existing?.replies.some((item) => item.id === reply.id)) return;
      const replies = [...(existing?.replies || []), reply];
      const list = state.messagesByConv[reply.conversationId];
      const messages = list?.map((message) => {
        if (message.id !== rootMessageId || message.threadPreviewReplies?.some((item) => item.id === reply.id)) return message;
        return {
          ...message,
          threadReplyCount: Math.max((message.threadReplyCount || 0) + 1, replies.length),
          threadLastRepliedAt: reply.createdAt,
          threadPreviewReplies: [...(message.threadPreviewReplies || []), {
            id: reply.id, authorId: reply.authorId,
            authorName: state.members[reply.authorId]?.displayName || reply.authorName || "我",
            plainText: reply.plainText, createdAt: reply.createdAt,
          }].slice(-3),
        };
      });
      set({
        messagesByConv: messages ? { ...state.messagesByConv, [reply.conversationId]: messages } : state.messagesByConv,
        threadsByRootId: {
          ...state.threadsByRootId,
          [rootMessageId]: { ...existing, rootMessageId, replyCount: replies.length, replies },
        },
      });
    },

    triggerCardAction: async (cardId, actionId, payload, expectedRevision = 1) => {
      const epoch = get().sessionEpoch;
      nativeBridge.haptic("light");
      const res = await mobileApi.invokeCardAction(cardId, actionId, payload, expectedRevision);
      if (epoch !== get().sessionEpoch) return;
      const outcome = res.action;
      if (!outcome || typeof outcome !== "object" || !("ok" in outcome) || outcome.ok !== true) {
        throw new Error("卡片操作回执无效");
      }
      const resolved = await mobileApi.resolveCard(cardId);
      if (epoch !== get().sessionEpoch) return;
      const reference = Object.values(get().messagesByConv).flatMap((list) => list.flatMap((message) => message.cardReferences || []))
        .find((entry) => entry.cardId === cardId);
      const updatedCard = reference ? projectWorkspaceCard(reference, resolved.card) : undefined;
      if (updatedCard?.cardId) {
        set((s) => {
          const nextByConv: Record<string, V1Message[]> = {};
          for (const [cid, list] of Object.entries(s.messagesByConv)) {
            nextByConv[cid] = list.map((m) =>
              m.card?.cardId === updatedCard.cardId ? { ...m, card: updatedCard } : m
            );
          }
          return { messagesByConv: nextByConv };
        });
      }
    },

    applyRealtimeEvent: (eventObj) => {
      const evType = String(eventObj.type || "");
      const payload = (
        eventObj.payload && typeof eventObj.payload === "object" ? eventObj.payload : {}
      ) as Record<string, unknown>;

      const nestedRoom = payload.conversation && typeof payload.conversation === "object"
        ? payload.conversation as Record<string, unknown> : undefined;
      const changedId = String(payload.conversationId || eventObj.conversationId || nestedRoom?.id || "");
      if ((eventObj.conversationId && eventObj.conversationId !== changedId) ||
          (nestedRoom?.id && nestedRoom.id !== changedId)) return;
      const userId = String(payload.userId || eventObj.targetId || "");
      if (changedId && evType === "conversation.member_added" && userId === get().currentUser?.id &&
          (!get().conversations[changedId] || get().conversations[changedId].pendingMetadata)) {
        // Only a fresh membership snapshot may reopen a previously removed room.
        // An in-flight request can serve this join, but its failure must retry too.
        if (!needsSnapshot) {
          needsSnapshot = true;
          if (pendingBootstrap !== bootstrapVersion) void get().bootstrapWorkspace();
        }
        return;
      }
      if (changedId && revokedConversations.has(changedId)) return;
      if (evType === "conversation.created") {
        const state = get();
        const previous = state.conversations[changedId];
        if (!changedId || !state.currentUser || (previous && !previous.pendingMetadata)) return;
        const row = nestedRoom ? { ...payload, ...nestedRoom } : payload;
        const { members, conversation } = projectConversation(state, changedId, row, true);
        set({
          members,
          conversations: { ...state.conversations, [changedId]: conversation },
          conversationOrder: previous ? state.conversationOrder : [changedId, ...state.conversationOrder],
        });
        schedulePersistShellCache();
        return;
      }
      if (evType === "conversation.member_removed" || evType === "conversation.member_added") {
        const conv = get().conversations[changedId];
        if (!changedId || !userId) return;
        if (evType === "conversation.member_removed" && userId === get().currentUser?.id) {
          if (conv) removeConversation(changedId);
          else revokedConversations.add(changedId);
          return;
        }
        if (!conv) return;
        const ids = new Set(conv.memberIds);
        const added = evType === "conversation.member_added";
        if (added) ids.add(userId);
        else ids.delete(userId);
        set((s) => {
          const member = payload.member as Record<string, unknown> | undefined;
          let members = s.members;
          if (added && member && (member.id || member.userId) === userId) {
            members = { ...members };
            upsertRawMemberRecord(members, member);
          }
          return { members, conversations: {
            ...s.conversations, [changedId]: { ...conv, memberIds: [...ids] },
          } };
        });
        schedulePersistShellCache();
        return;
      }

      if (evType === "workspace.member_joined" || evType === "workspace.member_updated") {
        const m = (payload.member || payload) as Record<string, unknown>;
        const id = String(m.id || payload.userId || eventObj.targetId || "");
        if (!id) return;
        set((s) => {
          const nextMembers = { ...s.members };
          upsertRawMemberRecord(nextMembers, { ...m, id });
          const updated = nextMembers[id];
          return {
            members: nextMembers,
            currentUser:
              s.currentUser?.id === id && updated
                ? { ...s.currentUser, ...updated }
                : s.currentUser,
          };
        });
        return;
      }

      if (evType === "emote.library.updated") {
        void useEmoteStore.getState().refreshLibrary(false);
        return;
      }

      if (evType === "workspace.announcement_updated") {
        const nextAnn = parseRawSystemAnnouncement(payload.announcement ?? payload);
        set((s) => {
          if (!nextAnn || !nextAnn.enabled) {
            return { systemAnnouncement: null };
          }
          const prevAckedId = String(s.userPreferences?.ackAnnouncementId || "");
          const shouldShow =
            nextAnn.displayMode === "always" || !prevAckedId || prevAckedId !== nextAnn.id;
          return {
            systemAnnouncement: { ...nextAnn, shouldShow },
          };
        });
        return;
      }

      if (evType === "conversation.read") {
        const convId = String(payload.conversationId || eventObj.conversationId || "");
        const readerId = String(payload.userId || eventObj.actorId || "");
        const readAt = String(payload.readAt || payload.lastReadAt || eventObj.createdAt || "");
        if (!convId || !readerId) return;
        if (get().currentUser?.id === readerId) {
          confirmRead(convId, readAt ? { ...payload, readAt } : payload);
          return;
        }
        const readMs = Date.parse(readAt);
        if (!Number.isFinite(readMs)) return;

        set((s) => {
          const prevConv = s.conversations[convId];
          const prevPeerMs = prevConv?.peerLastReadAt ? Date.parse(prevConv.peerLastReadAt) : 0;
          const nextPeerLastReadAt =
            !Number.isFinite(prevPeerMs) || readMs > prevPeerMs
              ? readAt
              : prevConv?.peerLastReadAt;
          const nextMsgs = (s.messagesByConv[convId] || []).map((msg) =>
            s.currentUser?.id &&
            msg.senderId === s.currentUser.id &&
            msg.status === "sent" &&
            Date.parse(msg.createdAt) <= readMs
              ? { ...msg, status: "read" as const }
              : msg
          );
          return {
            messagesByConv: { ...s.messagesByConv, [convId]: nextMsgs },
            ...(prevConv
              ? {
                  conversations: {
                    ...s.conversations,
                    [convId]: { ...prevConv, peerLastReadAt: nextPeerLastReadAt },
                  },
                }
              : {}),
          };
        });
        return;
      }

      if (evType === "conversation.typing") {
        const convId = String(payload.conversationId || eventObj.conversationId || "");
        const typerId = String(payload.userId || eventObj.actorId || "");
        if (!convId || !typerId || typerId === get().currentUser?.id) return;
        const parsedExp = Date.parse(String(payload.expiresAt || ""));
        const expiresAt = Number.isFinite(parsedExp) ? parsedExp : Date.now() + 5000;
        const now = Date.now();
        if (expiresAt <= now) return;
        const kind: "human" | "bot" =
          payload.kind === "bot" || get().members[typerId]?.role === "bot" ? "bot" : "human";
        const state: "typing" | "thinking" = payload.state === "thinking" ? "thinking" : "typing";
        const displayName = String(
          payload.displayName ||
            get().members[typerId]?.displayName ||
            (kind === "bot" ? "机器人" : "对方")
        );
        set((s) => ({
          typingByConv: {
            ...s.typingByConv,
            [convId]: [
              ...(s.typingByConv[convId] || []).filter(
                (e) => e.expiresAt > now && e.userId !== typerId
              ),
              { userId: typerId, displayName, kind, state, expiresAt },
            ],
          },
        }));
        const timer = setTimeout(() => {
          typingTimers.delete(timer);
          const ts = Date.now();
          set((s) => {
            const cur = s.typingByConv[convId] || [];
            const next = cur.filter((e) => e.expiresAt > ts);
            if (next.length === cur.length) return s;
            const copy = { ...s.typingByConv };
            if (next.length === 0) delete copy[convId];
            else copy[convId] = next;
            return { typingByConv: copy };
          });
        }, Math.min(12000, Math.max(300, expiresAt - now + 100)));
        typingTimers.add(timer);
        return;
      }

      if (
        evType === "message.created" ||
        evType === "message.recalled" ||
        evType === "message.edited"
      ) {
        const rawMsg = (payload.message || {}) as Record<string, unknown>;
        const rawConversation = nestedRoom || {};
        const convId = String(rawMsg.conversationId || changedId);
        if (changedId && convId !== changedId) return;
        if (rawMsg.topicId || (convId && revokedConversations.has(convId))) return;
        if (evType === "message.recalled" || rawMsg.recalledAt) {
          const id = String(payload.messageId || eventObj.targetId || rawMsg.id || "");
          if (id) applyMessageRecall(id, convId, String(rawMsg.recalledAt || eventObj.createdAt || new Date().toISOString()),
            rawMsg, (payload.conversation || {}) as Record<string, unknown>);
          return;
        }
        if (!convId || !rawMsg.id || get().recalledMessageIds.has(String(rawMsg.id)) ||
          (rawMsg.threadRootId && rawMsg.alsoSendToChannel === false)) return;
        const sSnap = get();
        const known = sSnap.conversations[convId];
        // A creator gets no self-join event. A system message is never a room name.
        const projection = evType === "message.created" && (!known || known.pendingMetadata) && nestedRoom
          ? projectConversation(sSnap, convId, rawConversation, false) : undefined;
        const snapConv = projection?.conversation ?? known;
        const mapped = redactRecalled(mapRawMessage(convId, rawMsg, projection?.members ?? sSnap.members, {
          currentUserId: sSnap.currentUser?.id,
          convKind: snapConv?.kind,
          peerLastReadAt: snapConv?.peerLastReadAt,
        }), sSnap.recalledMessageIds);
        if (evType === "message.created") mapped.creationSeq ??= nonnegativeInteger(eventObj.seq);
        const isOwn = Boolean(sSnap.currentUser?.id && mapped.senderId === sSnap.currentUser.id);
        const isSys = mapped.kind === "system";

        const messageKey = `${sSnap.currentUser?.id}:${convId}:${mapped.id}`;
        const creationSeq = mapped.creationSeq || Number(eventObj.seq || 0);
        const replayedCreation = evType === "message.created" && (seenCreatedMessages.has(messageKey) ||
          snapConv?.lastReadMessageId === mapped.id ||
          (creationSeq > 0 && typeof snapConv?.lastReadSeq === "number" && creationSeq <= snapConv.lastReadSeq));
        if (evType === "message.created") {
          seenCreatedMessages.add(messageKey);
          if (seenCreatedMessages.size > 2000) seenCreatedMessages.delete(seenCreatedMessages.values().next().value!);
        }

        set((s) => {
          const prevConv = projection?.conversation ?? s.conversations[convId];
          let nextPeerLastReadAt = prevConv?.peerLastReadAt;
          if (evType === "message.created" && !isOwn && !isSys) {
            const mMs = Date.parse(mapped.createdAt);
            const pMs = nextPeerLastReadAt ? Date.parse(nextPeerLastReadAt) : 0;
            if (Number.isFinite(mMs) && (!Number.isFinite(pMs) || mMs > pMs)) {
              nextPeerLastReadAt = mapped.createdAt;
            }
          }
          const resolvedStatus: V1Message["status"] = isOwn
            ? computeOwnMessageStatus(prevConv?.kind, nextPeerLastReadAt, mapped.createdAt)
            : "read";
          const existing = s.messagesByConv[convId] || [];
          const matchIdx = existing.findIndex((item) => item.id === mapped.id ||
            (!!mapped.clientMessageId && item.senderId === mapped.senderId && item.clientMessageId === mapped.clientMessageId));
          const matched = existing[matchIdx];
          const created = evType === "message.created";
          if (!created && !matched && prevConv?.lastMessageId !== mapped.id) {
            // The edited row may be on an unloaded page. Only apply its personal summary.
            if (!prevConv || (rawConversation.unreadCount === undefined && rawConversation.mentionCount === undefined)) return s;
            const unread = projectedUnread(rawConversation, prevConv);
            const unreadCount = unread.unreadCount ?? prevConv.unreadCount;
            return { conversations: { ...s.conversations, [convId]: {
              ...prevConv, ...unread, unreadCount, mentionCount: Math.min(unreadCount, unread.mentionCount ?? 0),
            } } };
          }
          // Replayed creation frames must never resurrect recalled or superseded content.
          const revisionOrder = matched?.editedAt ? compareEditVersions(mapped.editedAt, matched.editedAt) : 1;
          if (matched?.hiddenByCurrentUser || matched?.recalledAt ||
              (matched?.editedAt && (created || revisionOrder < 0))) return s;
          // Edit frames only describe the body. Missing metadata does not remove
          // attachments, reactions, reply context, or the original sender.
          const updated: V1Message = !created && matched ? {
            ...matched, plainText: mapped.plainText, editedAt: mapped.editedAt,
            blocks: mapped.blocks ?? (revisionOrder === 0 ? matched.blocks : undefined),
            hiddenByCurrentUser: mapped.hiddenByCurrentUser ?? matched.hiddenByCurrentUser,
          } : {
            ...matched, ...mapped,
            createdAt: !rawMsg.createdAt && matched ? matched.createdAt : mapped.createdAt,
            creationSeq: mapped.creationSeq ?? matched?.creationSeq,
            clientMessageId: mapped.clientMessageId ?? matched?.clientMessageId,
            hiddenByCurrentUser: mapped.hiddenByCurrentUser ?? matched?.hiddenByCurrentUser,
            status: matched?.status === "read" ? "read" : resolvedStatus,
          };
          const incoming = updated;
          let nextList = matched
            ? existing.map((item, index) => index === matchIdx ? incoming : item)
            : created ? insertReceivedMessage(existing, incoming) : existing;
          const summaryMatch = prevConv && isSummaryMessage(prevConv, existing, matched?.id || mapped.id);
          const previousTail = existing.at(-1);
          const older = previousTail?.creationSeq !== undefined && mapped.creationSeq !== undefined
            ? mapped.creationSeq < previousTail.creationSeq
            : !!prevConv?.lastMessageAt && !prevConv.lastMessageId?.startsWith("opt_") &&
              Date.parse(mapped.createdAt) < Date.parse(prevConv.lastMessageAt);
          const promote = created && !matched && !replayedCreation && !older && !incoming.hiddenByCurrentUser;
          const updateSummary = !incoming.hiddenByCurrentUser && (promote || summaryMatch);

          if (evType === "message.created" && !isOwn && !isSys && nextPeerLastReadAt) {
            const pMs = Date.parse(nextPeerLastReadAt);
            nextList = nextList.map((item) =>
              s.currentUser?.id &&
              item.senderId === s.currentUser.id &&
              item.status === "sent" &&
              Date.parse(item.createdAt) <= pMs
                ? { ...item, status: "read" as const }
                : item
            );
          }

          const conversationKind = prevConv?.kind ?? rawConversation.type ?? rawConversation.kind;
          const allowBroadcast = !conversationKind || conversationKind === "group";
          // A newly discovered conversation can already include the unread
          // summary before the corresponding body arrives on the socket.
          const alreadyCounted = known?.lastMessageId === mapped.id || known?.firstUnreadMessageId === mapped.id;
          const incomingUnread = created && matchIdx < 0 && !replayedCreation && !alreadyCounted &&
            !isOwn && !isSys && !mapped.hiddenByCurrentUser;
          const editedUnread = !created && matched && prevConv && prevConv.unreadCount > 0 &&
            (prevConv.firstUnreadMessageId === mapped.id || pendingReads.get(convId)?.arrived.has(mapped.id) ||
              beyondReadMarker(matched, prevConv, s.currentUser?.id));
          let mentionDelta = 0;
          if ((incomingUnread || editedUnread) && nonnegativeInteger(rawConversation.mentionCount) === undefined) {
            mentionDelta = Number(!incoming.hiddenByCurrentUser && mentionsViewer(incoming, s.currentUser?.id, allowBroadcast));
            if (editedUnread && mentionsViewer(matched, s.currentUser?.id, allowBroadcast)) mentionDelta--;
          }
          const unread = projectedUnread(rawConversation, prevConv, mentionDelta);
          const arrived = incomingUnread && unread.unreadCount !== 0;
          if (arrived) pendingReads.get(convId)?.arrived.add(mapped.id);
          const nextUnread = unread.unreadCount ?? (prevConv?.unreadCount || 0) + Number(arrived);
          const nextMention = Math.min(nextUnread, unread.mentionCount ?? 0);

          const summaryText = mapped.plainText;

          const nextTyping = { ...s.typingByConv };
          if (evType === "message.created" && nextTyping[convId]) {
            const rem = nextTyping[convId].filter((t) => t.userId !== mapped.senderId);
            if (rem.length === 0) delete nextTyping[convId];
            else nextTyping[convId] = rem;
          }

          return {
            typingByConv: nextTyping,
            members: projection?.members ?? s.members,
            // A delayed live event can sort before the visible tail. History pagination must never count as a new arrival.
            activeIncomingIds: arrived && useNavStore.getState().activeChatId === convId
              ? [...s.activeIncomingIds.slice(-511), mapped.id] : s.activeIncomingIds,
            messagesByConv: { ...s.messagesByConv, [convId]: nextList },
            conversations: {
              ...s.conversations,
              [convId]: prevConv
                ? {
                    ...prevConv,
                    ...unread,
                    ...(updateSummary ? {
                      lastMessageId: mapped.id,
                      lastMessageText: summaryText,
                      lastMessageAt: created ? updated.createdAt : prevConv.lastMessageAt || updated.createdAt,
                      lastMessageSenderId: updated.senderId || prevConv.lastMessageSenderId,
                      lastMessageSenderName: updated.senderName || prevConv.lastMessageSenderName,
                      lastMessageRecalled: false,
                    } : {}),
                    unreadCount: nextUnread,
                    mentionCount: nextMention,
                    peerLastReadAt: nextPeerLastReadAt,
                  }
                : {
                    ...unread,
                    id: convId,
                    kind: conversationKind === "direct" || conversationKind === "saved" ? conversationKind : "group",
                    title: "新对话",
                    pendingMetadata: true,
                    unreadCount: nextUnread,
                    mentionCount: nextMention,
                    pinnedMessageIds: [],
                    memberIds: [],
                    lastMessageId: mapped.id,
                    lastMessageText: summaryText,
                    lastMessageAt: mapped.createdAt,
                    lastMessageSenderId: mapped.senderId,
                    lastMessageSenderName: mapped.senderName,
                    lastMessageRecalled: false,
                    peerLastReadAt: nextPeerLastReadAt,
                  },
            },
            conversationOrder: promote || !known
              ? [convId, ...s.conversationOrder.filter((id) => id !== convId)]
              : s.conversationOrder,
          };
        });
        if (isOwn && evType === "message.created" && mapped.clientMessageId &&
            get().drafts[convId]?.retryClientMessageId === mapped.clientMessageId) {
          updateDraft(convId, undefined);
        }
        return;
      }

      if (evType === "reaction.added" || evType === "reaction.removed") {
        const msgId = String(payload.messageId || eventObj.targetId || "");
        const convId = String(payload.conversationId || eventObj.conversationId || "");
        if (!msgId || !convId) return;
        const nextReactions = mapRawReactions(payload.reactions);
        set((s) => ({
          messagesByConv: {
            ...s.messagesByConv,
            [convId]: (s.messagesByConv[convId] || []).map((m) =>
              m.id === msgId ? { ...m, reactions: nextReactions } : m
            ),
          },
        }));
        return;
      }

      if (evType === "card.updated") {
        const changed = (payload.card && typeof payload.card === "object" ? payload.card : payload) as Record<string, unknown>;
        const cardId = typeof changed.cardId === "string" ? changed.cardId : "";
        const revision = Number(changed.revision);
        if (!cardId || !Number.isSafeInteger(revision) || revision < 1) return;
        set((state) => ({ cardRevisions: { ...state.cardRevisions, [cardId]: Math.max(revision, state.cardRevisions[cardId] || 0) } }));
        return;
      }

      if (
        evType === "conversation.notification_updated" ||
        evType === "conversation.updated"
      ) {
        const convObj = nestedRoom ?? payload;
        const convId = String(
          convObj.id || payload.conversationId || eventObj.conversationId || ""
        );
        if ((changedId && changedId !== convId) || revokedConversations.has(convId)) return;
        const personal = evType === "conversation.notification_updated";
        const viewer = get().currentUser?.id;
        if (personal && (!viewer || (userId || eventObj.actorId) !== viewer ||
            (eventObj.actorId && eventObj.actorId !== viewer) ||
            (eventObj.targetType === "user" && eventObj.targetId !== viewer) ||
            (changedId && convId !== changedId))) return;
        if (convId && get().conversations[convId]) {
          const rawLvl = convObj.notificationLevel ?? payload.notificationLevel ?? payload.level;
          let level = rawLvl === "all" || rawLvl === "mentions" || rawLvl === "mention" ||
            rawLvl === "muted" || rawLvl === "mute" ? normalizeNotificationLevel(rawLvl) : undefined;
          if (personal && !level) return;
          const pending = notificationWrites.get(convId);
          if (pending) {
            // An echo of the previous choice may arrive after the next write has started.
            if (personal && level !== pending.submitted && level !== pending.confirmed) {
              pending.latest = {};
              notificationWrites.delete(convId);
            } else {
              if (personal && level === pending.submitted) {
                pending.confirmed = pending.submitted;
                pending.acknowledged = true;
              }
              level = pending.desired;
            }
          }
          set((s) => {
            const prev = s.conversations[convId];
            if (!prev) return s;
            const projected = !personal && (convObj.type || convObj.kind || convObj.title || convObj.displayTitle ||
              "avatarEmoji" in convObj || "avatarUrl" in convObj || "members" in convObj || "memberIds" in convObj)
              ? projectConversation(s, convId, convObj, false) : undefined;
            const unread = projectedUnread(convObj, prev);
            const unreadCount = unread.unreadCount ?? prev.unreadCount;
            return {
              members: projected?.members ?? s.members,
              conversations: {
                ...s.conversations,
                [convId]: {
                  ...(projected?.conversation ?? prev),
                  ...unread,
                  unreadCount,
                  mentionCount: Math.min(unreadCount, unread.mentionCount ?? prev.mentionCount),
                  ...(level ? { notificationLevel: level } : {}),
                },
              },
            };
          });
          schedulePersistShellCache();
        }
        return;
      }

      if (evType === "message.pinned" || evType === "message.unpinned") {
        const convId = String(payload.conversationId || eventObj.conversationId || "");
        const msgId = String(payload.messageId || eventObj.targetId || "");
        pinWrites.receive(convId, msgId, evType === "message.pinned", Number(eventObj.seq));
      }
    },

    handleDeepLink: async (rawUrl) => {
      const p2p = inspectP2PInvite(rawUrl);
      if (rawUrl === window.location.href && window.location.hash.includes("k=")) {
        window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
      }
      if (p2p) {
        const nav = useNavStore.getState;
        nav().setPendingDirectInvite(null);
        const invalidInvite = "邀请链接无效，请检查房间和完整密钥";
        const reject = () => nav().showToast(invalidInvite, "warning");
        if (p2p === "invalid" || !isValidRoomKey(p2p.keyStr)) {
          reject();
          return;
        }
        if (nav().toast?.message === invalidInvite) useNavStore.setState({ toast: null });
        const url = buildP2PShareUrl(p2p.roomId, p2p.keyStr);
        const openDirect = () => {
          if (get().authStatus === "authenticated") {
            if (!nav().directOverlayOpen) nav().setDirectOverlayOpen(true);
          } else if (nav().entryLane !== "direct_guest") nav().setEntryLane("direct_guest");
        };
        const join = async () => {
          try {
            await get().joinP2PRoom(p2p.roomId, p2p.keyStr);
            if (get().p2pRoom?.shareUrl === url) openDirect();
          } catch {
            reject();
          }
        };
        const room = get().p2pRoom;
        if (!room) await join();
        else if (room.shareUrl === url) openDirect();
        else {
          const scope = get().p2pEpoch;
          const confirm = async () => {
            if (nav().pendingDirectInvite !== confirm || get().p2pEpoch !== scope) return;
            nav().setPendingDirectInvite(null);
            await join();
          };
          // Hold a one-shot action in memory. The navigation state never serializes the invitation.
          nav().setPendingDirectInvite(confirm);
        }
        return;
      }

      try {
        const parsed = new URL(rawUrl, "https://duallane.tsio.top");
        const invite = parsed.searchParams.get("invite");
        if (invite) {
          set({ pendingInviteCode: invite.trim() });
          if (get().authStatus !== "authenticated") {
            useNavStore.getState().setEntryLane("login");
          }
        }
        const packShare = parsed.searchParams.get("pack");
        if (packShare && get().authStatus === "authenticated") {
          useNavStore.getState().setSharedPackId(packShare.trim());
        }
        const setupId = parsed.searchParams.get("setup");
        if (setupId && get().authStatus === "authenticated") {
          useNavStore.getState().setBotSetupSessionId(setupId.trim());
        }
        const convId = parsed.searchParams.get("conversation")?.trim();
        if (convId) {
          const snap = nativeBridge.getSessionSnapshot();
          if (get().authStatus === "checking" || pendingBootstrap === bootstrapVersion) {
            // Do not navigate from a cached conversation list before checking
            // current membership. Keep only the latest notification, in memory.
            pendingConversation = snap.authenticated && snap.cacheSessionId
              ? { id: convId, origin: snap.apiOrigin, login: snap.cacheSessionId } : undefined;
          } else if (!nativeBridge.isNativeAndroid() || (snap.authenticated && snap.cacheSessionId === get().cacheSessionId &&
              get().cacheOwner === workspaceCacheOwner(snap, get().currentUser?.id || ""))) {
            openVisibleConversation(convId);
          }
        }
      } catch {
        // ignore invalid deep link
      }
    },

    patchMemberLocal: (userId, patch) => {
      if (!userId) return;
      set((s) => {
        const existing = s.members[userId];
        const updated: V1User = existing
          ? { ...existing, ...patch }
          : {
              id: userId,
              displayName: patch.displayName || userId,
              role: patch.role || "bot",
              ...patch,
            };
        return {
          members: {
            ...s.members,
            [userId]: updated,
          },
        };
      });
    },

    dismissSystemAnnouncement: async () => {
      const ann = get().systemAnnouncement;
      if (!ann) return;
      const key = `${ann.id}:${ann.updatedAt || ""}`;
      set((s) => ({
        dismissedAnnouncementKey: key,
        systemAnnouncement: s.systemAnnouncement
          ? { ...s.systemAnnouncement, shouldShow: false }
          : null,
        userPreferences: {
          ...s.userPreferences,
          ackAnnouncementId: ann.id,
        },
      }));
      if (ann.id) {
        await mobileApi.ackAnnouncement(ann.id).catch(() => {});
      }
    },

    setBoundEmailLocal: (email) => {
      set({ boundEmail: email.trim() });
    },
  };
});

useWorkspaceStore.subscribe((state, prevState) => {
  // Acquire the new guard before releasing an old one. Releasing the last
  // guard can synchronously apply a pending interface update.
  if (state.p2pRoom && !prevState.p2pRoom) setPrivateRoomActivity(true);
  if (state.drafts !== prevState.drafts || state.p2pDraft !== prevState.p2pDraft) syncDraftActivity(state);
  if (!state.p2pRoom && prevState.p2pRoom) setPrivateRoomActivity(false);
  if (state.messagesByConv !== prevState.messagesByConv && state.authStatus === "authenticated") {
    schedulePersistMessages(state.cacheOwner, state.messagesByConv, state.conversationOrder, state.historyGapsByConv,
      state.recalledMessageIds !== prevState.recalledMessageIds);
  }
  if (state.authStatus === "authenticated" && notificationMetadataChanged(state, prevState)) {
    syncNativeNotificationState(state);
  }
});

useNavStore.subscribe((nav, previous) => {
  if (nav.activeChatId !== previous.activeChatId) {
    useWorkspaceStore.getState().dismissHistoryTarget();
    useWorkspaceStore.setState({ failedHistoryRefreshId: null, activeIncomingIds: [] });
  }
});

const registeredDrafts = new Set<string>();
function syncDraftActivity(state: Pick<WorkspaceState, "drafts" | "p2pDraft">) {
  const current = new Set(Object.entries(state.drafts).filter(([, draft]) => Boolean(draft.text || draft.replyToMessageId)).map(([id]) => `workspace:${id}`));
  if (state.p2pDraft) current.add("private-direct");
  for (const id of current) setMobileDraftActivity(id, true);
  for (const id of registeredDrafts) if (!current.has(id)) setMobileDraftActivity(id, false);
  registeredDrafts.clear();
  for (const id of current) registeredDrafts.add(id);
}
syncDraftActivity(useWorkspaceStore.getState());
