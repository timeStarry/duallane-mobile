import { describe, expect, it } from "vitest";
import {
  buildSelectedMentionBlocks,
  captureUnreadNavigation,
  chatAutocompleteKeyAction,
  insertComposerMention,
  reconcileComposerMentions,
  revealChatAutocompleteOption,
  updateReplyMention,
} from "@/shared/chat-navigation";

describe("chat navigation and selected mention identity", () => {
  it("uses the post-delete caret to distinguish two identical names without a beforeinput range", () => {
    const mentions = [
      { userId: "first", label: "小林", start: 0, end: 3 },
      { userId: "second", label: "小林", start: 4, end: 7 },
    ];
    expect(reconcileComposerMentions("@小林 @小林 ", "@小林 ", mentions, { caret: 0 }))
      .toEqual([{ userId: "second", label: "小林", start: 0, end: 3 }]);
    expect(reconcileComposerMentions("@小林 @小林 ", "@小林 ", mentions, { caret: 4 })).toEqual([mentions[0]]);
  });

  it("clears the broadcast warning only after a deliberate choice or removal of the replaced token", () => {
    const original = [{ userId: "peer", label: "ALL", start: 0, end: 4 }];
    const pending = reconcileComposerMentions("@ALL", "@ALL", original, { caret: 4, selection: { start: 0, end: 4 } });
    expect(pending).toMatchObject([{ userId: "", unconfirmedBroadcast: true }]);
    expect(buildSelectedMentionBlocks("@ALL", pending)).toBeUndefined();
    const confirmed = insertComposerMention("@ALL", pending, "peer", "ALL", true);
    expect(confirmed.mentions).toEqual(original);
    expect(reconcileComposerMentions("@ALL", "", pending, { caret: 0 })).toEqual([]);
  });

  it("keeps the selected ID for names shared by a member and a Bot, including surrounding edits", () => {
    const selected = insertComposerMention("请 @同", [], "bot_twin", "同名", true);
    expect(selected.text).toBe("请 @同名 ");
    const prefixed = `先${selected.text}`;
    const moved = reconcileComposerMentions(selected.text, prefixed, selected.mentions);
    const edited = `${prefixed}处理`;
    const mentions = reconcileComposerMentions(prefixed, edited, moved);
    expect(buildSelectedMentionBlocks(edited, mentions)).toEqual([
      { type: "text", text: "先请 " },
      { type: "mention", userId: "bot_twin", label: "同名" },
      { type: "text", text: " 处理" },
    ]);
  });

  it("drops identity when the mention itself changes instead of assigning the old ID to new text", () => {
    const selected = insertComposerMention("@", [], "user_1", "星河", true);
    const next = selected.text.replace("星河", "星海");
    const mentions = reconcileComposerMentions(selected.text, next, selected.mentions);
    expect(mentions).toEqual([]);
    expect(buildSelectedMentionBlocks(next, mentions)).toBeUndefined();
    const joinedName = selected.text.trimEnd() + "外";
    expect(buildSelectedMentionBlocks(joinedName, selected.mentions)).toBeUndefined();
  });

  it("trims the outgoing draft without losing selected mentions containing spaces", () => {
    const selected = insertComposerMention("  @A", [], "user_alex", "Alex Chen", true);
    expect(buildSelectedMentionBlocks(selected.text, selected.mentions)).toEqual([
      { type: "mention", userId: "user_alex", label: "Alex Chen" },
    ]);
    expect(buildSelectedMentionBlocks("@其他人", selected.mentions)).toBeUndefined();
  });

  it("keeps both selected IDs when inserting a second identical visible name", () => {
    const first = insertComposerMention("@", [], "user_1", "同名", true);
    const second = insertComposerMention(`${first.text}@`, first.mentions, "bot_2", "同名", true);
    expect(buildSelectedMentionBlocks(second.text, second.mentions)).toEqual([
      { type: "mention", userId: "user_1", label: "同名" },
      { type: "text", text: " " },
      { type: "mention", userId: "bot_2", label: "同名" },
    ]);
  });

  it("replaces a reply mention without trimming the draft, then cancels safely after further typing", () => {
    const body = "  周六见\n  互相确认 ";
    const a = { messageId: "a", userId: "first", label: "甲" };
    const b = { messageId: "b", userId: "second", label: "乙" };
    const first = updateReplyMention({ text: body }, a);
    expect(first.text).toBe("@甲 " + body);
    const second = updateReplyMention({ ...first, replyToMessageId: "a" }, b);
    expect(second.text).toBe("@乙 " + body);
    expect(buildSelectedMentionBlocks(second.text, second.mentions)).toEqual([
      { type: "mention", userId: "second", label: "乙" },
      { type: "text", text: "   周六见\n  互相确认" },
    ]);
    const next = second.text + "时间";
    const mentions = reconcileComposerMentions(second.text, next, second.mentions);
    expect(updateReplyMention({ text: next, mentions, replyToMessageId: "b" }))
      .toEqual({ text: body + "时间", mentions: [] });
  });

  it("never removes a manual, legacy or edited reply prefix by matching only the visible label", () => {
    const target = { messageId: "one", userId: "member", label: "甲" };
    const manual = { text: "@甲 原文", mentions: [{ userId: "member", label: "甲", start: 0, end: 2 }] };
    expect(updateReplyMention({ ...manual, replyToMessageId: "one" })).toEqual(manual);
    expect(updateReplyMention({ text: manual.text }, target)).toEqual({ text: manual.text, mentions: [] });
    expect(updateReplyMention({ text: "@甲方 文档" }, target).text).toBe("@甲 @甲方 文档");
    const auto = updateReplyMention({ text: "原文" }, target);
    const edited = "@甲，原文";
    const editedMentions = reconcileComposerMentions(auto.text, edited, auto.mentions);
    expect(updateReplyMention({ text: edited, mentions: editedMentions, replyToMessageId: "one" }).text).toBe(edited);
    const typed = "@甲 原文";
    const retyped = reconcileComposerMentions(edited, typed, editedMentions);
    expect(updateReplyMention({ text: typed, mentions: retyped, replyToMessageId: "one" }).text).toBe(typed);
  });

  it("locates unread incoming messages and exposes when only part of the count is loaded", () => {
    const messages = [
      { id: "system", senderId: "system", kind: "system" },
      { id: "old", senderId: "peer" },
      { id: "own", senderId: "me" },
      { id: "new-1", senderId: "peer" },
      { id: "new-2", senderId: "peer" },
    ];
    expect(captureUnreadNavigation(messages, 2, "me")).toMatchObject({
      count: 2, firstMessageId: "new-1", availableCount: 2, exact: true,
      batch: { ids: new Set(["new-1", "new-2"]), complete: true },
    });
    expect(captureUnreadNavigation(messages, 20, "me")).toMatchObject({
      count: 20, firstMessageId: "old", availableCount: 3, exact: false,
    });
    expect(captureUnreadNavigation(messages, 0, "me")).toBeNull();
    expect(captureUnreadNavigation([], 2, "me")).toBeNull();
  });

  it("keeps main-channel thread replies but excludes topic-only, hidden or later messages", () => {
    const rows = [
      { id: "older", senderId: "peer", creationSeq: 7 },
      { id: "shared", senderId: "peer", creationSeq: 8, threadRootId: "root", alsoSendToChannel: true },
      { id: "compat", senderId: "peer", creationSeq: 9, threadRootId: "root" },
      { id: "thread", senderId: "peer", threadRootId: "root", alsoSendToChannel: false },
      { id: "private-topic", senderId: "peer", topicId: "topic" },
      { id: "deleted", senderId: "peer", hiddenByCurrentUser: true },
      { id: "opt_temporary", senderId: "peer" },
      { id: "incoming", senderId: "peer", creationSeq: 10 },
    ];
    expect(captureUnreadNavigation(rows, 6, "me", "earliest", {
      lastReadSeq: 7, laterIncomingIds: new Set(["incoming"]),
    })).toMatchObject({ firstMessageId: "earliest", loadedStartId: "shared", availableCount: 2 });
  });

  it.each([{ recalledAt: "2026-12-01T12:00:01Z" }, { hiddenByCurrentUser: true }])(
    "keeps older read rows outside a legacy gap after the first unread becomes unavailable (%o)", (removed) => {
      const row = (id: string) => ({ id, senderId: "peer" });
      const rows = [row("old"), { ...row("first"), ...removed }, row("last")];
      const previous = captureUnreadNavigation(rows, 3, "me", "first")!;
      expect(previous).toMatchObject({ count: 2, firstMessageId: "last", availableCount: 1, exact: false });
      const filled = [rows[0], rows[1], row("middle"), rows[2]];
      expect(captureUnreadNavigation(filled, 3, "me", "first", { previous })).toMatchObject({
        firstMessageId: "middle", count: 2, availableCount: 2, exact: true,
      });
    },
  );

  it("keeps the real missing ID, counts only this visit and distinguishes an earlier gap from one inside the batch", () => {
    const row = (id: string) => ({ id, senderId: "peer" });
    const options = { lastReadMessageId: "read", laterIncomingIds: new Set(["later"]) };
    const tail = [row("old"), row("read"), row("middle"), row("last"), row("later")];
    const previous = captureUnreadNavigation(tail, 3, "me", "outside", options)!;
    expect(previous).toMatchObject({
      firstMessageId: "outside", loadedStartId: "middle", availableCount: 2, count: 3, exact: false,
    });
    const restored = [...tail.slice(0, 2), row("outside"), ...tail.slice(2)];
    const gap = captureUnreadNavigation(restored, 3, "me", "outside", {
      ...options, previous, gaps: new Map([["middle", "outside"]]),
    })!;
    expect(gap).toMatchObject({ firstMessageId: "outside", availableCount: 3, exact: false });
    expect(gap.loadedStartId).toBeUndefined();
    expect(captureUnreadNavigation(restored, 3, "me", "outside", {
      ...options, previous: gap, gaps: new Map([["read", "old"]]),
    })).toMatchObject({ firstMessageId: "outside", availableCount: 3, exact: true });
  });

  it("retains a compressed batch, removes known records exactly once and never counts a late replacement", () => {
    const row = (id: string) => ({ id, senderId: "peer" });
    const initial = captureUnreadNavigation([row("read"), row("first"), row("next"), row("last")], 3, "me", "first")!;
    const smaller = captureUnreadNavigation([row("last"), row("later")], 3, "me", "first", { previous: initial })!;
    expect(smaller).toMatchObject({
      count: 3, firstMessageId: "first", loadedStartId: "last", availableCount: 1, exact: false,
    });
    const recalls = new Map([["first", "2026-12-01T12:00:01Z"]]);
    const empty = captureUnreadNavigation([], 3, "me", "first", { previous: smaller, recalls })!;
    expect(empty).toMatchObject({ count: 2, availableCount: 0, firstMessageId: "next", exact: false });
    const rows = [row("first"), { ...row("next"), hiddenByCurrentUser: true }, row("last"), row("later")];
    const restored = captureUnreadNavigation(rows, 3, "me", "first", { previous: empty, recalls })!;
    expect(restored).toMatchObject({ count: 1, availableCount: 1, firstMessageId: "last", exact: true });
    recalls.set("last", "2026-12-01T12:00:02Z");
    expect(captureUnreadNavigation(rows, 3, "me", "first", { previous: restored, recalls })).toBeNull();
  });

  it("keeps a known partial legacy page through eviction without freezing its provisional start", () => {
    const last = { id: "last", senderId: "peer" };
    const previous = captureUnreadNavigation([last], 2, "me")!;
    const empty = captureUnreadNavigation([], 2, "me", undefined, { previous })!;
    expect(empty).toMatchObject({ firstMessageId: "last", availableCount: 0, count: 2, exact: false });
    const restored = captureUnreadNavigation([{ id: "first", senderId: "peer" }, last], 2, "me", undefined, { previous: empty });
    expect(restored).toMatchObject({ firstMessageId: "first", availableCount: 2, exact: true });
  });

  it("reveals a selected option solely through its menu scroll position", () => {
    const viewport = {
      getBoundingClientRect: () => ({ top: 100 }),
      clientTop: 2, clientHeight: 100, scrollHeight: 400, scrollTop: 30,
    };
    revealChatAutocompleteOption(viewport, { getBoundingClientRect: () => ({ top: 210, bottom: 250 }) });
    expect(viewport.scrollTop).toBe(78);
    revealChatAutocompleteOption(viewport, { getBoundingClientRect: () => ({ top: 80, bottom: 100 }) });
    expect(viewport.scrollTop).toBe(56);
    revealChatAutocompleteOption(viewport, { getBoundingClientRect: () => ({ top: 110, bottom: 140 }) });
    expect(viewport.scrollTop).toBe(56);
  });

  it("treats IME confirmation and Shift+Enter as input rather than menu selection", () => {
    expect(chatAutocompleteKeyAction({ key: "Enter", isComposing: true }, 2)).toBeNull();
    expect(chatAutocompleteKeyAction({ key: "Enter", keyCode: 229 }, 2)).toBeNull();
    expect(chatAutocompleteKeyAction({ key: "Enter", shiftKey: true }, 2)).toBeNull();
    expect(chatAutocompleteKeyAction({ key: "Enter" }, 2)).toBe("select");
    expect(chatAutocompleteKeyAction({ key: "ArrowDown" }, 2)).toBe("next");
    expect(chatAutocompleteKeyAction({ key: "ArrowUp" }, 2)).toBe("previous");
    expect(chatAutocompleteKeyAction({ key: "Escape" }, 2)).toBe("dismiss");
    expect(chatAutocompleteKeyAction({ key: "Enter" }, 0)).toBeNull();
  });
});
