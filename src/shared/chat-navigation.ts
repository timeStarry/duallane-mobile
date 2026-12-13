import type { V1Message } from "@/store/workspace-store";
import { textBroadcasts } from "./received-mentions";

export interface ComposerMention {
  userId: string;
  label: string;
  start: number;
  end: number;
  /** Local draft provenance. Never part of a message content block. */
  autoReplyToMessageId?: string;
  /** A received block already has exact boundaries, including inside Markdown. */
  fromBlock?: true;
  /** Replaced reserved name. No user ID, never serialized as a recipient. */
  unconfirmedBroadcast?: true;
}

export const broadcastWarning = "这处提及会通知所有人，请删除或重新选择成员";

function reservedMember(mention: Pick<ComposerMention, "label" | "userId">) {
  return mention.userId !== "all" && /^(?:所有人|all)$/i.test(mention.label);
}

export type ComposerContentBlock =
  | { type: "text"; text: string }
  | { type: "mention"; userId: string; label: string };

function matchesSelectedMention(text: string, mention: ComposerMention): boolean {
  if ((!mention.userId && !mention.unconfirmedBroadcast) || !Number.isInteger(mention.start) ||
      !Number.isInteger(mention.end) || mention.start < 0 || mention.end <= mention.start ||
      mention.end > text.length || text.slice(mention.start, mention.end) !== `@${mention.label}`) return false;
  if (mention.fromBlock || reservedMember(mention)) return true;
  const before = mention.start > 0 ? text[mention.start - 1] : "";
  const after = mention.end < text.length ? text[mention.end] : "";
  return (!before || /\s/u.test(before)) && (!after || /[\s.,!?，。！？、:：;；()（）[\]{}]/u.test(after));
}

/** The server's plainText is a search summary and can omit Markdown or contain file placeholders. */
export function messageComposerSource(message: Pick<V1Message, "plainText" | "blocks" | "attachments">) {
  let text = "";
  const mentions: ComposerMention[] = [];
  for (const block of message.blocks ?? []) {
    if (block.type === "text") text += block.text.replace(/\r\n?/g, "\n");
    else if (block.type === "mention") {
      const start = text.length;
      text += "@" + block.label;
      if (block.userId !== "all") {
        mentions.push({ userId: block.userId, label: block.label, start, end: text.length, fromBlock: true });
      }
    } else if (block.type === "link") {
      text += block.label && block.label !== block.url ? `[${block.label}](${block.url})` : block.url;
    }
  }
  if (!message.blocks?.length) {
    text = message.attachments?.length ? message.plainText.replace(/(?:\[文件\]\s*)+$/u, "") : message.plainText;
    if (/^(?:\[文件\]|\[表情\])$|^\[表情(?:包|合集)\]/u.test(text.trim())) text = "";
  }
  const leading = text.length - text.trimStart().length;
  for (const mark of mentions) {
    mark.start -= leading;
    mark.end -= leading;
  }
  return { text: text.trim(), mentions };
}

// A paste may leave identical glyphs but remove the associated recipient.
export function sameComposerSource(
  original: ReturnType<typeof messageComposerSource>,
  draft: ReturnType<typeof messageComposerSource>,
) {
  if (original.text !== draft.text.trim() || original.mentions.length !== draft.mentions.length) return false;
  const leading = draft.text.length - draft.text.trimStart().length;
  return original.mentions.every((mark, i) => {
    const next = draft.mentions[i];
    return mark.start === next.start - leading && mark.userId === next.userId && mark.label === next.label;
  });
}

export function recalledComposerSource(message: V1Message) {
  const source = messageComposerSource(message);
  if (!message.forwarded) return source;
  // A new message must not silently reactivate quoted recipients.
  const mentions: ComposerMention[] = textBroadcasts(source.text).map(({ start, label }) => ({
    userId: "", label, start, end: start + label.length + 1, unconfirmedBroadcast: true,
  }));
  return { text: source.text, mentions };
}

export function canEditMessageBody(message: V1Message) {
  return !message.recalledAt && !message.card && !message.cardReferences?.length &&
    !message.blocks?.some((b) => b.type === "emoji" || b.type === "emote_collection") &&
    Boolean(messageComposerSource(message).text);
}

/** Keep the same constraint as the Workspace edit endpoint even after a sequence of edits. */
export function addsReservedBroadcast(message: V1Message, blocks: ComposerContentBlock[]) {
  if (!message.blocks?.some((b) => b.type === "mention" && reservedMember(b))) return false;
  const count = (items: NonNullable<V1Message["blocks"]>) =>
    items.reduce((n, b) => n + (b.type === "text" ? textBroadcasts(b.text).length : 0), 0);
  return count(blocks) > count(message.blocks);
}

/** Keep identity only while the exact selected text remains outside the edit. */
export function reconcileComposerMentions(
  previous: string,
  next: string,
  mentions: readonly ComposerMention[],
  change?: { caret: number; selection?: { start: number; end: number } },
): ComposerMention[] {
  if (!mentions.length) return [];
  const delta = next.length - previous.length;
  // A replacement can begin with the same visible label as the selected text.
  // Honor the actual range before falling back to the post-input caret (e.g. Backspace).
  const range = change?.selection;
  const knownRange = range && range.start < range.end && range.end + delta >= range.start &&
    previous.slice(0, range.start) === next.slice(0, range.start) &&
    previous.slice(range.end) === next.slice(range.end + delta);
  const caretEnd = change ? change.caret - delta : -1;
  const anchored = change && caretEnd >= 0 && caretEnd <= previous.length &&
    previous.slice(caretEnd) === next.slice(change.caret);
  let oldEnd = knownRange ? range.end : anchored ? caretEnd : previous.length;
  const limit = knownRange ? range.start : change && !anchored ? 0 : Math.min(oldEnd, oldEnd + delta);
  let prefix = 0;
  while (prefix < limit && previous[prefix] === next[prefix]) prefix++;
  if (!change) {
    while (oldEnd > prefix && oldEnd + delta > prefix && previous[oldEnd - 1] === next[oldEnd + delta - 1]) oldEnd--;
  }
  let replacedReservedName = false;
  const retained: ComposerMention[] = mentions.flatMap((mention) => {
    const moved = mention.end <= prefix
      ? mention
      : mention.start >= oldEnd
      ? { ...mention, start: mention.start + delta, end: mention.end + delta }
      : null;
    if (!moved || !matchesSelectedMention(next, moved)) {
      if (reservedMember(mention)) replacedReservedName = true;
      return [];
    }
    if (moved.autoReplyToMessageId && next[moved.end] !== " ") {
      const { autoReplyToMessageId: _source, ...manual } = moved;
      return [manual];
    }
    return [moved];
  });
  if (replacedReservedName) {
    // A paste can recreate a member's exact label but cannot recreate their identity.
    // Only guard the replaced text, leaving pre-existing, intentional broadcasts alone.
    for (const { start, label } of textBroadcasts(next)) {
      const end = start + label.length + 1;
      if (start < oldEnd + delta && end > prefix && !retained.some((m) => m.start === start)) {
        retained.push({ userId: "", label, start, end, unconfirmedBroadcast: true });
      }
    }
  }
  return retained;
}

/** Only remove a prefix that this reply actually added. Legacy and hand-written mentions stay intact. */
export function updateReplyMention(
  draft?: { text: string; mentions?: ComposerMention[]; replyToMessageId?: string },
  target?: { messageId: string; userId: string; label: string },
) {
  let text = draft?.text || "";
  let mentions = draft?.mentions || [];
  const owned = draft?.replyToMessageId && mentions.find((mention) =>
    mention.autoReplyToMessageId === draft.replyToMessageId && text[mention.end] === " " && matchesSelectedMention(text, mention));
  if (owned) {
    const end = owned.end + 1;
    const width = end - owned.start;
    text = text.slice(0, owned.start) + text.slice(end);
    // Equal visible names can belong to different users. Shift by the known
    // edit range instead of inferring it from the longest shared text prefix.
    mentions = mentions.filter((m) => m !== owned).map((m) =>
      m.start < end ? m : { ...m, start: m.start - width, end: m.end - width });
  }
  if (!target || mentions.some((m) => m.userId === target.userId && matchesSelectedMention(text, m))) {
    return { text, mentions };
  }

  const token = `@${target.label}`;
  for (let at = text.indexOf(token); at !== -1; at = text.indexOf(token, at + 1)) {
    // A literal mention prevents duplication, but must never acquire an ID by its label.
    if (!mentions.some((m) => m.start === at) &&
        matchesSelectedMention(text, { ...target, start: at, end: at + token.length })) return { text, mentions };
  }
  const prefix = token + " ";
  return {
    text: prefix + text,
    mentions: [
      { userId: target.userId, label: target.label, start: 0, end: token.length, autoReplyToMessageId: target.messageId },
      ...mentions.map((m) => ({ ...m, start: m.start + prefix.length, end: m.end + prefix.length })),
    ],
  };
}

export function insertComposerMention(
  text: string,
  mentions: readonly ComposerMention[],
  userId: string,
  label: string,
  replaceQuery: boolean
): { text: string; mentions: ComposerMention[] } {
  const query = replaceQuery ? /@[^\s@]*$/u.exec(text) : null;
  const prefix = query ? text.slice(0, query.index) : `${text}${text && !text.endsWith(" ") ? " " : ""}`;
  const next = `${prefix}@${label} `;
  return {
    text: next,
    mentions: [
      ...reconcileComposerMentions(text, next, mentions).filter((m) => m.start !== prefix.length),
      { userId, label, start: prefix.length, end: prefix.length + label.length + 1 },
    ],
  };
}

/** The visible label is never used to rediscover a selected member's identity. */
export function buildSelectedMentionBlocks(
  text: string,
  mentions: readonly ComposerMention[]
): ComposerContentBlock[] | undefined {
  const trimStart = text.length - text.trimStart().length;
  const trimmed = text.trim();
  const valid = mentions
    .filter((mention) => !mention.unconfirmedBroadcast && mention.start >= trimStart &&
      mention.end <= trimStart + trimmed.length && matchesSelectedMention(text, mention))
    .sort((a, b) => a.start - b.start);
  if (valid.length === 0) return undefined;
  const blocks: ComposerContentBlock[] = [];
  let cursor = trimStart;
  for (const mention of valid) {
    if (mention.start < cursor) continue;
    if (mention.start > cursor) blocks.push({ type: "text", text: text.slice(cursor, mention.start) });
    blocks.push({ type: "mention", userId: mention.userId, label: mention.label });
    cursor = mention.end;
  }
  if (cursor < trimStart + trimmed.length) blocks.push({ type: "text", text: text.slice(cursor, trimStart + trimmed.length) });
  return blocks;
}

/** Supply a literal text block even after the last recipient has been removed. */
export function composerBlocks(text: string, mentions: readonly ComposerMention[]): ComposerContentBlock[] {
  return buildSelectedMentionBlocks(text, mentions) ?? (text.trim() ? [{ type: "text", text: text.trim() }] : []);
}

export interface UnreadNavigation {
  count: number;
  firstMessageId: string;
  loadedStartId?: string;
  availableCount: number;
  exact: boolean;
  batch: {
    ids: ReadonlySet<string>;
    firstId?: string;
    complete: boolean;
    cutoff: number;
  };
}

interface NavigationMessage {
  id: string;
  senderId: string;
  kind?: string;
  recalledAt?: string;
  hiddenByCurrentUser?: boolean;
  topicId?: string;
  threadRootId?: string;
  alsoSendToChannel?: boolean;
  creationSeq?: number;
  createdAt?: string;
}

interface UnreadOptions {
  previous?: UnreadNavigation;
  lastReadSeq?: number;
  lastReadMessageId?: string;
  lastMessageAt?: string;
  laterIncomingIds?: ReadonlySet<string>;
  recalls?: ReadonlyMap<string, string>;
  gaps?: ReadonlyMap<string, string>;
}

/** Entry membership outlives read receipts and window eviction. Only confirmed
 * hides and recalls remove a known row. Never fill its place with a new arrival. */
export function captureUnreadNavigation(
  messages: readonly NavigationMessage[],
  unreadCount: number,
  currentUserId?: string,
  firstUnreadMessageId?: string,
  options: UnreadOptions = {}
): UnreadNavigation | null {
  const prior = options.previous;
  const batch = prior?.batch;
  let firstId = batch ? batch.firstId : firstUnreadMessageId;
  const ids = new Set(batch?.ids ?? (firstId ? [firstId] : []));
  const initialSize = ids.size;
  for (const id of ids) if (options.recalls?.has(id)) ids.delete(id);
  for (const row of messages) if (row.recalledAt || row.hiddenByCurrentUser) ids.delete(row.id);
  const count = (prior?.count ?? Math.trunc(unreadCount)) - (initialSize - ids.size);
  if (count <= 0) return null;
  if (firstId && !ids.has(firstId)) firstId = batch?.complete ? ids.values().next().value : undefined;

  // A removed row still separates read history from a partial unread page,
  // even on older servers that supplied no read sequence.
  const lowerBoundId = firstId ?? firstUnreadMessageId;
  const first = lowerBoundId ? messages.findIndex((row) => row.id === lowerBoundId) : -1;
  const missing = first < 0 ? firstId : undefined;
  const read = messages.findIndex((row) => row.id === options.lastReadMessageId);
  let cutoff = batch?.cutoff ?? Date.parse(options.lastMessageAt ?? "");
  if (!batch && !Number.isFinite(cutoff)) {
    const tail = messages.findLast((row) => !options.laterIncomingIds?.has(row.id));
    cutoff = Date.parse(tail?.createdAt ?? "");
  }

  const incoming = messages.filter((row, index) => {
    if (row.id.startsWith("opt_") || row.senderId === currentUserId || row.kind === "system" || row.hiddenByCurrentUser ||
        row.recalledAt || options.recalls?.has(row.id) || row.topicId ||
        (row.threadRootId && row.alsoSendToChannel === false)) return false;
    if (batch?.complete) return ids.has(row.id);
    if (options.laterIncomingIds?.has(row.id) || index < first || (index === first && !firstId) ||
        (Number.isFinite(cutoff) && row.createdAt && Date.parse(row.createdAt) > cutoff)) return false;
    if (options.lastReadSeq !== undefined && row.creationSeq !== undefined) {
      return row.creationSeq > options.lastReadSeq;
    }
    return first >= 0 || index > read;
  });
  const limit = count - Number(Boolean(missing));
  const page = !limit ? [] : first >= 0 ? incoming.slice(0, limit) : incoming.slice(-limit);
  const start = page[0]?.id;
  // Keep the last known target through eviction without promoting it to the
  // authoritative first ID. A subsequent page can still contain older unread rows.
  const fallback = prior && ids.has(prior.firstMessageId) ? prior.firstMessageId : ids.values().next().value;
  const target = missing || start || (fallback && !messages.some((row) => row.id === fallback) ? fallback : undefined);
  if (!target) return null;
  const gap = options.gaps?.size && page.length > 1 && messages
    .slice(messages.indexOf(page[0]) + 1, messages.indexOf(page[page.length - 1]) + 1)
    .some((row) => options.gaps?.has(row.id));
  const exact = !missing && page.length === count && !gap;
  if (prior?.exact && exact && prior.count === count && prior.firstMessageId === target) return prior;
  if (exact) ids.clear();
  for (const row of page) ids.add(row.id);
  return {
    count,
    firstMessageId: target,
    ...(missing && start ? { loadedStartId: start } : {}),
    availableCount: page.length,
    exact,
    batch: { ids, firstId: exact ? target : firstId, complete: exact || !!batch?.complete, cutoff },
  };
}

type MenuViewport = {
  getBoundingClientRect(): Pick<DOMRect, "top">;
  clientTop: number;
  clientHeight: number;
  scrollHeight: number;
  scrollTop: number;
};
type MenuOption = { getBoundingClientRect(): Pick<DOMRect, "top" | "bottom"> };

/** scrollIntoView would also move the message list and the surrounding page. */
export function revealChatAutocompleteOption(viewport: MenuViewport, option: MenuOption): void {
  if (viewport.clientHeight <= 0) return;
  const top = viewport.getBoundingClientRect().top + viewport.clientTop;
  const bottom = top + viewport.clientHeight;
  const rect = option.getBoundingClientRect();
  const delta = rect.top < top || rect.bottom - rect.top > viewport.clientHeight
    ? rect.top - top
    : rect.bottom > bottom ? rect.bottom - bottom : 0;
  if (delta) viewport.scrollTop = Math.max(0, Math.min(viewport.scrollHeight - viewport.clientHeight, viewport.scrollTop + delta));
}

export function chatAutocompleteKeyAction(
  event: { key: string; shiftKey?: boolean; isComposing?: boolean; keyCode?: number },
  optionCount: number
): "next" | "previous" | "select" | "dismiss" | null {
  if (optionCount <= 0 || event.isComposing || event.keyCode === 229) return null;
  if (event.key === "ArrowDown") return "next";
  if (event.key === "ArrowUp") return "previous";
  if (event.key === "Escape") return "dismiss";
  if (event.key === "Enter" && !event.shiftKey) return "select";
  return null;
}
