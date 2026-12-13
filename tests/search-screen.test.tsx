import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SearchReturnButton } from "@/components/SearchReturnButton";
import { SearchScreen } from "@/screens/SearchScreen";
import { mobileApi, type SearchResponse } from "@/shared/api";
import { useWorkspaceStore } from "@/store/workspace-store";
import { useNavStore } from "@/store/nav-store";

const hit = (id: string, plainText: string, threadRootId?: string) => ({
  id, plainText, threadRootId, conversationId: "room", authorId: "other",
  authorName: "小满", createdAt: "2026-12-01T12:00:00Z",
});
const batch = (q: string): SearchResponse => ({
  messages: Array.from({ length: 20 }, (_, i) => hit(q + i, q + "记录" + i)), files: [],
});

function typeQuery(text: string) {
  fireEvent.change(screen.getByRole("textbox"), { target: { value: text } });
}

describe("mobile search results belong to one request and scope", () => {
  beforeEach(() => {
    useNavStore.setState({ ...useNavStore.getInitialState(), searchOpen: true }, true);
    useWorkspaceStore.setState({
      ...useWorkspaceStore.getInitialState(),
      authStatus: "authenticated",
      currentUser: { id: "me", role: "member", displayName: "小禾" },
      conversationOrder: ["room"],
      messagesByConv: { room: [{
        id: "source23", conversationId: "room", senderId: "other", senderName: "小满",
        plainText: "周报校对", createdAt: "2026-12-01T12:00:00Z", reactions: {},
      }] },
      conversations: {
        room: { id: "room", kind: "group", title: "周五例会", memberIds: ["me", "other"],
          unreadCount: 0, mentionCount: 0, pinnedMessageIds: [] },
      },
    }, true);
    vi.spyOn(mobileApi, "search").mockResolvedValue({ messages: [], files: [] });
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useNavStore.setState(useNavStore.getInitialState(), true);
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
  });

  it("discards an old second page and hides stale matches before debouncing", async () => {
    let finish!: (result: SearchResponse) => void;
    vi.mocked(mobileApi.search)
      .mockResolvedValueOnce(batch("旧"))
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce({ messages: [hit("new", "新行程")], files: [] });
    render(<StrictMode><SearchScreen /></StrictMode>);
    typeQuery("旧");
    fireEvent.click(await screen.findByText("加载更多消息"));
    typeQuery("新");
    expect(screen.queryByText("加载更多消息")).not.toBeInTheDocument();
    await waitFor(() => expect(document.body).toHaveTextContent("新行程"));
    await act(async () => finish({ messages: [hit("late", "错页结果")], files: [] }));
    expect(document.body).not.toHaveTextContent("错页结果");
    expect(document.body).toHaveTextContent("新行程");
  });

  it("separates errors from no results and retries the same query", async () => {
    vi.mocked(mobileApi.search).mockRejectedValueOnce(new Error("offline"));
    render(<SearchScreen />);
    typeQuery("出差");
    fireEvent.click(await screen.findByRole("button", { name: "重试" }));
    await waitFor(() => expect(document.body).toHaveTextContent("没有找到"));
    expect(screen.getByRole("textbox")).toHaveValue("出差");
    expect(mobileApi.search).toHaveBeenCalledTimes(2);
    act(() => useNavStore.getState().setSearchOpen(false));
    act(() => useNavStore.getState().setSearchOpen(true));
    expect(screen.getByRole("textbox")).toHaveValue("");
  });

  it("retains earlier matches on page failure and increments offsets by received rows", async () => {
    vi.mocked(mobileApi.search).mockResolvedValueOnce(batch("原"))
      .mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({
        messages: [hit("原19", "重复项"), ...batch("后").messages.slice(1)], files: [],
      });
    render(<SearchScreen />);
    typeQuery("原");
    fireEvent.click(await screen.findByText("加载更多消息"));
    const retry = await screen.findByText("重试加载消息");
    expect(retry).toHaveRole("button");
    fireEvent.click(retry);
    await waitFor(() => expect(document.body).toHaveTextContent("后记录19"));
    expect(document.body).not.toHaveTextContent("重复项");
    expect(document.body).toHaveTextContent("原记录19");
    fireEvent.click(await screen.findByText("加载更多消息"));
    await waitFor(() => expect(vi.mocked(mobileApi.search).mock.calls.map((args) => args[2]?.offset)).toEqual([0, 20, 20, 40]));
  });

  it("drops results for a membership revoked during the request", async () => {
    let finish!: (page: SearchResponse) => void;
    vi.mocked(mobileApi.search).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    render(<SearchScreen />);
    typeQuery("旧");
    await waitFor(() => expect(mobileApi.search).toHaveBeenCalledTimes(1));
    await act(async () => {
      useWorkspaceStore.getState().applyRealtimeEvent({ type: "conversation.member_removed",
        payload: { conversationId: "room", userId: "me" } });
      finish({ messages: [hit("old", "旧会话内容")], files: [
        { id: "f", conversationId: "room", sourceMessageId: "old", fileName: "旧附件.txt",
          byteSize: 3, mimeType: "text/plain", createdAt: "2026-12-01T12:00:00Z" },
      ] });
    });
    expect(document.body).not.toHaveTextContent("旧会话内容");
    expect(document.body).not.toHaveTextContent("旧附件.txt");
    expect(document.body).toHaveTextContent("没有找到");
  });

  it("opens a thread-only hit at its parent and selects the reply", async () => {
    vi.mocked(mobileApi.search).mockResolvedValueOnce({ messages: [hit("child", "周报校对", "parent")], files: [] });
    const jump = vi.fn();
    useWorkspaceStore.setState({ jumpToMessage: jump });
    render(<SearchScreen />);
    typeQuery("周报");
    fireEvent.click(await screen.findByRole("button", { name: /小满/ }));
    expect(jump).toHaveBeenCalledWith("room", "parent");
    expect(useNavStore.getState()).toMatchObject({ searchOpen: false, threadRootId: "parent", threadReplyId: "child" });
  });

  it("limits mixed responses to the selected kind and the requested conversation", async () => {
    const room = useWorkspaceStore.getState().conversations.room;
    useWorkspaceStore.setState({ conversations: { room, other: { ...room, id: "other", title: "另一个群" } } });
    const file = { id: "pdf", fileName: "周报.pdf", mimeType: "application/pdf", byteSize: 2048,
      conversationId: "room", sourceMessageId: "source23", createdAt: "2026-12-01T12:00:00Z" };
    vi.mocked(mobileApi.search).mockResolvedValue({
      messages: [hit("one", "周报正文"), { ...hit("two", "其他群的周报"), conversationId: "other" }],
      files: [file, { ...file, id: "other", conversationId: "other", fileName: "其他群的周报.pdf" }],
    });
    useNavStore.getState().openSearchInConversation("room");
    render(<SearchScreen />);
    fireEvent.click(screen.getByRole("radio", { name: "文件" }));
    typeQuery("周报");
    expect(await screen.findByRole("button", { name: /周报\.pdf/ })).toBeVisible();
    expect(document.querySelectorAll("[data-search-anchor]")).toHaveLength(1);
    fireEvent.click(screen.getByRole("radio", { name: "消息" }));
    expect(await screen.findByRole("button", { name: /周报正文/ })).toBeVisible();
    expect(document.querySelectorAll("[data-search-anchor]")).toHaveLength(1);
    fireEvent.click(screen.getByRole("radio", { name: "全部" }));
    expect(await screen.findByRole("button", { name: /周报正文/ })).toBeVisible();
    expect(document.querySelectorAll("[data-search-anchor]")).toHaveLength(2);
  });

  it("offers the next raw offset when every hit on the first page has been recalled", async () => {
    const page = batch("旧");
    useWorkspaceStore.setState({ recalledMessageIds: new Map(page.messages.map((row) => [row.id, "now"])) });
    vi.mocked(mobileApi.search).mockResolvedValueOnce(page)
      .mockResolvedValueOnce({ messages: [hit("new", "余下的记录")], files: [] });
    render(<SearchScreen />);
    typeQuery("记录");
    fireEvent.click(await screen.findByRole("button", { name: "加载更多消息" }));
    expect(await screen.findByRole("button", { name: /余下的记录/ })).toBeVisible();
    expect(mobileApi.search).toHaveBeenLastCalledWith("记录", "messages", expect.objectContaining({ offset: 20 }));
  });

  it("returns to the selected file and scope after paging without retaining stale results", async () => {
    const files = Array.from({ length: 26 }, (_, i) => ({
      id: "file" + i, fileName: "周报" + i + ".pdf", mimeType: "application/pdf", byteSize: 2048,
      conversationId: "room", sourceMessageId: "source" + i, createdAt: "2026-12-01T12:00:00Z",
    }));
    vi.mocked(mobileApi.search).mockImplementation(async (_, kind, options) => {
      const offset = options?.offset || 0;
      return { messages: [], files: kind === "files" ? files.slice(offset, offset + (options?.limit || 20)) : [] };
    });
    useNavStore.getState().openChat("room");
    useNavStore.getState().openSearchInConversation("room");
    render(<StrictMode><SearchScreen /><SearchReturnButton /></StrictMode>);
    fireEvent.click(screen.getByRole("radio", { name: "文件" }));
    typeQuery("周报");
    fireEvent.click(await screen.findByText("加载更多文件"));
    const selected = (await screen.findByText("23.pdf")).closest("button")!;
    expect(selected).toHaveAccessibleName(/周报23\.pdf/);
    expect(selected).toHaveTextContent("2.0 KB");
    expect(selected).toHaveTextContent("定位原消息");
    expect(selected).not.toHaveTextContent("周五例会");
    fireEvent.click(selected);
    const back = await screen.findByRole("button", { name: "返回搜索结果" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    act(() => useWorkspaceStore.setState({ recalledMessageIds: new Map([["source22", "now"]]) }));
    fireEvent.click(back);
    expect(screen.getByRole("textbox")).toHaveValue("周报");
    expect(screen.getByRole("radio", { name: "文件" })).toBeChecked();
    expect(screen.getByLabelText("取消限定会话 周五例会")).toBeInTheDocument();
    expect((await screen.findByText("23.pdf")).closest("button")).toHaveFocus();
    expect(screen.queryByText("22.pdf")).not.toBeInTheDocument();
    expect(mobileApi.search).toHaveBeenLastCalledWith("周报", "files",
      expect.objectContaining({ conversationId: "room", offset: 0, limit: 40 }));
    act(() => { useNavStore.getState().popBack(); });
    expect(screen.queryByRole("button", { name: "返回搜索结果" })).not.toBeInTheDocument();
    act(() => useNavStore.getState().setSearchOpen(true));
    expect(screen.getByRole("textbox")).toHaveValue("");
    expect(screen.getByRole("radio", { name: "全部" })).toBeChecked();
  });

  it("keeps a single return path in a thread, including when the old hit disappeared", async () => {
    vi.mocked(mobileApi.search)
      .mockResolvedValueOnce({ messages: [], files: [{
        id: "f", fileName: "周报.pdf", threadRootId: "source23", conversationId: "room", sourceMessageId: "reply",
        byteSize: 123, createdAt: "2026-12-01T12:00:00Z", mimeType: "application/pdf",
      }] })
      .mockResolvedValueOnce({ messages: [hit("next", "周报修订")], files: [] });
    render(<><SearchScreen /><SearchReturnButton /><SearchReturnButton thread /></>);
    typeQuery("周报");
    const selected = await screen.findByRole("button", { name: /周报\.pdf/ });
    expect(selected).toHaveTextContent("周五例会");
    expect(selected).toHaveTextContent("查看话题");
    fireEvent.click(selected);
    expect(useNavStore.getState()).toMatchObject({ activeChatId: "room", threadRootId: "source23", threadReplyId: "reply" });
    fireEvent.click(screen.getByRole("button", { name: "返回搜索结果" }));
    await waitFor(() => expect(document.body).toHaveTextContent("周报修订"));
    expect(document.body).not.toHaveTextContent("周报.pdf");
    expect(screen.getByRole("textbox")).toHaveValue("周报");
    expect(screen.queryByRole("button", { name: /取消限定会话/ })).not.toBeInTheDocument();
  });

  it.each(["close", "direct", "account", "access", "other chat", "new search"])(
    "forgets the previous search on %s", async (reason) => {
      vi.mocked(mobileApi.search).mockResolvedValueOnce({ messages: [hit("source23", "周报校对")], files: [] });
      render(<><SearchScreen /><SearchReturnButton /></>);
      typeQuery("周报");
      fireEvent.click(await screen.findByRole("button", { name: /周五例会/ }));
      expect(await screen.findByRole("button", { name: "返回搜索结果" })).toBeInTheDocument();
      const nav = useNavStore.getState();
      if (reason === "close") fireEvent.click(screen.getByRole("button", { name: "关闭搜索返回栏" }));
      if (reason === "direct") act(() => { nav.setDirectOverlayOpen(true); nav.setDirectOverlayOpen(false); });
      if (reason === "account") act(() => useWorkspaceStore.setState((s) => ({ sessionEpoch: s.sessionEpoch + 1 })));
      if (reason === "access") act(() => useWorkspaceStore.setState({ conversations: {} }));
      if (reason === "other chat") act(() => { nav.openChat("second"); nav.openChat("room"); });
      if (reason === "new search") act(() => nav.setSearchOpen(true));
      expect(screen.queryByRole("button", { name: "返回搜索结果" })).not.toBeInTheDocument();
      act(() => nav.setSearchOpen(true));
      expect(screen.getByRole("textbox")).toHaveValue("");
    },
  );
});
