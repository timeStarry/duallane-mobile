import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatsTab } from "@/screens/ChatsTab";
import { CreateAndForwardSheets } from "@/screens/CreateAndForwardSheets";
import { nativeBridge } from "@/native/bridge";
import { useNavStore } from "@/store/nav-store";
import { useWorkspaceStore, type V1Conversation } from "@/store/workspace-store";

const group: V1Conversation = {
  id: "room", title: "周五例会", kind: "group", memberIds: ["me", "peer"],
  unreadCount: 3, mentionCount: 1, pinnedMessageIds: [],
};
const notes: V1Conversation = {
  id: "saved", title: "我的收藏", kind: "saved", memberIds: ["me"],
  unreadCount: 0, mentionCount: 0, pinnedMessageIds: [],
};
const state = useWorkspaceStore.getState;
const nav = useNavStore.getState;

describe("conversation list and forwarding", () => {
  beforeEach(() => {
    useNavStore.setState(useNavStore.getInitialState(), true);
    useWorkspaceStore.setState({
      ...useWorkspaceStore.getInitialState(), currentUser: { id: "me", role: "member", displayName: "小花" },
      authStatus: "authenticated", cacheSessionId: "test-login", conversations: { room: group, saved: notes },
      conversationOrder: ["room", "saved"], drafts: { room: { text: "未发出的内容" } },
    }, true);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    useNavStore.setState(useNavStore.getInitialState(), true);
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
  });

  it("keeps the attachment count in view without changing stored text or a typed draft", () => {
    const preview = "现场安排[文件][文件][文件]";
    const latest = {
      id: "batch", conversationId: group.id, createdAt: "2026-12-13T06:00:00Z",
      plainText: preview, senderId: "me", senderName: "小花", reactions: {},
      attachments: ["a", "b", "c"].map((id) => ({ id, fileName: id, byteSize: 4, mimeType: "text/plain", url: "/download" })),
    };
    useWorkspaceStore.setState({
      conversations: { room: { ...group, lastMessageId: latest.id, lastMessageText: preview, lastMessageSenderId: "me" } },
      messagesByConv: { room: [latest] }, drafts: {},
    });
    render(<ChatsTab />);
    expect(screen.getByText("3 个附件")).toBeVisible();
    expect(screen.getByText("我: 现场安排")).toBeVisible();
    expect(state().conversations.room.lastMessageText).toBe(preview);
    act(() => useWorkspaceStore.setState({ messagesByConv: {} }));
    expect(screen.queryByText("3 个附件")).toBeNull();
    expect(screen.getByText(`我: ${preview}`)).toBeVisible();
    act(() => useWorkspaceStore.setState({ messagesByConv: { room: [latest] }, drafts: { room: { text: preview } } }));
    expect(screen.queryByText("3 个附件")).toBeNull();
    expect(screen.getByText(/现场安排\[文件\]\[文件\]\[文件\]/)).toBeVisible();
  });

  it("distinguishes a delayed realtime connection from a stopped one and offers a retry", () => {
    vi.useFakeTimers();
    const retryWorkspaceConnection = vi.fn();
    useWorkspaceStore.setState({ connectionStatus: "reconnecting", retryWorkspaceConnection });
    render(<StrictMode><ChatsTab /></StrictMode>);
    expect(screen.queryByText("正在重连")).toBeNull();
    act(() => vi.advanceTimersByTime(350));
    expect(screen.getByText("正在重连")).toBeVisible();
    act(() => useWorkspaceStore.setState({ connectionStatus: "offline" }));
    fireEvent.click(screen.getByRole("button", { name: "实时消息未连接，点按重试" }));
    expect(retryWorkspaceConnection).toHaveBeenCalledTimes(1);
    act(() => useWorkspaceStore.setState({ connectionStatus: "connected" }));
    expect(screen.queryByText("正在重连")).toBeNull();
    expect(screen.queryByText("重新连接")).toBeNull();
  });

  it("keeps unread and mention indicators beside a draft and offers one-step filter recovery", () => {
    render(<StrictMode><ChatsTab /></StrictMode>);
    const groupRow = screen.getByRole("button", { name: /周五例会/ });
    expect(within(groupRow).getByLabelText("有人 @我")).toBeVisible();
    expect(within(groupRow).getByLabelText("3 条未读")).toBeVisible();
    expect(within(groupRow).getByText(/未发出的内容/)).toBeVisible();
    fireEvent.click(screen.getByRole("radio", { name: "未读" }));
    const kind = screen.getByRole("combobox", { name: "会话类型" });
    fireEvent.change(kind, { target: { value: "group" } });
    expect(groupRow).toBeVisible();
    fireEvent.change(kind, { target: { value: "bot" } });
    expect(groupRow).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "查看全部会话" }));
    expect(screen.getByRole("radio", { name: "全部" })).toBeChecked();
    expect(kind).toHaveValue("all");
    expect(screen.getByRole("button", { name: /周五例会/ })).toBeVisible();
  });

  it("does not offer an empty menu for read saved messages", () => {
    render(<ChatsTab />);
    const saved = screen.getByRole("button", { name: /我的收藏/ });
    expect(saved).not.toHaveAttribute("aria-keyshortcuts");
    fireEvent.contextMenu(saved);
    fireEvent.keyDown(saved, { key: "F10", shiftKey: true });
    expect(nav().chatMenu).toBeNull();
    fireEvent.click(saved);
    expect(nav().activeChatId).toBe("saved");
  });

  it("does not open a chat on long-press release, cancels on scroll, and unwinds one layer on Back", () => {
    vi.useFakeTimers();
    render(<ChatsTab />);
    const row = screen.getByRole("button", { name: /周五例会/ });
    function pointer(kind: string, y: number) {
      const event = new MouseEvent(kind, { clientY: y, bubbles: true });
      Object.defineProperties(event, { isPrimary: { value: true }, pointerType: { value: "touch" } });
      fireEvent(row, event);
    }
    pointer("pointerdown", 50);
    pointer("pointermove", 70);
    act(() => vi.advanceTimersByTime(600));
    expect(nav().chatMenu).toBeNull();
    pointer("pointerdown", 50);
    act(() => vi.advanceTimersByTime(500));
    pointer("pointerup", 50);
    fireEvent.click(row, { detail: 1 });
    expect(nav().activeChatId).toBeNull();
    expect(screen.getByRole("dialog", { name: "周五例会" })).toBeVisible();
    expect(nav().canPopBack()).toBe(true);
    act(() => { nav().popBack(); });
    expect(nav().chatMenu).toBeNull();
    fireEvent.click(row, { detail: 0 });
    expect(nav().activeChatId).toBe("room");
  });

  it("requires confirmation before leaving and retains the action after an error", async () => {
    const leave = vi.fn().mockRejectedValue(new Error("offline"));
    useWorkspaceStore.setState({ leaveGroup: leave });
    render(<ChatsTab />);
    const button = screen.getByRole("button", { name: /周五例会/ });
    button.focus();
    fireEvent.keyDown(button, { key: "F10", shiftKey: true });
    const dialog = screen.getByRole("dialog", { name: "周五例会" });
    expect(dialog).toHaveFocus();
    fireEvent.click(within(dialog).getByText("退出群聊"));
    expect(leave).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByText("确认退出"));
    expect(await screen.findByRole("alert")).toHaveTextContent("未能退出群聊");
    expect(leave).toHaveBeenCalledExactlyOnceWith("room");
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(button).toHaveFocus();
  });

  it("does not auto-send or keep a filtered-out recipient and preserves the target after failure", async () => {
    const send = vi.fn().mockRejectedValueOnce(new Error("forbidden")).mockResolvedValue(undefined);
    useWorkspaceStore.setState({ forwardMessage: send });
    nav().openChat("room");
    nav().setSelectionIds(["m1", "m2"]);
    nav().setForwardingMessageIds(["m1", "m2"]);
    render(<CreateAndForwardSheets />);
    const confirm = screen.getByRole("button", { name: "确认转发" });
    expect(confirm).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: /我的收藏/ }));
    expect(send).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("搜索转发目标会话"), { target: { value: "例会" } });
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByLabelText("搜索转发目标会话"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: /我的收藏/ }));
    fireEvent.click(confirm);
    expect(await screen.findByRole("alert")).toHaveTextContent("检查目标会话");
    expect(send).toHaveBeenCalledExactlyOnceWith(["m1", "m2"], "saved");
    expect(screen.getByRole("button", { name: /我的收藏/ })).toHaveAttribute("aria-pressed", "true");
    await act(async () => { fireEvent.click(confirm); });
    expect(nav().forwardingMessageIds).toBeNull();
    expect(nav().selectionIds).toBeNull();
    expect(nav().activeChatId).toBe("room");
  });

  it("only publishes notification metadata when it changes and binds it to the current login", () => {
    const publish = vi.spyOn(nativeBridge, "syncNotificationContext").mockImplementation(() => {});
    useWorkspaceStore.setState({ conversations: { ...state().conversations, room: { ...group, unreadCount: 6 } } });
    expect(publish).not.toHaveBeenCalled();
    useWorkspaceStore.setState({ conversations: { ...state().conversations, room: { ...group, notificationLevel: "muted" } } });
    expect(publish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      cacheSessionId: "test-login", muteMap: expect.objectContaining({ room: "muted" }),
    }));
    useWorkspaceStore.setState({ cacheSessionId: "next-login" });
    expect(publish).toHaveBeenCalledTimes(2);
  });
});
