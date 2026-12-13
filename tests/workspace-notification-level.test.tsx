import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatsTab } from "@/screens/ChatsTab";
import { ThreadAndDetailSheets } from "@/screens/ThreadAndDetailSheets";
import { mobileApi } from "@/shared/api";
import { botPolicyApi } from "@/shared/bot-policy";
import { nativeBridge } from "@/native/bridge";
import { useNavStore } from "@/store/nav-store";
import { readWorkspaceCache } from "@/store/workspace-cache";
import { computeTotalBadgeUnread, useWorkspaceStore, type V1Conversation } from "@/store/workspace-store";

const state = useWorkspaceStore.getState;
const room: V1Conversation = {
  id: "room", title: "读书会", kind: "group", notificationLevel: "all", unreadCount: 3,
  mentionCount: 1, pinnedMessageIds: [], memberIds: ["me", "peer"],
};

function pendingWrite() {
  let resolve!: (value: { ok: boolean }) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<{ ok: boolean }>((done, fail) => { resolve = done; reject = fail; });
  vi.mocked(mobileApi.updateConversationNotification).mockReturnValueOnce(promise);
  return { resolve, reject };
}

function notify(userId: string, level: string, id = "room") {
  state().applyRealtimeEvent({ type: "conversation.notification_updated", conversationId: "room", payload: {
    userId, notificationLevel: "all", conversation: { id, notificationLevel: level },
  } });
}

describe("workspace notification preference across devices", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(nativeBridge, "syncNotificationContext").mockImplementation(() => {});
    vi.spyOn(botPolicyApi, "listRequests").mockResolvedValue({ requests: [], canManage: false, hasMore: false });
    vi.spyOn(mobileApi, "updateConversationNotification").mockResolvedValue({ ok: true });
    useNavStore.setState({ ...useNavStore.getInitialState(), showToast: vi.fn() }, true);
    useWorkspaceStore.setState({
      ...useWorkspaceStore.getInitialState(), currentUser: { id: "me", displayName: "我", role: "member" },
      authStatus: "authenticated", cacheOwner: "notification-test", sessionEpoch: 1,
      conversations: { room }, conversationOrder: ["room"], connectionStatus: "connected",
    }, true);
  });
  afterEach(() => {
    cleanup();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
    useNavStore.setState(useNavStore.getInitialState(), true);
    localStorage.clear();
  });

  it("accepts only this viewer's valid projection for a visible conversation", () => {
    notify("other", "muted");
    notify("me", "muted", "removed");
    expect(computeTotalBadgeUnread(state().conversations)).toBe(3);
    expect(state().conversations.removed).toBeUndefined();
    notify("me", "mentions");
    notify("me", "unexpected-level");
    expect(computeTotalBadgeUnread(state().conversations)).toBe(1);
    notify("me", "muted");
    expect(computeTotalBadgeUnread(state().conversations)).toBe(0);
    expect(state().conversations.room.unreadCount).toBe(3);
    expect(nativeBridge.syncNotificationContext).toHaveBeenLastCalledWith(expect.objectContaining({
      currentUserId: "me", muteMap: { room: "muted" },
    }));
  });

  it("honors a matching viewer confirmation even if the HTTP response fails", async () => {
    const pending = pendingWrite();
    const result = state().setConversationNotificationLevel("room", "muted");
    notify("me", "muted");
    pending.reject(new Error("offline"));
    await expect(result).resolves.toBe(true);
    expect(state().conversations.room.notificationLevel).toBe("muted");
  });

  it("serializes changes, keeps the later choice visible and rolls back only to the last confirmation", async () => {
    const first = pendingWrite();
    const second = pendingWrite();
    const earlier = state().setConversationNotificationLevel("room", "muted");
    const latest = state().setConversationNotificationLevel("room", "mentions");
    const results = Promise.allSettled([earlier, latest]);
    try {
      notify("me", "muted");
      expect(state().conversations.room.notificationLevel).toBe("mentions");
      expect(mobileApi.updateConversationNotification).toHaveBeenCalledTimes(1);
    } finally {
      first.resolve({ ok: true });
      await Promise.resolve();
      second.reject(new Error("offline"));
    }
    expect(await results).toMatchObject([{ status: "fulfilled", value: false }, { status: "rejected" }]);
    expect(state().conversations.room.notificationLevel).toBe("muted");
  });

  it("does not persist a speculative level when another action saves the conversation list", async () => {
    const pending = pendingWrite();
    const result = state().setConversationNotificationLevel("room", "muted");
    state().applyRealtimeEvent({ type: "conversation.read", conversationId: "room",
      payload: { userId: "me", lastReadSeq: 14, unreadCount: 1, mentionCount: 0 } });
    vi.advanceTimersByTime(350);
    const cached = readWorkspaceCache("shell", "notification-test");
    pending.resolve({ ok: true });
    await result;
    vi.advanceTimersByTime(350);
    expect(cached).toMatchObject({ conversations: { room: { unreadCount: 1, notificationLevel: "all" } } });
    expect(readWorkspaceCache("shell", "notification-test")).toMatchObject({
      conversations: { room: { unreadCount: 1, notificationLevel: "muted" } },
    });
  });

  it("does not submit another queued change or report success after a session is replaced", async () => {
    const retired = { ...room, id: "retired" };
    useWorkspaceStore.setState({ conversations: { retired }, conversationOrder: ["retired"] });
    const pending = pendingWrite();
    const first = state().setConversationNotificationLevel("retired", "muted");
    const second = state().setConversationNotificationLevel("retired", "mentions");
    state().applyRealtimeEvent({ type: "conversation.member_removed", conversationId: "retired", payload: { userId: "me" } });
    useWorkspaceStore.setState({ sessionEpoch: 2, currentUser: { id: "other", role: "member", displayName: "另一位" },
      conversations: { retired }, conversationOrder: ["retired"] });
    pending.resolve({ ok: true });
    await expect(Promise.all([first, second])).resolves.toEqual([false, false]);
    expect(mobileApi.updateConversationNotification).toHaveBeenCalledTimes(1);
    expect(state().conversations.retired.notificationLevel).toBe("all");
  });

  it("announces only the choice that was actually saved", async () => {
    const pending = pendingWrite();
    useNavStore.setState({ activeChatId: "room", chatDetailOpen: true });
    render(<ThreadAndDetailSheets />);
    fireEvent.click(screen.getByRole("button", { name: "免打扰" }));
    fireEvent.click(screen.getByRole("button", { name: "仅 @我" }));
    await act(async () => pending.reject(new Error("offline")));
    expect(state().conversations.room.notificationLevel).toBe("mentions");
    expect(useNavStore.getState().showToast).toHaveBeenCalledExactlyOnceWith("已设为「仅 @我」", "success");
  });

  it("keeps the last selection when the first realtime confirmation trails its HTTP response", async () => {
    const first = pendingWrite();
    const second = pendingWrite();
    const earlier = state().setConversationNotificationLevel("room", "muted");
    const latest = state().setConversationNotificationLevel("room", "mentions");
    first.resolve({ ok: true });
    await Promise.resolve();
    expect(mobileApi.updateConversationNotification).toHaveBeenCalledTimes(2);
    notify("me", "muted");
    const during = state().conversations.room.notificationLevel;
    second.resolve({ ok: true });
    const results = await Promise.all([earlier, latest]);
    expect(during).toBe("mentions");
    expect(results).toEqual([false, true]);
    expect(state().conversations.room.notificationLevel).toBe("mentions");
  });

  it.each(["list", "details"])("does not announce a stale success in the %s entry", async (entry) => {
    const pending = pendingWrite();
    if (entry === "list") {
      render(<ChatsTab />);
      fireEvent.contextMenu(screen.getByRole("button", { name: /读书会/ }));
    } else {
      useNavStore.setState({ activeChatId: "room", chatDetailOpen: true });
      render(<ThreadAndDetailSheets />);
    }
    fireEvent.click(screen.getByRole("button", { name: "免打扰" }));
    expect(mobileApi.updateConversationNotification).toHaveBeenCalledWith("room", "muted");
    await act(async () => {
      notify("me", "mentions");
      pending.resolve({ ok: true });
    });
    expect(state().conversations.room.notificationLevel).toBe("mentions");
    expect(useNavStore.getState().showToast).not.toHaveBeenCalled();
  });
});
