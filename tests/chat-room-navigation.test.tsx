import React, { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatRoomScreen } from "@/screens/ChatRoomScreen";
import { mobileApi } from "@/shared/api";
import { nativeBridge } from "@/native/bridge";
import { useWorkspaceStore, type V1Message } from "@/store/workspace-store";
import { useNavStore } from "@/store/nav-store";
import { useThemeStore } from "@/shared/theme-store";
import { hasMobileDrafts } from "@/shared/activity";
import { useUpdateStore } from "@/shared/updater";

vi.mock("@/components/MessageItem", () => ({
  isMessageEffectivelyCollapsed: () => false,
  MessageItem: ({ msg }: { msg: V1Message }) => <article id={`msg-${msg.id}`}>{msg.plainText}</article>,
}));
vi.mock("@/components/StickerDrawer", () => ({
  StickerDrawer: ({ open, onInsertToken }: { open: boolean; onInsertToken: (token: string) => void }) =>
    open ? <button onClick={() => onInsertToken("😀")}>插入笑脸</button> : null,
}));
vi.mock("@/components/BottomSheet", () => ({
  BottomSheet: ({ open, children }: { open: boolean; children: React.ReactNode }) => open ? <section>{children}</section> : null,
}));

const rawMessages = [
  { id: "old", authorId: "peer", authorName: "同名", plainText: "早先消息", kind: "user", createdAt: "2026-11-18T00:00:01Z" },
  { id: "own", authorId: "me", authorName: "我", plainText: "自己发送", kind: "user", createdAt: "2026-11-18T00:00:02Z" },
  { id: "new-1", authorId: "bot_twin", authorName: "同名", plainText: "第一条未读", kind: "bot", createdAt: "2026-11-18T00:00:03Z" },
  { id: "new-2", authorId: "peer", authorName: "同名", plainText: "第二条未读", kind: "user", createdAt: "2026-11-18T00:00:04Z" },
];

function incoming(id: string, createdAt = "2026-11-18T00:00:05Z") {
  useWorkspaceStore.getState().applyRealtimeEvent({
    type: "message.created",
    payload: { conversationId: "chat", message: {
      id, authorId: "peer", authorName: "同名", plainText: `实时消息 ${id}`,
      kind: "user", createdAt,
    } },
  });
}

describe("mobile conversation navigation", () => {
  it("keeps a staged OTA from reloading over a pending large paste", async () => {
    render(<ChatRoomScreen conversationId="chat" />);
    fireEvent.paste(screen.getByRole("combobox", { name: "消息输入框" }), {
      clipboardData: { getData: () => "尚未发送的长文本".repeat(5000) },
    });
    expect(hasMobileDrafts()).toBe(true);
    vi.spyOn(nativeBridge, "isNativeAndroid").mockReturnValue(true);
    vi.spyOn(nativeBridge, "downloadAndStageOta").mockResolvedValue({ ok: true, version: "1.1.0", bundleId: "paste-safe-bundle" });
    const apply = vi.spyOn(nativeBridge, "applyStagedOta").mockImplementation(() => {});
    useUpdateStore.setState({ latestRelease: { version: "1.1.0", tagName: "v1.1.0", title: "合成热更", notes: "", publishedAt: "", htmlUrl: "", apkUrl: "", apkName: "", apkSizeBytes: 0, source: "server",
      ota: { enabled: true, version: "1.1.0", bundleId: "paste-safe-bundle", minNativeVersionCode: 10051, byteSize: 100, sha256: "a".repeat(64), otaUrl: "https://example.test/ota.zip" } } });
    await act(async () => { await useUpdateStore.getState().performOtaUpdate(true); });
    expect(apply).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "忽略长文本提示" }));
    expect(hasMobileDrafts()).toBe(false);
    expect(apply).toHaveBeenCalledOnce();
  });
  beforeEach(() => {
    window.localStorage.clear();
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(1200);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(200);
    vi.spyOn(mobileApi, "listMessages").mockResolvedValue({ messages: rawMessages });
    vi.spyOn(mobileApi, "markConversationRead").mockResolvedValue({});
    vi.spyOn(mobileApi, "listConversationBotCommands").mockResolvedValue({ commands: [] });
    vi.spyOn(mobileApi, "sendConversationTyping").mockResolvedValue({ ok: true });
    vi.spyOn(mobileApi, "sendMessage").mockResolvedValue({ message: { id: "sent", authorId: "me", plainText: "已发送" } });
    vi.spyOn(nativeBridge, "clearConversationNotification").mockImplementation(() => {});
    vi.spyOn(nativeBridge, "haptic").mockImplementation(() => {});
    useThemeStore.setState({ reducedMotion: false });
    useNavStore.setState({ ...useNavStore.getInitialState(), activeChatId: "chat" });
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
    useWorkspaceStore.setState({
      currentUser: { id: "me", displayName: "我", role: "member" },
      members: {
        me: { id: "me", displayName: "我", role: "member" },
        peer: { id: "peer", displayName: "同名", role: "member" },
        bot_twin: { id: "bot_twin", displayName: "同名", role: "bot" },
      },
      conversations: { chat: {
        id: "chat", kind: "group", title: "测试群", unreadCount: 2, mentionCount: 0,
        pinnedMessageIds: [], memberIds: ["me", "peer", "bot_twin"],
      } },
      messagesByConv: { chat: [{
        id: "cache", conversationId: "chat", senderId: "peer", senderName: "同名", plainText: "旧缓存",
        createdAt: "2026-11-17T00:00:00Z", status: "read", reactions: {},
      }] },
      readingConversationId: null, activeIncomingIds: [], recalledMessageIds: new Map(),
      drafts: {}, editingMessageId: null, highlightedMessageId: null, historyTarget: null, typingByConv: {},
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function waitForInitialMessages() {
    const requests = vi.mocked(mobileApi.listMessages).mock.results;
    expect(requests.length).toBeGreaterThan(0);
    await act(async () => { await requests.at(-1)!.value; });
  }

  async function openChatWithDraft() {
    vi.spyOn(mobileApi, "listConversationThreads").mockResolvedValue({ threads: [] });
    vi.mocked(mobileApi.listConversationBotCommands).mockResolvedValue({ commands: [{ command: "/help", description: "帮助" }] });
    const view = render(<StrictMode><ChatRoomScreen conversationId="chat" /></StrictMode>);
    await waitForInitialMessages();
    await screen.findByRole("button", { name: "2 条新消息" });
    const input = screen.getByRole("combobox", { name: "消息输入框" });
    const nav = useNavStore.getState;
    const back = () => act(() => { expect(nav().popBack()).toBe(true); });
    const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
    fireEvent.change(input, { target: { value: "先别发" } });
    return { view, input, nav, back, click };
  }

  it("closes the external link, file and sticker layers in reverse order without leaving chat", async () => {
    const { input, nav, back, click } = await openChatWithDraft();
    click("表情与贴纸");
    click("发送图片或文件");
    act(() => { nav().setPendingExternalUrl("https://example.test"); });
    back();
    expect(nav().pendingExternalUrl).toBeNull();
    expect(screen.getByText("本地文件")).toBeInTheDocument();
    back();
    expect(screen.queryByText("本地文件")).not.toBeInTheDocument();
    expect(screen.getByText("插入笑脸")).toBeInTheDocument();
    back();
    expect(screen.queryByText("插入笑脸")).not.toBeInTheDocument();
    expect(nav().activeChatId).toBe("chat");
    expect(input).toHaveValue("先别发");
  });

  it("pops thread, reaction and text-selection layers before leaving the message", async () => {
    const { input, nav, back, click } = await openChatWithDraft();
    click("本会话话题列表");
    expect(screen.getByText(/本会话暂无活跃话题/)).toBeInTheDocument();
    back();
    expect(screen.queryByText(/本会话暂无活跃话题/)).not.toBeInTheDocument();
    act(() => { nav().setActionMessageId("old"); });
    click("更多表情回应");
    back();
    expect(screen.getByRole("button", { name: "更多表情回应" })).toHaveAttribute("aria-expanded", "false");
    click("选词复制");
    expect(screen.getByText("复制全文")).toBeInTheDocument();
    back();
    expect(screen.queryByText("复制全文")).not.toBeInTheDocument();
    expect(nav().activeChatId).toBe("chat");
    expect(input).toHaveValue("先别发");
  });

  it("dismisses command and mention lists and releases the hardware back handler on unmount", async () => {
    const { view, input, nav, back, click } = await openChatWithDraft();
    click("机器人指令");
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    back();
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    fireEvent.change(input, { target: { value: "先别发 @" } });
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    back();
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(nav().activeChatId).toBe("chat");
    expect(input).toHaveValue("先别发 @");
    click("发送图片或文件");
    view.unmount();
    back();
    expect(nav().activeChatId).toBeNull();
    expect(useWorkspaceStore.getState().drafts.chat.text).toBe("先别发 @");
  });

  it("replaces only the reply-owned mention, preserving hand-picked IDs, line breaks and indentation on cancel", async () => {
    const body = "  周六见\n  @同名 ";
    const manual = { userId: "bot_twin", label: "同名", start: 8, end: 11 };
    useWorkspaceStore.getState().setDraft("chat", body, "", [manual]);
    const view = render(<ChatRoomScreen conversationId="chat" />);
    await screen.findByRole("button", { name: "2 条新消息" });
    const reply = (id: string) => {
      act(() => { useNavStore.getState().setActionMessageId(id); });
      fireEvent.click(screen.getByRole("button", { name: "回复" }));
    };
    const draft = () => useWorkspaceStore.getState().drafts.chat;
    reply("old");
    expect(draft().text).toBe("@同名 " + body);
    expect(draft().mentions?.map((m) => [m.userId, m.start])).toEqual([["peer", 0], ["bot_twin", 12]]);
    reply("new-1");
    expect(draft()).toMatchObject({ text: body, replyToMessageId: "new-1", mentions: [manual] });
    reply("old");
    view.unmount();
    await act(async () => { render(<ChatRoomScreen conversationId="chat" />); });
    fireEvent.click(screen.getByRole("button", { name: "取消回复" }));
    expect(draft()).toMatchObject({ text: body, replyToMessageId: undefined, mentions: [manual] });
    expect(mobileApi.sendMessage).not.toHaveBeenCalled();
  });

  it("prepends or switches bot commands without losing the @ identity, body or reply", async () => {
    vi.mocked(mobileApi.listConversationBotCommands).mockResolvedValue({ commands: [
      { command: "/help", description: "帮助" }, { command: "status", description: "状态" },
    ] });
    useWorkspaceStore.getState().setDraft("chat", "@同名 查一下", "own", [
      { userId: "bot_twin", label: "同名", start: 0, end: 3 },
    ]);
    render(<ChatRoomScreen conversationId="chat" />);
    const button = await screen.findByRole("button", { name: "机器人指令" });
    await waitFor(() => expect(useWorkspaceStore.getState().readingConversationId).toBe("chat"));
    const input = screen.getByRole("combobox", { name: "消息输入框" });
    fireEvent.click(button);
    fireEvent.click(screen.getByRole("option", { name: /帮助/ }));
    expect(input).toHaveValue("/help @同名 查一下");
    fireEvent.click(button);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(useWorkspaceStore.getState().drafts.chat).toEqual({
      text: "/status @同名 查一下", replyToMessageId: "own",
      mentions: [{ userId: "bot_twin", label: "同名", start: 8, end: 11 }],
    });
    expect(input).toHaveFocus();
    expect(mobileApi.sendMessage).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "/tmp/deploy 前看一下" } });
    fireEvent.click(button);
    fireEvent.click(screen.getByRole("option", { name: /帮助/ }));
    expect(input).toHaveValue("/help /tmp/deploy 前看一下");
  });

  it("replaces a selected range with consecutive emoji without reopening the IME or moving a same-name mention", async () => {
    useWorkspaceStore.getState().setDraft("chat", "甲旧字乙 @同名 ", "own", [
      { userId: "bot_twin", label: "同名", start: 5, end: 8 },
    ]);
    render(<StrictMode><ChatRoomScreen conversationId="chat" /></StrictMode>);
    await screen.findByRole("button", { name: "2 条新消息" });
    const input = screen.getByRole<HTMLTextAreaElement>("combobox", { name: "消息输入框" });
    const toggle = screen.getByRole("button", { name: "表情与贴纸" });
    act(() => { input.focus(); });
    input.setSelectionRange(1, 3);
    fireEvent.pointerDown(toggle);
    input.blur();
    input.setSelectionRange(0, 0);
    fireEvent.click(toggle);
    fireEvent.click(screen.getByText("插入笑脸"));
    fireEvent.click(screen.getByText("插入笑脸"));
    expect(input).toHaveValue("甲😀😀乙 @同名 ");
    expect([input.selectionStart, input.selectionEnd]).toEqual([5, 5]);
    expect(input).not.toHaveFocus();
    expect(useWorkspaceStore.getState().drafts.chat).toMatchObject({
      replyToMessageId: "own", mentions: [{ userId: "bot_twin", start: 7, end: 10 }],
    });
    expect(mobileApi.sendMessage).not.toHaveBeenCalled();
  });

  it("keeps the last message visible through IME scroll-before-resize and preserves a clamped history anchor", async () => {
    let resize!: () => void;
    const observe = vi.fn();
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) { resize = callback; }
      observe = observe;
      disconnect() {}
    });
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(1697);
    const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(786);
    render(<StrictMode><ChatRoomScreen conversationId="chat" /></StrictMode>);
    await screen.findByRole("button", { name: "2 条新消息" });
    const list = screen.getByTestId("chat-message-scroll");
    expect(observe).toHaveBeenCalledWith(list);
    // The unread chip can render while the successful history request is still settling.
    await waitFor(() => expect(useWorkspaceStore.getState().readingConversationId).toBe("chat"));
    // Chromium dispatches scroll against the smaller list before delivering ResizeObserver.
    list.scrollTop = 926.86;
    height.mockReturnValue(405);
    fireEvent.scroll(list);
    act(() => resize());
    expect(list.scrollTop).toBeGreaterThanOrEqual(1292);
    expect(useWorkspaceStore.getState().readingConversationId).toBe("chat");
    expect(screen.queryByRole("button", { name: /回到底部/ })).not.toBeInTheDocument();

    list.scrollTop = 1040;
    fireEvent.scroll(list);
    vi.mocked(mobileApi.markConversationRead).mockClear();
    height.mockReturnValue(786);
    list.scrollTop = 911;
    act(() => resize());
    fireEvent.scroll(list);
    expect(useWorkspaceStore.getState().readingConversationId).toBeNull();
    act(() => { incoming("while-typing"); });
    expect(useWorkspaceStore.getState().conversations.chat.unreadCount).toBe(1);
    height.mockReturnValue(405);
    act(() => resize());
    expect(list.scrollTop).toBe(1040);
    expect(mobileApi.markConversationRead).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "回到底部，查看 1 条新消息" })).toBeVisible();

    list.scrollTop = 1292;
    await act(async () => { fireEvent.scroll(list); });
    expect(useWorkspaceStore.getState().readingConversationId).toBe("chat");
  });

  it("keeps following when a located result already shows the latest message", async () => {
    render(<ChatRoomScreen conversationId="chat" />);
    await screen.findByRole("button", { name: "2 条新消息" });
    const list = screen.getByTestId("chat-message-scroll");
    const row = document.getElementById("msg-old")!;
    vi.spyOn(row, "scrollIntoView").mockImplementation(() => { list.scrollTop = 1000; });
    act(() => { useWorkspaceStore.getState().jumpToMessage("chat", "old"); });
    fireEvent.scroll(list);
    expect(screen.queryByRole("button", { name: /回到底部/ })).not.toBeInTheDocument();
    act(() => { useWorkspaceStore.getState().clearHighlightedMessage(); });
    act(() => { incoming("after-near-search"); });
    await waitFor(() => expect(mobileApi.markConversationRead).toHaveBeenCalledWith("chat", "after-near-search"));
    expect(screen.queryByRole("button", { name: /回到底部/ })).not.toBeInTheDocument();
  });

  it("preserves a search result even if the keyboard changes size before scrollIntoView reports its scroll", async () => {
    let resize!: () => void;
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) { resize = callback; }
      observe() {}
      disconnect() {}
    });
    const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(500);
    render(<ChatRoomScreen conversationId="chat" />);
    await screen.findByRole("button", { name: "2 条新消息" });
    const list = screen.getByTestId("chat-message-scroll");
    const message = document.getElementById("msg-old")!;
    vi.spyOn(message, "scrollIntoView").mockImplementation(() => { list.scrollTop = 260; });
    act(() => { useWorkspaceStore.getState().jumpToMessage("chat", "old"); });
    expect(list.scrollTop).toBe(260);
    height.mockReturnValue(240);
    fireEvent.scroll(list);
    act(() => resize());
    expect(list.scrollTop).toBe(260);
    vi.mocked(mobileApi.markConversationRead).mockClear();
    act(() => { incoming("search-incoming"); });
    expect(useWorkspaceStore.getState().readingConversationId).toBeNull();
    expect(mobileApi.markConversationRead).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "回到底部，查看 1 条新消息" })).toBeVisible();
  });

  it("marks the first visible unread in place without a redundant upward action in a short room", async () => {
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(200);
    render(<StrictMode><ChatRoomScreen conversationId="chat" /></StrictMode>);
    const divider = await screen.findByRole("separator", { name: "以下为新消息" });
    expect(divider).toHaveTextContent("2 条");
    expect(divider).toHaveAccessibleDescription("2 条新消息");
    expect(divider.nextElementSibling).toBe(document.getElementById("msg-new-1"));
    expect(screen.queryByRole("button", { name: "2 条新消息" })).not.toBeInTheDocument();
    await waitFor(() => expect(mobileApi.markConversationRead).toHaveBeenCalledWith("chat", "new-2"));
    await act(async () => { incoming("new-3"); });
    expect(divider).toHaveTextContent("2 条");
    expect(useWorkspaceStore.getState().readingConversationId).toBe("chat");
  });

  it("retires the jump once the reader reaches the boundary and keeps the in-place marker", async () => {
    let seen!: (entries: Partial<IntersectionObserverEntry>[]) => void;
    const disconnect = vi.fn();
    vi.stubGlobal("IntersectionObserver", class {
      constructor(cb: typeof seen) { seen = cb; }
      observe() {}
      disconnect = disconnect;
    });
    render(<ChatRoomScreen conversationId="chat" />);
    const jump = await screen.findByRole("button", { name: "2 条新消息" });
    const divider = screen.getByRole("separator", { name: "以下为新消息" });
    act(() => seen([{ target: divider, isIntersecting: true, intersectionRatio: 0.4 }]));
    expect(jump).toBeVisible();
    act(() => seen([{ target: divider, isIntersecting: true, intersectionRatio: 1 }]));
    expect(jump).not.toBeInTheDocument();
    expect(divider).toBeVisible();
    expect(disconnect).toHaveBeenCalled();
  });

  it("keeps an out-of-window target reachable even when the loaded content fits", async () => {
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(200);
    useWorkspaceStore.setState((s) => ({ conversations: {
      ...s.conversations, chat: { ...s.conversations.chat, unreadCount: 5, firstUnreadMessageId: "outside" },
    } }));
    const go = vi.spyOn(useWorkspaceStore.getState(), "jumpToMessage").mockImplementation(() => {});
    render(<ChatRoomScreen conversationId="chat" />);
    const jump = await screen.findByRole("button", { name: "5 条新消息 · 当前可回看 3 条" });
    const divider = screen.getByRole("separator", { name: "当前可回看的新消息" });
    expect(divider).toHaveAccessibleDescription("当前可回看 3 条新消息");
    expect(divider.nextElementSibling).toBe(document.getElementById("msg-old"));
    fireEvent.click(jump);
    expect(go).toHaveBeenCalledWith("chat", "outside");
    expect(divider).toBeVisible();
  });

  it("loads the true unread start and updates this visit's count across a gap without counting a later arrival", async () => {
    const row = (n: number) => ({
      id: `entry-${n}`, authorId: "peer", authorName: "同名", plainText: `入场消息 ${n}`,
      kind: "user", creationSeq: n, createdAt: `2026-11-18T00:00:0${n}Z`,
    });
    useWorkspaceStore.setState((s) => ({
      conversations: { chat: { ...s.conversations.chat, unreadCount: 6, firstUnreadMessageId: "entry-1", lastReadSeq: 0 } },
      messagesByConv: {}, historyGapsByConv: {},
    }));
    vi.mocked(mobileApi.listMessages).mockResolvedValueOnce({ messages: [row(5), row(6)] })
      .mockResolvedValueOnce({ messages: [row(1), row(2)] })
      .mockResolvedValueOnce({ messages: [row(3), row(4), row(5)] });
    const moved = vi.fn();
    vi.stubGlobal("IntersectionObserver", class {
      observe() {}
      disconnect() {}
    });
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true, value(this: HTMLElement) { moved(this.id); },
    });
    try {
      render(<ChatRoomScreen conversationId="chat" />);
      const jump = await screen.findByRole("button", { name: "6 条新消息 · 当前可回看 2 条" });
      await act(async () => { incoming("later", "2026-11-18T00:00:07Z"); });
      expect(screen.getByRole("separator")).toHaveTextContent("当前可回看的新消息 · 2 条");
      fireEvent.click(jump);
      await waitFor(() => expect(moved).toHaveBeenCalledWith("msg-entry-1"));
      expect(mobileApi.listMessages).toHaveBeenCalledWith("chat", { around: "entry-1", limit: 80 });
      const line = screen.getByRole("separator");
      expect(line.nextElementSibling).toBe(document.getElementById("msg-entry-1"));
      expect(line).toHaveTextContent("当前可回看的新消息 · 4 条");
      await act(async () => {
        expect(await useWorkspaceStore.getState().loadHistoryGap("chat", "entry-2")).toBe(true);
        useWorkspaceStore.getState().clearHighlightedMessage();
      });
      expect(screen.getByRole("separator")).toHaveTextContent("以下为新消息 · 6 条");
      expect(screen.queryByRole("button", { name: /6 条新消息/u })).not.toBeInTheDocument();
    } finally {
      if (original) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", original);
      else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    }
  });

  it("advances the unread boundary on a recall without promoting older history or a newer arrival", async () => {
    useWorkspaceStore.setState((s) => ({
      historyGapsByConv: {}, conversations: { chat: { ...s.conversations.chat, firstUnreadMessageId: "new-1" } },
    }));
    render(<ChatRoomScreen conversationId="chat" />);
    await screen.findByRole("button", { name: "2 条新消息" });
    const recall = (messageId: string) => useWorkspaceStore.getState().applyRealtimeEvent({
      type: "message.recalled", payload: { conversationId: "chat", messageId },
    });
    await act(async () => { incoming("later"); recall("new-1"); });
    const divider = screen.getByRole("separator", { name: "以下为新消息" });
    expect(divider).toHaveTextContent("1 条");
    expect(divider.nextElementSibling).toBe(document.getElementById("msg-new-2"));
    expect(screen.getByRole("button", { name: "1 条新消息" })).toBeVisible();
    await act(async () => { recall("new-2"); });
    expect(screen.queryByRole("separator")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /条新消息/u })).not.toBeInTheDocument();
  });

  it("waits for an actual window after an empty first page and never counts the newer live row", async () => {
    useWorkspaceStore.setState((s) => ({
      conversations: { chat: { ...s.conversations.chat, lastMessageAt: rawMessages[3].createdAt } },
      messagesByConv: {},
    }));
    vi.mocked(mobileApi.listMessages).mockResolvedValueOnce({ messages: [] });
    render(<ChatRoomScreen conversationId="chat" />);
    await screen.findByText("还没有消息，发一句打个招呼吧。");
    expect(screen.queryByRole("separator")).not.toBeInTheDocument();
    await act(async () => { incoming("later"); });
    expect(screen.queryByRole("separator")).not.toBeInTheDocument();
    await act(async () => {
      expect(await useWorkspaceStore.getState().loadConversationMessages("chat", true)).toBe(true);
    });
    const line = screen.getByRole("separator", { name: "以下为新消息" });
    expect(line).toHaveTextContent("2 条");
    expect(line.nextElementSibling).toBe(document.getElementById("msg-new-1"));
  });

  it("abandons an unread jump recalled while the earlier page is in flight", async () => {
    let finish!: (value: { messages: typeof rawMessages }) => void;
    const delayed = new Promise<{ messages: typeof rawMessages }>((resolve) => { finish = resolve; });
    vi.mocked(mobileApi.listMessages).mockResolvedValueOnce({ messages: rawMessages.slice(2) }).mockReturnValueOnce(delayed);
    useWorkspaceStore.setState((s) => ({
      conversations: { chat: { ...s.conversations.chat, unreadCount: 3, firstUnreadMessageId: "old" } },
    }));
    render(<ChatRoomScreen conversationId="chat" />);
    await waitForInitialMessages();
    fireEvent.click(await screen.findByRole("button", { name: "3 条新消息 · 当前可回看 2 条" }));
    expect(useWorkspaceStore.getState().historyTarget?.state).toBe("loading");
    await act(async () => useWorkspaceStore.getState().applyRealtimeEvent({
      type: "message.recalled", payload: { conversationId: "chat", messageId: "old" },
    }));
    expect(useWorkspaceStore.getState().historyTarget).toBeNull();
    expect(useWorkspaceStore.getState().highlightedMessageId).toBeNull();
    await act(async () => { finish({ messages: rawMessages }); });
    expect(document.getElementById("msg-old")).toBeNull();
    expect(screen.getByRole("separator")).toHaveTextContent("以下为新消息 · 2 条");
  });

  it("captures unread before markRead, waits for fresh data and jumps upward without moving editor focus", async () => {
    let resolveLoad!: (result: { messages: typeof rawMessages }) => void;
    vi.mocked(mobileApi.listMessages).mockReturnValue(new Promise((resolve) => { resolveLoad = resolve; }));
    render(<StrictMode><ChatRoomScreen conversationId="chat" /></StrictMode>);
    expect(useWorkspaceStore.getState().conversations.chat.unreadCount).toBe(2);
    expect(mobileApi.markConversationRead).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "2 条新消息" })).not.toBeInTheDocument();
    await act(async () => { resolveLoad({ messages: rawMessages }); });
    const prompt = await screen.findByRole("button", { name: "2 条新消息" });
    await waitFor(() => expect(mobileApi.markConversationRead).toHaveBeenCalledWith("chat", "new-2"));
    const list = screen.getByTestId("chat-message-scroll");
    expect(list.scrollTop).toBe(1200);
    vi.spyOn(list, "getBoundingClientRect").mockReturnValue({ top: 100 } as DOMRect);
    const first = document.getElementById("msg-new-1")!;
    vi.spyOn(first, "getBoundingClientRect").mockReturnValue({ top: -300 } as DOMRect);
    fireEvent.click(prompt);
    expect(list.scrollTop).toBe(788);
    expect(screen.getByRole("button", { name: "回到底部" })).toBeVisible();
    expect(useWorkspaceStore.getState().readingConversationId).toBeNull();
    expect(screen.queryByRole("button", { name: "2 条新消息" })).not.toBeInTheDocument();
  });

  it.each(["unread", "search", "unread after resize"])("hands control back on an immediate manual return after jumping via %s", async (kind) => {
    const coalesced = kind === "unread after resize";
    let resize!: () => void;
    if (coalesced) {
      vi.stubGlobal("ResizeObserver", class {
        constructor(callback: () => void) { resize = callback; }
        observe() {}
        disconnect() {}
      });
    }
    useThemeStore.setState({ reducedMotion: true });
    render(<ChatRoomScreen conversationId="chat" />);
    const prompt = await screen.findByRole("button", { name: "2 条新消息" });
    await waitFor(() => expect(useWorkspaceStore.getState().conversations.chat.unreadCount).toBe(0));
    vi.mocked(mobileApi.markConversationRead).mockClear();
    const list = screen.getByTestId("chat-message-scroll");
    if (coalesced) {
      // The WebView may send only the final scroll when the keyboard and the jump share a frame.
      Object.defineProperty(list, "clientHeight", { value: 240 });
      Object.defineProperty(list, "scrollHeight", { value: 1240 });
      let top = 1000;
      Object.defineProperty(list, "scrollTop", {
        get: () => top,
        set: (value: number) => { top = Math.min(1000, value); },
      });
      act(() => resize());
    }
    list.scrollTop = 1000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    if (kind !== "search") {
      const first = document.getElementById("msg-new-1")!;
      vi.spyOn(first, "getBoundingClientRect").mockReturnValue({ top: -400 } as DOMRect);
      fireEvent.click(prompt);
    } else {
      const row = document.getElementById("msg-old")!;
      vi.spyOn(row, "scrollIntoView").mockImplementation(() => { list.scrollTop = 588; });
      act(() => { useWorkspaceStore.getState().jumpToMessage("chat", "old"); });
    }
    expect(list.scrollTop).toBe(588);
    if (!coalesced) fireEvent.scroll(list);
    expect(useWorkspaceStore.getState().readingConversationId).toBeNull();
    fireEvent.touchStart(list);
    clock.mockReturnValue(1_350);
    list.scrollTop = 1000;
    fireEvent.scroll(list);
    fireEvent.touchEnd(list);
    clock.mockRestore();
    expect(screen.queryByRole("button", { name: /回到底部/ })).not.toBeInTheDocument();
    expect(useWorkspaceStore.getState().readingConversationId).toBe("chat");
    const id = "live-after-return-" + kind;
    act(() => { incoming(id); });
    await waitFor(() => expect(mobileApi.markConversationRead).toHaveBeenCalledWith("chat", id));
  });

  it("does not invent an unread target from cached data after a failed refresh", async () => {
    vi.mocked(mobileApi.listMessages).mockRejectedValue(new Error("synthetic offline"));
    render(<ChatRoomScreen conversationId="chat" />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByText("旧缓存")).toBeInTheDocument();
    expect(mobileApi.markConversationRead).not.toHaveBeenCalled();
    expect(useWorkspaceStore.getState().conversations.chat.unreadCount).toBe(2);
    expect(screen.queryByRole("button", { name: /条新消息/u })).not.toBeInTheDocument();
  });

  it("keeps following new arrivals when the unread jump still fits at the bottom", async () => {
    render(<ChatRoomScreen conversationId="chat" />);
    const prompt = await screen.findByRole("button", { name: "2 条新消息" });
    await waitFor(() => expect(useWorkspaceStore.getState().conversations.chat.unreadCount).toBe(0));
    const list = screen.getByTestId("chat-message-scroll");
    Object.defineProperty(list, "scrollHeight", { value: 200 });
    list.scrollTop = 0;
    vi.mocked(mobileApi.markConversationRead).mockClear();
    fireEvent.click(prompt);
    // A scroll that stays at zero has no scroll event to restore follow mode.
    expect(list.scrollTop).toBe(0);
    expect(useWorkspaceStore.getState().readingConversationId).toBe("chat");
    act(() => { incoming("live-after-jump"); });
    await waitFor(() => expect(mobileApi.markConversationRead).toHaveBeenCalledWith("chat", "live-after-jump"));
    expect(screen.queryByRole("button", { name: /回到底部/u })).not.toBeInTheDocument();
  });

  it("preserves the reading position and server unread count for unique incoming messages until returning to bottom", async () => {
    render(<ChatRoomScreen conversationId="chat" />);
    await screen.findByRole("button", { name: "2 条新消息" });
    await waitFor(() => expect(useWorkspaceStore.getState().conversations.chat.unreadCount).toBe(0));
    fireEvent.click(screen.getByRole("button", { name: "关闭新消息回看提示" }));
    const list = screen.getByTestId("chat-message-scroll");
    list.scrollTop = 200;
    fireEvent.scroll(list);
    expect(useWorkspaceStore.getState().readingConversationId).toBeNull();
    vi.mocked(mobileApi.markConversationRead).mockClear();
    act(() => { incoming("live-1"); });
    expect(list.scrollTop).toBe(200);
    expect(screen.getByRole("button", { name: "回到底部，查看 1 条新消息" })).toBeInTheDocument();
    expect(useWorkspaceStore.getState().conversations.chat.unreadCount).toBe(1);
    act(() => { incoming("live-1"); });
    expect(screen.getByRole("button", { name: "回到底部，查看 1 条新消息" })).toBeInTheDocument();
    expect(mobileApi.markConversationRead).not.toHaveBeenCalled();
    act(() => { incoming("delayed", "2026-11-18T00:00:02Z"); });
    expect(screen.getByRole("button", { name: "回到底部，查看 2 条新消息" })).toBeInTheDocument();
    expect(list.scrollTop).toBe(200);
    fireEvent.click(screen.getByRole("button", { name: "回到底部，查看 2 条新消息" }));
    expect(list.scrollTop).toBe(1200);
    expect(useWorkspaceStore.getState().readingConversationId).toBe("chat");
    await waitFor(() => expect(useWorkspaceStore.getState().conversations.chat.unreadCount).toBe(0));
    expect(mobileApi.markConversationRead).toHaveBeenCalledOnce();
  });

  it("removes recalled arrivals from the pending count and closes an open text selection", async () => {
    render(<ChatRoomScreen conversationId="chat" />);
    await screen.findByRole("button", { name: "2 条新消息" });
    const list = screen.getByTestId("chat-message-scroll");
    list.scrollTop = 200;
    fireEvent.scroll(list);
    act(() => { incoming("to-recall"); });
    expect(screen.getByRole("button", { name: "回到底部，查看 1 条新消息" })).toBeInTheDocument();
    act(() => { useNavStore.getState().setActionMessageId("to-recall"); });
    fireEvent.click(screen.getByRole("button", { name: "选词复制" }));
    expect(screen.getByRole("button", { name: "复制全文" })).toBeInTheDocument();
    act(() => {
      useWorkspaceStore.getState().applyRealtimeEvent({
        type: "message.recalled", payload: { conversationId: "chat", messageId: "to-recall" },
      });
    });
    expect(screen.queryByRole("button", { name: "复制全文" })).not.toBeInTheDocument();
    expect(screen.queryByText("实时消息 to-recall")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /回到底部，查看/ })).not.toBeInTheDocument();
  });

  it("does not read a freshly loaded conversation while the document is hidden", async () => {
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    render(<ChatRoomScreen conversationId="chat" />);
    await screen.findByRole("button", { name: "2 条新消息" });
    expect(mobileApi.markConversationRead).not.toHaveBeenCalled();
    expect(useWorkspaceStore.getState().readingConversationId).toBeNull();
    expect(useWorkspaceStore.getState().conversations.chat.unreadCount).toBe(2);
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(mobileApi.markConversationRead).toHaveBeenCalledWith("chat", "new-2");
  });

  it("states the loaded-window boundary when the unread count exceeds available incoming messages", async () => {
    useWorkspaceStore.setState((state) => ({ conversations: {
      ...state.conversations, chat: { ...state.conversations.chat, unreadCount: 20 },
    } }));
    render(<ChatRoomScreen conversationId="chat" />);
    expect(await screen.findByRole("button", { name: "20 条新消息 · 当前可回看 3 条" })).toBeInTheDocument();
  });

  it("captures a new unread snapshot when leaving and returning to the conversation", async () => {
    const view = render(<ChatRoomScreen conversationId="chat" />);
    await screen.findByRole("button", { name: "2 条新消息" });
    view.unmount();
    expect(useWorkspaceStore.getState().readingConversationId).toBeNull();
    act(() => { useWorkspaceStore.setState((state) => ({ conversations: {
      ...state.conversations, chat: { ...state.conversations.chat, unreadCount: 1 },
    } })); });
    render(<ChatRoomScreen conversationId="chat" />);
    expect(await screen.findByRole("button", { name: "1 条新消息" })).toBeInTheDocument();
    expect(screen.getByTestId("chat-message-scroll").scrollTop).toBe(1200);
  });

  it("selects the exact same-name Bot with arrow keys, preserves draft identity across reopen and sends it as a mention", async () => {
    const view = render(<ChatRoomScreen conversationId="chat" />);
    await screen.findByRole("button", { name: "2 条新消息" });
    const input = screen.getByRole("combobox", { name: "消息输入框" });
    fireEvent.change(input, { target: { value: "@" } });
    const list = screen.getByRole("listbox", { name: "提及成员" });
    expect(within(list).getAllByRole("option")).toHaveLength(3);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(within(list).getAllByRole("option")[2]).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(mobileApi.sendMessage).not.toHaveBeenCalled();
    expect(useWorkspaceStore.getState().drafts.chat.mentions?.[0].userId).toBe("bot_twin");
    view.unmount();
    render(<ChatRoomScreen conversationId="chat" />);
    const restored = screen.getByRole("combobox", { name: "消息输入框" });
    expect(restored).toHaveValue("@同名 ");
    fireEvent.change(restored, { target: { value: "@同名 处理一下" } });
    fireEvent.keyDown(restored, { key: "Enter" });
    await waitFor(() => expect(mobileApi.sendMessage).toHaveBeenCalledOnce());
    expect(vi.mocked(mobileApi.sendMessage).mock.calls[0][2]?.blocks).toEqual([
      { type: "mention", userId: "bot_twin", label: "同名" },
      { type: "text", text: " 处理一下" },
    ]);
  });

  it("leaves IME Enter to the editor, dismisses suggestions with Escape and selects slash commands without sending", async () => {
    vi.mocked(mobileApi.listConversationBotCommands).mockResolvedValue({ commands: [
      { command: "/help", description: "帮助" }, { command: "/status", description: "状态" },
    ] });
    render(<ChatRoomScreen conversationId="chat" />);
    await screen.findByRole("button", { name: "2 条新消息" });
    const input = screen.getByRole("combobox", { name: "消息输入框" });
    fireEvent.change(input, { target: { value: "@" } });
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: "Enter", keyCode: 13 });
    expect(input).toHaveValue("@");
    expect(mobileApi.sendMessage).not.toHaveBeenCalled();
    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    fireEvent.change(input, { target: { value: "/" } });
    await screen.findByRole("listbox", { name: "机器人指令" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input).toHaveValue("/status ");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(mobileApi.sendMessage).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(mobileApi.sendMessage).not.toHaveBeenCalled();
  });

  it("does not announce an immediately sent paste or a draft from a previous screen", async () => {
    const view = render(<ChatRoomScreen conversationId="chat" />);
    await screen.findByRole("button", { name: "2 条新消息" });
    const input = screen.getByRole("combobox");
    vi.useFakeTimers();
    fireEvent.change(input, { target: { value: "马上发送" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "发送消息" })); });
    act(() => { vi.advanceTimersByTime(500); });
    expect(mobileApi.sendMessage).toHaveBeenCalledOnce();
    expect(mobileApi.sendConversationTyping).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "第一笔" } });
    fireEvent.change(input, { target: { value: "继续写" } });
    act(() => { vi.advanceTimersByTime(500); });
    expect(mobileApi.sendConversationTyping).toHaveBeenCalledExactlyOnceWith("chat", "typing");
    act(() => { vi.advanceTimersByTime(3500); });
    fireEvent.change(input, { target: { value: "未完成" } });
    view.unmount();
    act(() => { vi.advanceTimersByTime(500); });
    expect(mobileApi.sendConversationTyping).toHaveBeenCalledOnce();
  });

  it("keeps a single thinking status in the header, renews its lease and removes it after expiry", async () => {
    render(<ChatRoomScreen conversationId="chat" />);
    await screen.findByRole("button", { name: "2 条新消息" });
    vi.useFakeTimers();
    act(() => {
      useThemeStore.setState({ reducedMotion: true });
      useWorkspaceStore.getState().applyRealtimeEvent({ type: "conversation.typing", payload: {
        conversationId: "chat", userId: "bot_twin", displayName: "星河助手", kind: "bot", state: "thinking",
        expiresAt: new Date(Date.now() + 5000).toISOString(),
      } });
    });
    const status = screen.getByTestId("header-typing-status");
    expect(status).toHaveTextContent("星河助手 正在思考…");
    expect(status.closest("header")).not.toBeNull();
    expect(screen.queryByTestId("composer-typing-status")).toBeNull();
    expect(status.querySelector(".animate-bounce")).toBeNull();
    act(() => { vi.advanceTimersByTime(3000); });
    act(() => { useWorkspaceStore.getState().applyRealtimeEvent({ type: "conversation.typing", payload: {
      conversationId: "chat", userId: "bot_twin", displayName: "星河助手", kind: "bot", state: "thinking",
      expiresAt: new Date(Date.now() + 5000).toISOString(),
    } }); });
    act(() => { vi.advanceTimersByTime(2100); });
    expect(screen.getByTestId("header-typing-status")).toHaveTextContent("星河助手 正在思考…");
    act(() => { vi.advanceTimersByTime(3000); });
    expect(screen.queryByTestId("header-typing-status")).not.toBeInTheDocument();
    act(() => { useWorkspaceStore.getState().applyRealtimeEvent({ type: "conversation.typing", payload: {
      conversationId: "chat", userId: "peer", displayName: "测试成员", kind: "human", state: "typing",
      expiresAt: new Date(Date.now() + 5000).toISOString(),
    } }); });
    expect(screen.getByTestId("header-typing-status")).toHaveTextContent("测试成员 正在输入…");
    await act(async () => { incoming("typing-finished"); });
    expect(screen.queryByTestId("header-typing-status")).not.toBeInTheDocument();
  });
});
