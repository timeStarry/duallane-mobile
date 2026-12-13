import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThreadAndDetailSheets } from "@/screens/ThreadAndDetailSheets";
import { ApiClientError, mobileApi, type SearchFileHit, type ThreadReplyItem } from "@/shared/api";
import { hasMobileDrafts } from "@/shared/activity";
import { useConversationMedia } from "@/shared/use-conversation-media";
import { useNavStore } from "@/store/nav-store";
import { useWorkspaceStore, type V1Conversation, type V1Message } from "@/store/workspace-store";

const room: V1Conversation = {
  id: "room", title: "周五例会", kind: "group", memberIds: ["me", "peer"],
  unreadCount: 0, mentionCount: 0, pinnedMessageIds: [],
};
const stamp = "2026-12-12T08:00:00Z";
const root = (id: string): V1Message => ({
  id, plainText: "周五计划 " + id, senderId: "peer", senderName: "林", createdAt: stamp, reactions: {},
  conversationId: "room", threadReplyCount: 1,
});
const reply = (id: string, topic = "r1"): ThreadReplyItem => ({
  id, plainText: "回复内容 " + id, authorId: "peer", authorName: "小溪", conversationId: "room",
  threadRootId: topic, createdAt: stamp, alsoSendToChannel: false,
});
const thread = (id: string, ...replies: ThreadReplyItem[]) => ({
  rootMessageId: id, replyCount: replies.length, replies,
});
const file = (id: string): SearchFileHit => ({
  id, fileName: id + ".pdf", createdAt: stamp, sourceMessageId: "m", mimeType: "application/pdf", byteSize: 400,
});
const nav = useNavStore.getState;
const state = useWorkspaceStore.getState;

describe("topic and media continuity", () => {
  beforeEach(() => {
    useNavStore.setState({ ...useNavStore.getInitialState(), activeChatId: "room" }, true);
    useWorkspaceStore.setState({
      ...useWorkspaceStore.getInitialState(), currentUser: { id: "me", role: "member", displayName: "我" },
      conversations: { room }, conversationOrder: ["room"],
      messagesByConv: { room: [root("r1"), root("r2")] },
    }, true);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useNavStore.setState(useNavStore.getInitialState(), true);
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
  });

  it("opens the matching reply, retains IME input, and preserves the following edit while a send is pending", async () => {
    nav().setThreadRootId("r1", "hit");
    const fetch = vi.spyOn(mobileApi, "getThread").mockResolvedValue(thread("r1", reply("hit")));
    let finish!: (value: ThreadReplyItem) => void;
    const send = vi.spyOn(mobileApi, "replyThread").mockImplementation(() => new Promise((done) => { finish = done; }));
    render(<StrictMode><ThreadAndDetailSheets /></StrictMode>);
    const hit = await screen.findByText("回复内容 hit");
    await waitFor(() => expect(hit.closest("[data-thread-reply]")).toHaveAttribute("aria-current", "true"));
    expect(fetch).toHaveBeenCalledTimes(1);
    const editor = screen.getByRole("textbox", { name: "回复话题" });
    fireEvent.change(editor, { target: { value: "  先发  " } });
    fireEvent.keyDown(editor, { key: "Enter", keyCode: 229, isComposing: true });
    expect(send).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("checkbox", { name: "同时发送到主会话" }));
    fireEvent.keyDown(editor, { key: "Enter" });
    fireEvent.keyDown(editor, { key: "Enter" });
    expect(send).toHaveBeenCalledExactlyOnceWith("r1", "先发", true);
    fireEvent.change(editor, { target: { value: "后来写的" } });
    await act(async () => finish(reply("new")));
    expect(editor).toHaveValue("后来写的");
    expect(state().threadsByRootId.r1.replies.map((r) => r.id)).toEqual(["hit", "new"]);
  });

  it("keeps a rejected thread draft private until the sender explicitly changes its audience", async () => {
    nav().setThreadRootId("r1");
    vi.spyOn(mobileApi, "getThread").mockResolvedValue(thread("r1", reply("hit")));
    const send = vi.spyOn(mobileApi, "replyThread")
      .mockRejectedValueOnce(new ApiClientError("v1.thread_retention", "conflict", 409))
      .mockResolvedValueOnce({ ...reply("new"), alsoSendToChannel: true });
    render(<ThreadAndDetailSheets />);
    const editor = await screen.findByRole("textbox", { name: "回复话题" });
    const share = screen.getByRole("checkbox", { name: "同时发送到主会话" });
    const submit = screen.getByRole("button", { name: "发送话题回复" });
    fireEvent.change(editor, { target: { value: "先核对一下" } });
    fireEvent.click(submit);
    expect(await screen.findByRole("alert")).toHaveTextContent("回复未发送。会话已达保留上限");
    expect(send).toHaveBeenCalledExactlyOnceWith("r1", "先核对一下", false);
    expect(editor).toHaveValue("先核对一下");
    expect(share).not.toBeChecked();
    fireEvent.click(share);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
    fireEvent.click(submit);
    await waitFor(() => expect(editor).toHaveValue(""));
    expect(send).toHaveBeenLastCalledWith("r1", "先核对一下", true);
  });

  it("retries failed requests, scopes drafts to their topic and forgets them on removal", async () => {
    nav().setThreadRootId("r1");
    vi.spyOn(mobileApi, "getThread").mockRejectedValueOnce(new Error("offline")).mockImplementation(
      async (id) => thread(id, reply("loaded-" + id, id)),
    );
    vi.spyOn(mobileApi, "replyThread").mockRejectedValueOnce(new Error("offline"));
    render(<ThreadAndDetailSheets />);
    fireEvent.click(await screen.findByText("重试"));
    await screen.findByText("回复内容 loaded-r1");
    const input = () => screen.getByRole("textbox", { name: "回复话题" });
    fireEvent.change(input(), { target: { value: "下周再讨论" } });
    fireEvent.click(screen.getByRole("button", { name: "发送话题回复" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("未确认发送成功");
    expect(input()).toHaveValue("下周再讨论");
    act(() => nav().setThreadRootId("r2"));
    await screen.findByText("回复内容 loaded-r2");
    expect(input()).toHaveValue("");
    act(() => nav().setThreadRootId("r1"));
    await screen.findByText("回复内容 loaded-r1");
    expect(input()).toHaveValue("下周再讨论");
    expect(hasMobileDrafts()).toBe(true);
    act(() => state().applyRealtimeEvent({ type: "conversation.member_removed", conversationId: "room",
      payload: { userId: "me", conversationId: "room" } }));
    expect(nav().threadRootId).toBeNull();
    expect(hasMobileDrafts()).toBe(false);
  });

  it("coalesces root updates and hides recalled roots without losing the draft on refresh", async () => {
    nav().setThreadRootId("r1");
    const getThread = vi.spyOn(mobileApi, "getThread").mockResolvedValueOnce(thread("r1", reply("hit")))
      .mockResolvedValue(thread("r1", reply("hit"), reply("next"), reply("latest")));
    render(<ThreadAndDetailSheets />);
    await screen.findByText("回复内容 hit");
    const editor = screen.getByRole("textbox", { name: "回复话题" });
    fireEvent.change(editor, { target: { value: "我在写" } });
    for (const count of [2, 3]) {
      act(() => useWorkspaceStore.setState({ messagesByConv: { room: [{ ...root("r1"), threadReplyCount: count }] } }));
    }
    await screen.findByText("回复内容 latest", {}, { timeout: 3600 });
    expect(getThread).toHaveBeenCalledTimes(2);
    expect(editor).toHaveValue("我在写");
    act(() => useWorkspaceStore.setState({ messagesByConv: { room: [{ ...root("r1"), recalledAt: stamp }] } }));
    expect(screen.getByText("原消息已不可用")).toBeVisible();
    expect(screen.queryByText("回复内容 hit")).toBeNull();
    expect(hasMobileDrafts()).toBe(false);
  });

  it("uses preview routes only for supported images in conversation details and preserves the source topic", async () => {
    nav().setChatDetailOpen(true);
    vi.spyOn(mobileApi, "listConversationMedia").mockResolvedValue({
      items: [
        { ...file("poster"), fileName: "海报.avif", mimeType: "IMAGE/AVIF", threadRootId: "r1" },
        { ...file("vector"), fileName: "原稿.svg", mimeType: "image/svg+xml" },
        { ...file("photo"), fileName: "照片.bmp", mimeType: "image/bmp" },
      ], hasMore: false,
    });
    render(<ThreadAndDetailSheets />);
    fireEvent.click(screen.getByRole("button", { name: "媒体与文件" }));
    const poster = await screen.findByAltText("海报.avif");
    expect(poster.getAttribute("src")).toMatch(/\/files\/poster\/preview$/);
    expect(screen.queryByAltText("原稿.svg")).toBeNull();
    expect(screen.getByRole("button", { name: "保存文件 原稿.svg" })).toBeEnabled();
    fireEvent.click(poster);
    expect(nav().lightboxMedia?.source).toEqual({ conversationId: "room", messageId: "m", threadRootId: "r1" });
    expect(nav().lightboxMedia?.favoriteInput).toBeUndefined();
    act(() => nav().setLightboxMedia(null));
    fireEvent.click(screen.getByAltText("照片.bmp"));
    expect(nav().lightboxMedia?.favoriteInput).toEqual({ messageId: "m", attachmentId: "photo" });
  });

  it("removes both loaded and remotely listed thumbnails when a snapshot hides a topic root", async () => {
    const replyWithImage = { ...root("reply"), threadRootId: "r1", attachments: [
      { id: "local", fileName: "本地.png", mimeType: "image/png", url: "/preview", downloadUrl: "/download", byteSize: 18 },
    ] };
    useWorkspaceStore.setState({ messagesByConv: { room: [root("r1"), replyWithImage] } });
    nav().setChatDetailOpen(true);
    vi.spyOn(mobileApi, "listConversationMedia").mockResolvedValue({
      items: [{ ...file("remote"), fileName: "历史.png", mimeType: "image/png", threadRootId: "r1" }], hasMore: false,
    });
    render(<ThreadAndDetailSheets />);
    fireEvent.click(screen.getByRole("button", { name: "媒体与文件" }));
    expect(await screen.findByAltText("历史.png")).toBeVisible();
    expect(screen.getByAltText("本地.png")).toBeVisible();
    act(() => useWorkspaceStore.setState({
      messagesByConv: { room: [{ ...root("r1"), hiddenByCurrentUser: true }, replyWithImage] },
    }));
    expect(screen.queryByAltText("本地.png")).toBeNull();
    expect(screen.queryByAltText("历史.png")).toBeNull();
  });

  it("does not offer failed or sending rows as confirmed gallery sources", async () => {
    const pending = (status: "sending" | "failed"): V1Message => ({
      ...root("opt_" + status), status, attachments: [{
        id: status, fileName: status + ".png", mimeType: "image/png", url: "/preview", downloadUrl: "/download", byteSize: 18,
      }],
    });
    useWorkspaceStore.setState({ messagesByConv: { room: [pending("sending"), pending("failed")] } });
    nav().setChatDetailOpen(true);
    vi.spyOn(mobileApi, "listConversationMedia").mockResolvedValue({ items: [], hasMore: false });
    render(<ThreadAndDetailSheets />);
    fireEvent.click(screen.getByRole("button", { name: "媒体与文件" }));
    expect(await screen.findByText("当前会话暂无图片或文件")).toBeVisible();
  });

  it("keeps successful media pages, advances by received rows and ignores a late response for another room", async () => {
    let finish!: (page: { items: SearchFileHit[]; hasMore: boolean }) => void;
    const fetch = vi.spyOn(mobileApi, "listConversationMedia")
      .mockImplementationOnce(() => new Promise((done) => { finish = done; }))
      .mockResolvedValueOnce({ items: [file("a"), file("a")], hasMore: true })
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ items: [file("b")], hasMore: false });
    const { result, rerender } = renderHook((id) => useConversationMedia(id), {
      initialProps: "old", wrapper: StrictMode,
    });
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    rerender("new");
    await waitFor(() => expect(result.current.items).toHaveLength(1));
    await act(async () => finish({ items: [file("late")], hasMore: false }));
    expect(result.current.items[0].id).toBe("a");
    await act(async () => result.current.more());
    expect(result.current.failed).toBe(true);
    expect(result.current.items).toHaveLength(1);
    await act(async () => result.current.more());
    expect(result.current.items.map((item) => item.id)).toEqual(["a", "b"]);
    expect(fetch).toHaveBeenLastCalledWith("new", "all", 40, 2);
    expect(result.current.hasMore).toBe(false);
  });
});
