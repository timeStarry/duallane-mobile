import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nativeBridge } from "@/native/bridge";
import { ChatRoomScreen } from "@/screens/ChatRoomScreen";
import { mobileApi } from "@/shared/api";
import { useNavStore } from "@/store/nav-store";
import { useWorkspaceStore } from "@/store/workspace-store";

const nav = useNavStore.getState;
const state = useWorkspaceStore.getState;
const messages = [1, 2, 3].map((n) => ({
  id: "m" + n, authorId: "peer", authorName: "苏沐", kind: "user", plainText: "讨论记录 " + n,
  createdAt: `2026-11-18T00:05:0${n}Z`, reactions: [{ emoji: "👍", count: 1 }],
}));

async function start() {
  render(<ChatRoomScreen conversationId="room" />);
  await screen.findByText("讨论记录 3");
  act(() => nav().setActionMessageId("m3"));
  fireEvent.click(await screen.findByText("多选"));
  const options = screen.getAllByRole("button", { name: /^选择消息/ });
  expect(options).toHaveLength(3);
  expect(options[2]).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(options[0]);
  expect(nav().selectionIds).toEqual(["m1", "m3"]);
  fireEvent.click(screen.getByRole("button", { name: "转发 (2)" }));
  expect(nav().forwardingMessageIds).toEqual(["m1", "m3"]);
}

describe("message selection", () => {
  beforeEach(() => {
    vi.spyOn(mobileApi, "listMessages").mockResolvedValue({ messages });
    vi.spyOn(mobileApi, "listConversationBotCommands").mockResolvedValue({ commands: [] });
    vi.spyOn(mobileApi, "markConversationRead").mockResolvedValue({});
    vi.spyOn(nativeBridge, "clearConversationNotification").mockImplementation(() => {});
    vi.spyOn(nativeBridge, "haptic").mockImplementation(() => {});
    useWorkspaceStore.setState({
      currentUser: { id: "me", displayName: "我", role: "member" },
      members: { peer: { id: "peer", displayName: "苏沐", role: "member" } },
      conversations: { room: {
        id: "room", title: "小组", kind: "group", memberIds: ["me", "peer"],
        pinnedMessageIds: [], unreadCount: 0, mentionCount: 0,
      } },
      messagesByConv: {}, drafts: { room: { text: "保留这段草稿" } }, recalledMessageIds: new Map(),
      readingConversationId: null, activeIncomingIds: [], typingByConv: {},
    });
    nav().openChat("room");
  });

  afterEach(() => {
    cleanup();
    nav().closeChat();
    vi.restoreAllMocks();
  });

  it.each(["text", "image"])("retries a failed %s inline with the original request and leaves the next draft intact", async (kind) => {
    const send = vi.spyOn(mobileApi, "sendMessage")
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue({ message: { id: "delivered", authorId: "me" } });
    const image = { id: "photo", fileName: "风景.jpg", mimeType: "image/jpeg", byteSize: 900, url: "/preview" };
    render(<ChatRoomScreen conversationId="room" />);
    await screen.findByText("讨论记录 3");
    await act(async () => {
      if (kind === "image") await state().sendWorkspaceMessage("room", "", undefined, [image]);
      else fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    });
    const retry = screen.getByRole("button", { name: "发送失败，重试" });
    const row = retry.closest('[id^="msg-"]')!;
    expect(row.querySelectorAll("time")).toHaveLength(1);
    const field = screen.getByLabelText("消息输入框");
    fireEvent.change(field, { target: { value: "新写的文字" } });
    await act(async () => {
      fireEvent.click(retry);
      fireEvent.click(retry);
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
    expect(field).toHaveValue("新写的文字");
    expect(nav().actionMessageId).toBeNull();
    expect(screen.queryByRole("button", { name: "发送失败，重试" })).toBeNull();
    expect(state().messagesByConv.room.filter((m) => m.senderId === "me").map((m) => m.id)).toEqual(["delivered"]);
  });

  it("backs out one layer at a time without forwarding or losing the draft", async () => {
    await start();
    act(() => { expect(nav().popBack()).toBe(true); });
    expect(nav().forwardingMessageIds).toBeNull();
    expect(nav().selectionIds).toEqual(["m1", "m3"]);
    const content = screen.getByText("讨论记录 1");
    expect(content.closest("[inert]")).not.toBeNull();
    fireEvent.contextMenu(content);
    expect(nav().actionMessageId).toBeNull();
    expect(screen.getByLabelText("消息输入框")).not.toBeVisible();
    act(() => { expect(nav().popBack()).toBe(true); });
    expect(nav().selectionIds).toBeNull();
    expect(nav().activeChatId).toBe("room");
    expect(screen.getByLabelText("消息输入框")).toHaveValue("保留这段草稿");
    expect(content.closest("[inert]")).toBeNull();
  });

  it("interrupts recipient confirmation when a selected message is recalled", async () => {
    await start();
    act(() => state().applyRealtimeEvent({
      type: "message.recalled", payload: { messageId: "m3", conversationId: "room" },
    }));
    await waitFor(() => expect(nav().forwardingMessageIds).toBeNull());
    expect(nav().selectionIds).toEqual(["m1"]);
    expect(screen.queryByText("讨论记录 3")).toBeNull();
    fireEvent.click(screen.getByLabelText("退出多选"));
    expect(nav().activeChatId).toBe("room");
    expect(nav().selectionIds).toBeNull();
  });
});
