import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useConversationMedia } from "@/shared/use-conversation-media";
import { useWorkspaceSearch } from "@/shared/use-workspace-search";
import { clearWorkspaceCache, readWorkspaceCache } from "@/store/workspace-cache";
import { mobileApi, type ThreadReplyItem, type ThreadViewResponse } from "@/shared/api";
import { useNavStore } from "@/store/nav-store";
import { useWorkspaceStore, type V1Conversation, type V1Message } from "@/store/workspace-store";
import { protectSummary, visibleSearch } from "@/store/message-recalls";

const stamp = "2026-12-12T01:00:00Z";
const state = useWorkspaceStore.getState;
const room: V1Conversation = {
  id: "room", title: "测试群", kind: "group", unreadCount: 3, mentionCount: 1,
  pinnedMessageIds: [], memberIds: ["me", "peer"], lastMessageText: "最新预览", lastMessageAt: stamp,
};
const row = (id: string): V1Message => ({
  id, plainText: "原文" + id, conversationId: room.id, senderId: "peer", senderName: "同事", createdAt: stamp, reactions: {},
});
const reply = (id: string): ThreadReplyItem => ({
  id, threadRootId: "root", conversationId: room.id, alsoSendToChannel: false, createdAt: stamp,
  authorName: "同事", authorId: "peer", plainText: "话题原文" + id,
});
const topic: ThreadViewResponse = {
  rootMessageId: "root", threadTitle: "原话题标题", replyCount: 2, replies: [reply("old"), reply("keep")],
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { resolve, promise };
}

function recall(id: string, conversation: Record<string, unknown> = {}) {
  state().applyRealtimeEvent({
    type: "message.recalled", conversationId: room.id, targetId: id, createdAt: stamp,
    payload: { conversation },
  });
}

describe("Workspace recall projections", () => {
  beforeEach(() => {
    useWorkspaceStore.setState({
      ...useWorkspaceStore.getInitialState(), currentUser: { id: "me", role: "member", displayName: "我" },
      authStatus: "authenticated", conversations: { room }, conversationOrder: ["room"],
      messagesByConv: {}, threadsByRootId: { root: topic },
    }, true);
    useNavStore.setState(useNavStore.getInitialState(), true);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    clearWorkspaceCache();
    vi.restoreAllMocks();
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
    useNavStore.setState(useNavStore.getInitialState(), true);
  });

  it("removes a thread-only reply, its preview and an open attachment before a stale reload returns", async () => {
    useWorkspaceStore.setState({ messagesByConv: { room: [{
      ...row("root"), threadReplyCount: 2, threadPreviewReplies: topic.replies,
    }] } });
    useNavStore.getState().setLightboxMedia({ src: "/image", source: { conversationId: room.id, messageId: "old" } });
    const pending = deferred<ThreadViewResponse>();
    vi.spyOn(mobileApi, "getThread").mockReturnValueOnce(pending.promise);
    const loading = state().loadThread("root", undefined, room.id);
    state().applyRealtimeEvent({ type: "message.recalled", payload: {
      messageId: "old", conversationId: room.id, message: { threadRootId: "root", alsoSendToChannel: false },
    } });
    recall("old");
    expect(state().threadsByRootId.root.replies).toEqual([reply("keep")]);
    expect(state().messagesByConv.room[0]).toMatchObject({ threadReplyCount: 1, threadPreviewReplies: [reply("keep")] });
    expect(useNavStore.getState().lightboxMedia).toBeNull();
    pending.resolve(topic);
    await loading;
    expect(state().threadsByRootId.root).toMatchObject({ replyCount: 1, replies: [reply("keep")] });
    expect(state().conversations.room.unreadCount).toBe(3);
  });

  it("rejects late topic reads and replies after an unloaded root was recalled by target ID", async () => {
    const fetch = deferred<ThreadViewResponse>();
    const send = deferred<ThreadReplyItem>();
    vi.spyOn(mobileApi, "getThread").mockReturnValueOnce(fetch.promise);
    vi.spyOn(mobileApi, "replyThread").mockReturnValueOnce(send.promise);
    const loading = state().loadThread("root", undefined, room.id);
    const sending = state().sendThreadReply("root", "新内容", false);
    recall("root");
    expect(state().threadsByRootId.root).toBeUndefined();
    fetch.resolve(topic);
    send.resolve(reply("new"));
    await Promise.all([loading, sending]);
    await state().loadThread("root", undefined, room.id);
    expect(mobileApi.getThread).toHaveBeenCalledTimes(1);
    await expect(state().sendThreadReply("root", "其他", false)).rejects.toThrow("不可用");
    expect(mobileApi.replyThread).toHaveBeenCalledTimes(1);
    expect(state().threadsByRootId.root).toBeUndefined();
    const files = [
      { id: "image", sourceMessageId: "old", threadRootId: "root", fileName: "原附件", byteSize: 1, mimeType: "image/jpeg", createdAt: stamp },
      { id: "safe", sourceMessageId: "other", fileName: "保留", byteSize: 2, mimeType: "image/jpeg", createdAt: stamp },
    ];
    const filtered = visibleSearch({ messages: [reply("old")], files }, state().recalledMessageIds);
    expect(filtered).toEqual({ messages: [], files: [files[1]] });
  });

  it("uses the visible tail for an unopened legacy summary with no local rows, without inserting history", () => {
    recall("tail", {
      unreadCount: 0, firstUnreadMessageId: null,
      latestMessages: [row("early"), row("tail"), { ...row("hidden"), hiddenByCurrentUser: true }],
    });
    expect(state().conversations.room).toMatchObject({
      lastMessageId: "tail", lastMessageText: "消息已撤回", unreadCount: 0, mentionCount: 0,
    });
    expect(state().messagesByConv.room).toBeUndefined();
    expect(protectSummary(room, state().conversations.room, [], state().recalledMessageIds).lastMessageText).toBe("消息已撤回");
  });

  it("applies server unread counters but preserves a different latest message in an unopened legacy conversation", () => {
    recall("early", { latestMessages: [row("early"), row("later")], unreadCount: 1, mentionCount: 0 });
    expect(state().conversations.room).toMatchObject({ lastMessageText: room.lastMessageText, unreadCount: 1, mentionCount: 0 });
    recall("hidden", { latestMessages: [{ ...row("hidden"), hiddenByCurrentUser: true }] });
    expect(state().conversations.room.lastMessageText).toBe(room.lastMessageText);
  });

  it("redacts pages, quote targets and root previews that arrive after the corresponding recall", async () => {
    const stale = deferred<{ messages: Array<Record<string, unknown>> }>();
    vi.spyOn(mobileApi, "listMessages").mockReturnValueOnce(stale.promise);
    const request = state().loadConversationMessages(room.id);
    recall("old");
    state().applyRealtimeEvent({ type: "message.created", payload: { message: row("old") } });
    expect(state().messagesByConv.room).toBeUndefined();
    stale.resolve({ messages: [
      { ...row("root"), threadReplyCount: 2, threadPreviewReplies: topic.replies },
      { ...row("old"), attachments: [{ id: "image", fileName: "原附件", mimeType: "image/jpeg", url: "/image", byteSize: 1 }] },
      { ...row("quote"), replyToId: "old" },
    ] });
    await request;
    const rows = state().messagesByConv.room;
    expect(rows.find((m) => m.id === "quote")?.replyToId).toBe("old");
    expect(rows.find((m) => m.id === "old")).toMatchObject({ plainText: "消息已撤回", attachments: undefined });
    expect(rows.find((m) => m.id === "root")?.threadPreviewReplies?.map((m) => m.id)).toEqual(["keep"]);
    expect(JSON.stringify(rows)).not.toMatch(/原文old|原附件/);
  });

  it("purges the offline message and summary immediately, including an already scheduled cache write", () => {
    vi.useFakeTimers();
    const cacheOwner = "verified";
    useWorkspaceStore.setState({
      cacheOwner, conversations: { room: { ...room, lastMessageId: "old", lastMessageText: "原文old" } },
      messagesByConv: { room: [row("old")] },
    });
    vi.advanceTimersByTime(250);
    expect(JSON.stringify(readWorkspaceCache("messages", cacheOwner))).toContain("原文old");
    useWorkspaceStore.setState({ messagesByConv: { room: [row("old"), row("keep")] } });
    recall("old");
    for (const kind of ["shell", "messages"] as const) {
      const value = JSON.stringify(readWorkspaceCache(kind, cacheOwner));
      expect(value).toContain(kind === "shell" ? "同事 撤回了一条消息" : "消息已撤回");
      expect(value).not.toContain("原文old");
    }
    vi.advanceTimersByTime(500);
    expect(JSON.stringify(readWorkspaceCache("messages", cacheOwner))).not.toContain("原文old");
  });

  it("purges visible search and gallery rows, including stale subsequent pages, without shifting offsets", async () => {
    const first = Array.from({ length: 20 }, (_, index) => ({
      ...reply(String(index)), threadRootId: index < 2 ? "root" : "other",
    }));
    const file = (id: string, root = "root") => ({
      id, fileName: "附件" + id, mimeType: "image/jpeg", byteSize: 1, sourceMessageId: id, threadRootId: root, createdAt: stamp,
    });
    const searchPage = deferred<{ messages: ThreadReplyItem[]; files: ReturnType<typeof file>[] }>();
    const galleryPage = deferred<{ items: ReturnType<typeof file>[]; hasMore: boolean }>();
    const search = vi.spyOn(mobileApi, "search")
      .mockResolvedValueOnce({ messages: first, files: [file("0"), file("1")] })
      .mockReturnValueOnce(searchPage.promise);
    const gallery = vi.spyOn(mobileApi, "listConversationMedia")
      .mockResolvedValueOnce({ items: [file("0"), file("1")], hasMore: true })
      .mockReturnValueOnce(galleryPage.promise);
    const { result } = renderHook(() => ({
      search: useWorkspaceSearch("原文", "all", "room"), gallery: useConversationMedia("room"),
    }));
    await waitFor(() => expect(result.current.search.status).toBe("ready"), { timeout: 3500 });
    expect(result.current.gallery.items).toHaveLength(2);
    act(() => recall("0"));
    expect(result.current.search.matches.messages).toHaveLength(19);
    expect(result.current.search.matches.files.map((f) => f.id)).toEqual(["1"]);
    expect(result.current.gallery.items.map((f) => f.id)).toEqual(["1"]);
    act(() => {
      void result.current.search.loadMore("messages");
      result.current.gallery.more();
    });
    expect(search).toHaveBeenLastCalledWith("原文", "messages", expect.objectContaining({ offset: 20 }));
    expect(gallery).toHaveBeenLastCalledWith("room", "all", 40, 2);
    act(() => recall("root"));
    await act(async () => {
      searchPage.resolve({ messages: [reply("late")], files: [] });
      galleryPage.resolve({ items: [file("late"), file("safe", "other")], hasMore: false });
    });
    expect(result.current.search.matches.messages).toEqual(first.slice(2));
    expect(result.current.search.matches.files).toEqual([]);
    expect(result.current.gallery.items.map((f) => f.id)).toEqual(["safe"]);
  });

  it("removes locally recalled text from the timeline while preserving the sender's deliberate re-edit action", async () => {
    useWorkspaceStore.setState({ messagesByConv: { room: [{ ...row("root"), senderId: "me" }] } });
    vi.spyOn(mobileApi, "recallMessage").mockResolvedValue({});
    await state().recallWorkspaceMessage(room.id, "root");
    expect(state().messagesByConv.room[0].plainText).toBe("消息已撤回");
    expect(state().threadsByRootId.root).toBeUndefined();
    expect(state().recalledDrafts.root?.text).toBe("原文root");
    expect(state().conversations.room.lastMessageText).toBe("你撤回了一条消息");
  });
});
