import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nativeBridge } from "@/native/bridge";
import { ApiClientError, mobileApi } from "@/shared/api";
import { useUpdateStore } from "@/shared/updater";
import { useEmoteStore } from "@/store/emote-store";
import { useNavStore } from "@/store/nav-store";
import { useWorkspaceStore } from "@/store/workspace-store";

const state = useWorkspaceStore.getState;
const bootstrap = (id = "alice", eventCursor = 10) => ({
  auth: { enabled: true, currentUser: { id, displayName: id, role: "member" } },
  conversations: [
    { id: "group", type: "group", title: "共同群", memberIds: ["alice", "bob"] },
    { id: "saved", type: "saved" },
  ],
  preferences: {}, members: [], eventCursor,
});
const session = (cacheSessionId?: string, apiOrigin = "https://local.test") => ({
  authenticated: true, cacheSessionId, apiOrigin, appVersion: "1.1.0", platform: "android", versionCode: 10100,
});
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { resolve, promise };
};

function groupEvents() {
  const socket = vi.mocked(nativeBridge.connectSocket).mock.calls.at(-1)![2];
  socket.onMessage?.(JSON.stringify({ type: "ready", currentSeq: 10, replayCount: 0 }));
  return (seq: number, type: string, fields: Record<string, unknown>) => socket.onMessage?.(JSON.stringify({
    type: "event", event: { seq, type, conversationId: "group", payload: { conversationId: "group", ...fields } },
  }));
}

describe("Workspace account and server boundaries", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState());
    useNavStore.setState(useNavStore.getInitialState());
    vi.spyOn(nativeBridge, "getSessionSnapshot").mockReturnValue(session("sign-in-A"));
    vi.spyOn(nativeBridge, "isNativeAndroid").mockReturnValue(true);
    vi.spyOn(nativeBridge, "connectSocket").mockImplementation(() => ({ send: vi.fn(), close: vi.fn() }));
    vi.spyOn(nativeBridge, "prefetchMedia").mockImplementation(() => {});
    vi.spyOn(nativeBridge, "syncNotificationContext").mockImplementation(() => {});
    vi.spyOn(nativeBridge, "logout").mockImplementation(() => {});
    vi.spyOn(useEmoteStore.getState(), "refreshLibrary").mockResolvedValue();
    vi.spyOn(useUpdateStore.getState(), "checkForUpdates").mockResolvedValue({ hasUpdate: false, release: null });
    vi.spyOn(mobileApi, "getBootstrap").mockResolvedValue(bootstrap());
    vi.spyOn(mobileApi, "listMessages").mockResolvedValue({ messages: [] });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await state().logout();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("opens only the last cold-start notification after a verified bootstrap, exactly once", async () => {
    const openChat = vi.spyOn(useNavStore.getState(), "openChat");
    await state().handleDeepLink("com.timestarry.duallane://open?conversation=saved");
    const next = deferred<ReturnType<typeof bootstrap>>();
    vi.mocked(mobileApi.getBootstrap).mockReturnValueOnce(next.promise);
    const starting = state().bootstrapWorkspace();
    await state().handleDeepLink("com.timestarry.duallane://open?conversation=group");
    expect(openChat).not.toHaveBeenCalled();
    next.resolve(bootstrap());
    await starting;
    expect(useNavStore.getState().activeChatId).toBe("group");
    expect(openChat).toHaveBeenCalledOnce();
    useNavStore.setState({ activeChatId: null });
    await state().bootstrapWorkspace();
    expect(useNavStore.getState().activeChatId).toBeNull();
  });

  it.each(["session", "origin", "logout", "membership", "missing", "failed login"])(
    "forgets a cold-start target when %s changes", async (change) => {
      await state().handleDeepLink("com.timestarry.duallane://open?conversation=" +
        (change === "missing" ? "constructor" : "group"));
      if (change === "session") vi.mocked(nativeBridge.getSessionSnapshot).mockReturnValue(session("sign-in-B"));
      if (change === "origin") vi.mocked(nativeBridge.getSessionSnapshot).mockReturnValue(session("sign-in-A", "https://other.test"));
      if (change === "logout") await state().logout();
      if (change === "membership") {
        vi.mocked(mobileApi.getBootstrap).mockResolvedValueOnce({ ...bootstrap(), conversations: [] });
        vi.spyOn(mobileApi, "ensureSavedConversation").mockResolvedValueOnce({ conversationId: "saved" });
      }
      if (change === "failed login") vi.mocked(mobileApi.getBootstrap).mockRejectedValueOnce(new ApiClientError("expired", "请登录", 401));
      await state().bootstrapWorkspace();
      if (change === "membership") expect(mobileApi.ensureSavedConversation).toHaveBeenCalledOnce();
      await state().bootstrapWorkspace();
      expect(useNavStore.getState().activeChatId).toBeNull();
    }
  );

  it.each(["response", "exception"] as const)("expires the workspace on a rejected native refresh during a send (%s)", async (kind) => {
    await state().bootstrapWorkspace();
    useNavStore.getState().openChat("group");
    state().setDraft("group", "独立测试草稿");
    vi.stubGlobal("DualLaneNative", {
      setCanGoBack: vi.fn(),
      httpRequest: (id: string) => {
        vi.mocked(nativeBridge.getSessionSnapshot).mockReturnValue({ ...session(), authenticated: false });
        window.__duallaneResolveCall?.(id, kind === "response", kind === "response"
          ? JSON.stringify({ ok: false, status: 401, bodyText: "{}" }) : "登录已过期");
      },
    });
    await state().sendWorkspaceMessage("group", "独立测试草稿");
    expect(state()).toMatchObject({ authStatus: "unauthenticated", currentUser: null, drafts: {} });
    expect(useNavStore.getState().activeChatId).toBeNull();
    expect(nativeBridge.logout).not.toHaveBeenCalled();
  });

  it("detaches a visible workspace when a native socket refresh expires with no HTTP traffic", async () => {
    vi.mocked(nativeBridge.connectSocket).mockRestore();
    const sockets: string[] = [];
    vi.stubGlobal("DualLaneNative", {
      wsConnect: (id: string) => { sockets.push(id); }, wsSend: vi.fn(), wsClose: vi.fn(), setCanGoBack: vi.fn(), haptic: vi.fn(),
    });
    await state().bootstrapWorkspace();
    useNavStore.getState().openChat("group");
    expect(sockets).toHaveLength(1);
    window.__duallaneOnWsEvent?.(sockets[0], "open", "");
    window.__duallaneOnWsEvent?.(sockets[0], "message", JSON.stringify({ type: "ready", currentSeq: 10, replayCount: 0 }));
    expect(state().connectionStatus).toBe("connected");
    window.__duallaneOnWsEvent?.(sockets[0], "close", "network");
    vi.mocked(nativeBridge.getSessionSnapshot).mockReturnValue({ ...session(), authenticated: false, loginNotice: true });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(state().authStatus).toBe("unauthenticated");
    expect(useNavStore.getState().activeChatId).toBeNull();
    expect(sockets).toHaveLength(1);
    expect(mobileApi.getBootstrap).toHaveBeenCalledOnce();
  });

  it("handles a vault expiry without an open socket and ignores late events for other logins", async () => {
    await state().bootstrapWorkspace();
    const expired = (login: string, origin = "https://local.test") => {
      window.__duallaneOnWsEvent?.("", "session.expired", JSON.stringify({ apiOrigin: origin, cacheSessionId: login }));
    };
    expired("sign-in-A");
    expect(state().authStatus).toBe("authenticated");
    vi.mocked(nativeBridge.getSessionSnapshot).mockReturnValue({ ...session(), authenticated: false, loginNotice: true });
    expired("sign-in-A", "https://other.test");
    expired("sign-in-B");
    expect(state().authStatus).toBe("authenticated");
    const epoch = state().sessionEpoch;
    expired("sign-in-A");
    expired("sign-in-A");
    expect(state().authStatus).toBe("unauthenticated");
    expect(state().sessionEpoch).toBe(epoch + 1);
    expect(nativeBridge.logout).not.toHaveBeenCalled();
  });

  it("ignores a business denial with valid credentials and a stale denial after a new login", async () => {
    await state().bootstrapWorkspace();
    let respond!: () => void;
    vi.stubGlobal("DualLaneNative", {
      setCanGoBack: vi.fn(),
      httpRequest: (id: string) => {
        respond = () => window.__duallaneResolveCall?.(id, true, JSON.stringify({ ok: false, status: 401, bodyText: "{}" }));
      },
    });
    const denied = nativeBridge.request("GET", "/api/v1/conversations");
    respond();
    await denied;
    expect(state().currentUser?.id).toBe("alice");
    const stale = nativeBridge.request("GET", "/api/v1/conversations");
    vi.mocked(nativeBridge.getSessionSnapshot).mockReturnValue(session("sign-in-B"));
    vi.mocked(mobileApi.getBootstrap).mockResolvedValue(bootstrap("bob"));
    await state().bootstrapWorkspace();
    respond();
    await stale;
    expect(state().currentUser?.id).toBe("bob");
  });

  it.each(["logout", "native change", "server"] as const)("stops a sticker batch after %s", async (change) => {
    await state().bootstrapWorkspace();
    const upload = vi.spyOn(mobileApi, "uploadCustomEmote").mockImplementation(async () => {
      if (change === "logout") await state().logout();
      else vi.mocked(nativeBridge.getSessionSnapshot).mockReturnValue(
        change === "server" ? session("sign-in-A", "https://other.test") : session("sign-in-B")
      );
      return { emote: { id: "e", kind: "image", label: "", token: "", animated: false, createdAt: "" } };
    });
    await useEmoteStore.getState().uploadStickers(["first", "second"]).catch(() => {});
    expect(upload).toHaveBeenCalledTimes(1);
  });

  for (const end of ["logout", "401", "different account", "different server", "expired native session"] as const) {
    it(`discards account-bound caches, UI and delayed events after ${end}`, async () => {
      await state().bootstrapWorkspace();
      state().setDraft("group", "@Bob 私人草稿", "reply", [{ userId: "bob", label: "Bob", start: 0, end: 4 }]);
      useWorkspaceStore.setState({
        threadsByRootId: { root: { rootMessageId: "root", replyCount: 1, replies: [] } },
        editingMessageId: "edit", recalledDrafts: { previous: { text: "撤回内容" } },
        highlightedMessageId: "highlight", readingConversationId: "group",
        p2pDraft: "仅内存", pinnedConversationIds: ["group"],
      });
      useNavStore.setState({ activeChatId: "group", threadRootId: "root", searchOpen: true,
        lightboxMedia: { src: "/api/workspace/files/photo/preview", source: { conversationId: "group", messageId: "root" } },
        searchConversationId: "group", actionMessageId: "edit", profileSheetUserId: "bob" });
      state().applyRealtimeEvent({ type: "conversation.typing", payload: { conversationId: "group", userId: "bob" } });
      const socket = vi.mocked(nativeBridge.connectSocket).mock.calls.at(-1)![2];
      if (end === "logout") {
        await state().logout();
      } else {
        if (end === "401") vi.mocked(mobileApi.getBootstrap).mockRejectedValue(new ApiClientError("expired", "请登录", 401));
        if (end === "different account") vi.mocked(mobileApi.getBootstrap).mockResolvedValue(bootstrap("bob"));
        if (end === "different server") vi.mocked(nativeBridge.getSessionSnapshot).mockReturnValue(session("sign-in-A", "https://other.test"));
        if (end === "expired native session") vi.mocked(nativeBridge.getSessionSnapshot).mockReturnValue({ ...session(), authenticated: false });
        await state().bootstrapWorkspace();
      }
      socket.onMessage?.(JSON.stringify({ type: "event", event: { type: "message.created", seq: 20, payload: {
        conversationId: "group", message: { id: "late", plainText: "上一账号" },
      } } }));
      await vi.advanceTimersByTimeAsync(500);
      expect(state()).toMatchObject({
        pinnedConversationIds: [],
        editingMessageId: null, highlightedMessageId: null, readingConversationId: null, p2pDraft: "",
      });
      for (const values of [state().drafts, state().typingByConv, state().threadsByRootId, state().recalledDrafts]) {
        expect(values).toEqual({});
      }
      expect(state().messagesByConv.group ?? []).toHaveLength(0);
      expect(useNavStore.getState()).toMatchObject({
        activeChatId: null, threadRootId: null, searchOpen: false, searchConversationId: null,
        profileSheetUserId: null, actionMessageId: null, lightboxMedia: null,
      });
      expect(JSON.stringify(localStorage)).not.toContain("仅内存");
      if (end === "different account") expect(state().currentUser?.id).toBe("bob");
      else if (end === "different server") expect(state().currentUser?.id).toBe("alice");
      else expect(state()).toMatchObject({ currentUser: null, authStatus: "unauthenticated" });
    });
  }

  it("does not reauthenticate from an older request after logout or a later account sync", async () => {
    const first = deferred<Record<string, unknown>>();
    vi.mocked(mobileApi.getBootstrap).mockReturnValueOnce(first.promise);
    const bootstrapA = state().bootstrapWorkspace();
    await state().logout();
    first.resolve(bootstrap());
    await bootstrapA;
    expect(state().currentUser).toBeNull();
    expect(nativeBridge.connectSocket).not.toHaveBeenCalled();
    const second = deferred<Record<string, unknown>>();
    vi.mocked(mobileApi.getBootstrap).mockReturnValueOnce(second.promise).mockResolvedValueOnce(bootstrap("bob"));
    const again = state().bootstrapWorkspace();
    await state().bootstrapWorkspace();
    second.resolve(bootstrap());
    await again;
    expect(state().currentUser?.id).toBe("bob");
    expect(nativeBridge.connectSocket).toHaveBeenCalledTimes(1);
  });

  it("never restores an unowned legacy draft to the next authenticated member", async () => {
    localStorage.setItem("duallane:mobile:drafts:v1", JSON.stringify({ group: { text: "来历不明" } }));
    localStorage.setItem("duallane:mobile:shell:v1", JSON.stringify(bootstrap("bob")));
    await state().bootstrapWorkspace();
    expect(state().drafts).toEqual({});
  });

  it.each([
    { snapshot: session("sign-in-A"), allowed: true },
    { snapshot: session(), allowed: false },
    { snapshot: session("sign-in-B"), allowed: false },
    { snapshot: session("sign-in-A", "https://other.test"), allowed: false },
  ])("only restores a cold shell with a matching authenticated native session ($allowed)", async ({ snapshot, allowed }) => {
    await state().bootstrapWorkspace();
    state().setDraft("group", "未发送", "reply");
    state().applyRealtimeEvent({ type: "message.created", seq: 11, payload: {
      conversationId: "group", message: { id: "persisted", authorId: "bob", plainText: "本地历史" },
    } });
    await vi.advanceTimersByTimeAsync(500);
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState());
    vi.mocked(nativeBridge.getSessionSnapshot).mockReturnValue(snapshot);
    vi.mocked(mobileApi.getBootstrap).mockRejectedValue(new Error("offline"));
    await state().bootstrapWorkspace();
    expect(state().currentUser?.id).toBe(allowed ? "alice" : undefined);
    expect(state().drafts.group?.text).toBe(allowed ? "未发送" : undefined);
    expect(state().messagesByConv.group?.[0]?.id).toBe(allowed ? "persisted" : undefined);
  });

  it("lets legacy hosts restore an owned draft only after a matching server bootstrap", async () => {
    vi.mocked(nativeBridge.getSessionSnapshot).mockReturnValue(session());
    await state().bootstrapWorkspace();
    state().setDraft("group", "旧壳草稿", "reply");
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState());
    const connected = deferred<Record<string, unknown>>();
    vi.mocked(mobileApi.getBootstrap).mockReturnValueOnce(connected.promise);
    const next = state().bootstrapWorkspace();
    expect(state().currentUser).toBeNull();
    expect(state().drafts).toEqual({});
    connected.resolve(bootstrap());
    await next;
    expect(state().drafts.group).toMatchObject({ text: "旧壳草稿", replyToMessageId: "reply" });
  });

  it("refreshes an open V1 summary-only conversation and supersedes a pre-disconnect read", async () => {
    const row = (id: number) => ({
      id: "m" + id, authorId: "bob", plainText: "旧消息" + id, createdAt: new Date(id * 1000).toISOString(),
    });
    const cached = [row(1), row(2), row(3)];
    const original = deferred<{ messages: ReturnType<typeof row>[] }>();
    const api = vi.mocked(mobileApi.listMessages);
    api.mockImplementation(async (id) => ({ messages: id === "group" ? cached : [] }));
    await state().bootstrapWorkspace();
    await vi.advanceTimersByTimeAsync(0);
    useNavStore.setState({ activeChatId: "group" });
    useWorkspaceStore.setState({
      historyTarget: { conversationId: "group", messageId: "m1", state: "located" },
      historyGapsByConv: { group: ["m1"] },
    });
    const latest = [row(3), row(4)];
    api.mockReturnValueOnce(original.promise).mockImplementation(async (id) => ({ messages: id === "group"
      ? [{ ...latest[0], plainText: "", recalledAt: "2026-12-11T11:00:00Z" }, latest[1]] : [] }));
    const staleLoad = state().loadConversationMessages("group");
    vi.mocked(mobileApi.getBootstrap).mockResolvedValueOnce(bootstrap("alice", 99));
    await state().bootstrapWorkspace();
    await vi.advanceTimersByTimeAsync(0);
    expect(state().messagesByConv.group.at(-1)?.id).toBe("m4");
    expect(state().messagesByConv.group.find((m) => m.id === "m3")?.recalledAt).toBeTruthy();
    expect(state().historyTarget?.messageId).toBe("m1");
    expect(state().historyGapsByConv.group).toEqual(["m1"]);
    original.resolve({ messages: cached });
    expect(await staleLoad).toBe(true);
    expect(state().messagesByConv.group.at(-1)?.id).toBe("m4");
    expect(state().messagesByConv.group.some((m) => m.plainText === "旧消息3")).toBe(false);
  });

  it("removes departed conversations without disturbing another chat's position on refresh", async () => {
    await state().bootstrapWorkspace();
    await vi.advanceTimersByTimeAsync(0);
    state().setDraft("group", "应当清理");
    state().setDraft("saved", "仍可访问");
    useNavStore.setState({ activeChatId: "saved" });
    const saved = {
      conversationId: "saved", senderId: "alice", senderName: "我", reactions: {}, plainText: "历史记录",
    };
    useWorkspaceStore.setState({
      messagesByConv: { ...state().messagesByConv, saved: [
        { ...saved, id: "keep-id", createdAt: "2026-01-01T00:00:00Z" },
        { ...saved, id: "target", createdAt: "2026-01-04T00:00:00Z" },
      ] },
      historyTarget: { conversationId: "saved", messageId: "target", state: "located" },
      historyGapsByConv: { group: ["removed-id"], saved: ["keep-id"] },
    });
    const payload = bootstrap();
    payload.conversations.shift();
    vi.mocked(mobileApi.listMessages).mockResolvedValue({ messages: [
      { ...saved, id: "target", createdAt: "2026-01-04T00:00:00Z" },
    ] });
    vi.mocked(mobileApi.getBootstrap).mockResolvedValue(payload);
    await state().bootstrapWorkspace();
    expect(state().historyTarget?.messageId).toBe("target");
    expect(state().historyGapsByConv).toMatchObject({ saved: ["keep-id"] });
    expect(state().historyGapsByConv.group).toBeUndefined();
    expect(state().messagesByConv.group).toBeUndefined();
    expect(state().drafts.saved.text).toBe("仍可访问");
    expect(state().drafts.group).toBeUndefined();
    expect(JSON.stringify(localStorage)).not.toContain("应当清理");
  });

  it("deduplicates only the original sender's optimistic row when bootstrap precedes HTTP", async () => {
    await state().bootstrapWorkspace();
    const send = deferred<Record<string, unknown>>();
    vi.spyOn(mobileApi, "sendMessage").mockReturnValue(send.promise);
    const writing = state().sendWorkspaceMessage("group", "发送的正文");
    const clientMessageId = vi.mocked(mobileApi.sendMessage).mock.calls[0][2]?.clientMessageId;
    const payload = bootstrap();
    const latestMessages = [
      { id: "one", authorId: "alice", clientMessageId, plainText: "发送的正文", createdAt: "2026-01-01T00:00:00Z" },
      { id: "two", authorId: "bob", clientMessageId, plainText: "其他成员", createdAt: "2026-01-01T00:00:01Z" },
    ];
    vi.mocked(mobileApi.getBootstrap).mockResolvedValue({ ...payload, conversations: [
      { ...payload.conversations[0], latestMessages }, payload.conversations[1],
    ] });
    await state().bootstrapWorkspace();
    expect(state().messagesByConv.group.map((row) => row.id)).toEqual(["one", "two"]);
    send.resolve({ message: latestMessages[0] });
    await writing;
    expect(state().conversations.group.lastMessageText).toBe("其他成员");
  });

  it("keeps a failed draft and its idempotency key across a verified cold restart", async () => {
    await state().bootstrapWorkspace();
    vi.spyOn(mobileApi, "sendMessage").mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ message: { id: "received", authorId: "alice", plainText: "再次发送" } });
    state().setDraft("group", "再次发送");
    await state().sendWorkspaceMessage("group", "再次发送");
    await vi.advanceTimersByTimeAsync(500);
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState());
    vi.mocked(mobileApi.getBootstrap).mockRejectedValue(new Error("offline"));
    await state().bootstrapWorkspace();
    expect(state().messagesByConv.group[0].status).toBe("failed");
    await state().sendWorkspaceMessage("group", state().drafts.group.text);
    const [first, retry] = vi.mocked(mobileApi.sendMessage).mock.calls;
    expect(first[2]?.clientMessageId).toBe(retry[2]?.clientMessageId);
    expect(state().drafts.group).toBeUndefined();
    expect(state().messagesByConv.group.map((m) => m.id)).toEqual(["received"]);
  });

  it("does not let a delayed resume snapshot erase newer unread messages or a newly visible chat", async () => {
    const stale = deferred<Record<string, unknown>>();
    const latest = deferred<Record<string, unknown>>();
    await state().bootstrapWorkspace();
    const sockets = vi.mocked(nativeBridge.connectSocket);
    const source = sockets.mock.calls[0][2];
    source.onOpen?.();
    source.onMessage?.(JSON.stringify({ type: "ready", currentSeq: 10, replayCount: 0 }));
    vi.mocked(mobileApi.getBootstrap).mockReturnValueOnce(stale.promise).mockReturnValueOnce(latest.promise);
    const resume = state().bootstrapWorkspace();
    const updates = ["group", "new-chat"].map((id, index) => ({
      id, type: "group", title: id, unreadCount: 1, lastMessageId: "m" + id, lastMessageText: "新消息" + index,
    }));
    for (const [index, row] of updates.entries()) {
      source.onMessage?.(JSON.stringify({ type: "event", event: { type: "message.created", seq: 11 + index, payload: {
        conversationId: row.id, message: { id: row.lastMessageId, authorId: "bob", plainText: row.lastMessageText },
      } } }));
    }
    state().setDraft("new-chat", "保留这份草稿");
    stale.resolve(bootstrap());
    await vi.advanceTimersByTimeAsync(0);
    expect(state().conversations.group).toMatchObject({ unreadCount: 1, lastMessageText: "新消息0" });
    expect(state().conversations["new-chat"]).toMatchObject({ unreadCount: 1, lastMessageId: "mnew-chat" });
    expect(state().drafts["new-chat"]?.text).toBe("保留这份草稿");
    expect(mobileApi.getBootstrap).toHaveBeenCalledTimes(3);
    expect(sockets).toHaveBeenCalledTimes(1);
    source.onMessage?.(JSON.stringify({ type: "event", event: { type: "conversation.member_removed",
      seq: 20, payload: { conversationId: "new-chat", userId: "alice" } } }));
    const view = bootstrap("alice", 12);
    latest.resolve({ ...view, conversations: [...updates, view.conversations[1]] });
    await resume;
    expect(state().drafts["new-chat"]?.text).toBe("保留这份草稿");
    expect(state().conversations.group.unreadCount).toBe(1);
    expect(sockets).toHaveBeenCalledTimes(2);
    sockets.mock.calls[1][2].onOpen?.();
    expect(sockets.mock.results[1].value.send).toHaveBeenCalledWith(JSON.stringify({ type: "hello", version: 1, lastSeq: 12 }));
  });

  it("continues a required snapshot after leaving a group invalidates an older request", async () => {
    await state().bootstrapWorkspace();
    const stale = deferred<Record<string, unknown>>();
    const leave = deferred<{ ok: boolean; conversationId: string }>();
    vi.spyOn(mobileApi, "leaveGroupConversation").mockReturnValueOnce(leave.promise);
    const leaving = state().leaveGroup("group");
    const view = bootstrap("alice", 13);
    view.conversations.shift();
    vi.mocked(mobileApi.getBootstrap).mockReturnValueOnce(stale.promise).mockResolvedValueOnce(view);
    const sockets = vi.mocked(nativeBridge.connectSocket);
    sockets.mock.calls[0][2].onMessage?.(JSON.stringify({ type: "sync.required" }));
    expect(mobileApi.getBootstrap).toHaveBeenCalledTimes(2);
    leave.resolve({ ok: true, conversationId: "group" });
    await leaving;
    await vi.advanceTimersByTimeAsync(0);
    expect(state().conversations.group).toBeUndefined();
    expect(mobileApi.getBootstrap).toHaveBeenCalledTimes(3);
    expect(sockets).toHaveBeenCalledTimes(2);
    sockets.mock.calls[1][2].onOpen?.();
    expect(sockets.mock.results[1].value.send).toHaveBeenCalledWith(JSON.stringify({ type: "hello", version: 1, lastSeq: 13 }));
    sockets.mock.calls[1][2].onMessage?.(JSON.stringify({ type: "ready", currentSeq: 13, replayCount: 0 }));
    stale.resolve(bootstrap());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(state().connectionStatus).toBe("connected");
    expect(state().conversations.group).toBeUndefined();
    expect(sockets).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])("recovers a re-invitation after a failed membership snapshot (refresh in flight: %s)", async (inFlight) => {
    await state().bootstrapWorkspace();
    const send = groupEvents();
    state().setDraft("group", "退群前的草稿");
    send(11, "conversation.member_removed", { userId: "alice" });
    vi.mocked(mobileApi.getBootstrap)
      .mockRejectedValueOnce(new ApiClientError("unavailable", "暂时不可用", 503))
      .mockResolvedValueOnce(bootstrap("alice", 14));
    if (inFlight) void state().bootstrapWorkspace();
    send(12, "conversation.member_added", { userId: "alice" });
    send(12, "conversation.member_added", { userId: "alice" });
    const conversation = { id: "group", type: "group", title: "旧群名", members: [{ id: "alice" }] };
    send(13, "conversation.updated", { conversation });
    send(14, "message.created", { conversation, message: { id: "late", kind: "system", plainText: "旧内容" } });
    await vi.advanceTimersByTimeAsync(1799);
    expect(mobileApi.getBootstrap).toHaveBeenCalledTimes(2);
    expect(state().conversations.group).toBeUndefined();
    expect(state().messagesByConv.group).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(mobileApi.getBootstrap).toHaveBeenCalledTimes(3);
    expect(state().conversations.group).toMatchObject({ title: "共同群", memberIds: ["alice", "bob"] });
    expect(state().conversationOrder).toEqual(["group", "saved"]);
    expect(state().drafts.group).toBeUndefined();
    expect(state().messagesByConv.group ?? []).toEqual([]);
    const sockets = vi.mocked(nativeBridge.connectSocket);
    sockets.mock.calls[1][2].onOpen?.();
    expect(sockets.mock.results[1].value.send).toHaveBeenCalledWith(JSON.stringify({ type: "hello", version: 1, lastSeq: 14 }));
  });

  it("rejects a re-invitation snapshot overtaken by another removal", async () => {
    await state().bootstrapWorkspace();
    const send = groupEvents();
    const joined = deferred<Record<string, unknown>>();
    const latest = deferred<Record<string, unknown>>();
    vi.mocked(mobileApi.getBootstrap).mockReturnValueOnce(joined.promise).mockReturnValueOnce(latest.promise);
    send(11, "conversation.member_removed", { userId: "alice" });
    send(12, "conversation.member_added", { userId: "alice" });
    send(13, "conversation.member_removed", { userId: "alice" });
    joined.resolve(bootstrap("alice", 12));
    await vi.advanceTimersByTimeAsync(0);
    expect(mobileApi.getBootstrap).toHaveBeenCalledTimes(3);
    expect(state().conversations.group).toBeUndefined();
    const left = bootstrap("alice", 13);
    left.conversations.shift();
    latest.resolve(left);
    await vi.advanceTimersByTimeAsync(0);
    expect(state().conversationOrder).toEqual(["saved"]);
    expect(state().messagesByConv.group).toBeUndefined();
  });

  it("keeps duplicate joins within the recovery budget and respects a later removal", async () => {
    await state().bootstrapWorkspace();
    const member = (action: "added" | "removed") => state().applyRealtimeEvent({
      type: "conversation.member_" + action, payload: { conversationId: "group", userId: "alice" },
    });
    member("removed");
    vi.mocked(mobileApi.getBootstrap).mockRejectedValue(new Error("offline"));
    member("added");
    await vi.advanceTimersByTimeAsync(500);
    member("added");
    expect(mobileApi.getBootstrap).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(mobileApi.getBootstrap).toHaveBeenCalledTimes(6);
    expect(state().connectionStatus).toBe("offline");
    expect(state().conversations.group).toBeUndefined();
    const left = bootstrap("alice", 20);
    left.conversations.shift();
    vi.mocked(mobileApi.getBootstrap).mockResolvedValueOnce(left);
    state().retryWorkspaceConnection();
    await vi.advanceTimersByTimeAsync(0);
    expect(mobileApi.getBootstrap).toHaveBeenCalledTimes(7);
    expect(state().conversations.group).toBeUndefined();
    state().applyRealtimeEvent({ type: "message.created", payload: {
      conversationId: "group", message: { id: "late", plainText: "旧内容" },
    } });
    expect(state().messagesByConv.group).toBeUndefined();
  });

  it("discards a stale socket, retries sync.required and accepts an authoritative cursor rollback", async () => {
    vi.mocked(mobileApi.getBootstrap)
      .mockResolvedValueOnce(bootstrap("alice", 90))
      .mockRejectedValueOnce(new ApiClientError("unavailable", "暂时不可用", 503))
      .mockResolvedValueOnce(bootstrap("alice", 18));
    await state().bootstrapWorkspace();
    const connections = vi.mocked(nativeBridge.connectSocket);
    const first = connections.mock.calls[0][2];
    first.onOpen?.();
    first.onMessage?.(JSON.stringify({ type: "sync.required", currentSeq: 16 }));
    first.onMessage?.(JSON.stringify({ type: "ready", currentSeq: 97, replayCount: 0 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(connections.mock.results[0].value.close).toHaveBeenCalledTimes(1);
    expect(connections).toHaveBeenCalledTimes(1);
    expect(state().connectionStatus).not.toBe("connected");
    await vi.advanceTimersByTimeAsync(2_000);
    connections.mock.calls[1][2].onOpen?.();
    expect(connections.mock.results[1].value.send).toHaveBeenCalledWith(JSON.stringify({ type: "hello", version: 1, lastSeq: 18 }));
  });

  it("bounds failed rebootstrap attempts and cancels retries on logout", async () => {
    await state().bootstrapWorkspace();
    vi.mocked(mobileApi.getBootstrap).mockRejectedValue(new Error("offline"));
    const first = vi.mocked(nativeBridge.connectSocket).mock.calls[0][2];
    first.onMessage?.(JSON.stringify({ type: "sync.required" }));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(mobileApi.getBootstrap).toHaveBeenCalledTimes(6);
    expect(state().connectionStatus).toBe("offline");
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(0);
    expect(mobileApi.getBootstrap).toHaveBeenCalledTimes(7);
    await state().logout();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(mobileApi.getBootstrap).toHaveBeenCalledTimes(7);
    expect(nativeBridge.connectSocket).toHaveBeenCalledTimes(1);
  });

  it("bounds failed sockets, ignores duplicate close events and rechecks the account on manual retry", async () => {
    await state().bootstrapWorkspace();
    const sockets = vi.mocked(nativeBridge.connectSocket);
    expect(state().connectionStatus).toBe("reconnecting");
    for (const [index, delay] of [1600, 3200, 6400, 12800].entries()) {
      const socket = sockets.mock.calls[index][2];
      socket.onError?.("socket_failure");
      socket.onClose?.();
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(sockets).toHaveBeenCalledTimes(index + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(sockets).toHaveBeenCalledTimes(index + 2);
    }
    sockets.mock.calls[4][2].onClose?.();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(sockets).toHaveBeenCalledTimes(5);
    expect(state().connectionStatus).toBe("offline");
    state().retryWorkspaceConnection();
    state().retryWorkspaceConnection();
    await vi.advanceTimersByTimeAsync(0);
    expect(mobileApi.getBootstrap).toHaveBeenCalledTimes(2);
    expect(sockets).toHaveBeenCalledTimes(6);
    sockets.mock.calls[5][2].onMessage?.(JSON.stringify({ type: "ready", currentSeq: 12, replayCount: 0 }));
    expect(state().connectionStatus).toBe("connected");
    sockets.mock.calls[5][2].onClose?.();
    await vi.advanceTimersByTimeAsync(1600);
    expect(sockets).toHaveBeenCalledTimes(7);
    sockets.mock.calls[6][2].onClose?.();
    await state().logout();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(sockets).toHaveBeenCalledTimes(7);
  });

  it("bounds stalled dials and handshakes, then resumes once when connectivity returns", async () => {
    await state().bootstrapWorkspace();
    const sockets = vi.mocked(nativeBridge.connectSocket);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(sockets.mock.results[0].value.close).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1600);
    sockets.mock.calls[1][2].onOpen?.();
    await vi.advanceTimersByTimeAsync(3800);
    expect(sockets.mock.results[1].value.close).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sockets).toHaveBeenCalledTimes(5);
    expect(state().connectionStatus).toBe("offline");
    window.dispatchEvent(new Event("online"));
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(0);
    expect(mobileApi.getBootstrap).toHaveBeenCalledTimes(2);
    expect(sockets).toHaveBeenCalledTimes(6);
    await state().logout();
    sockets.mock.calls[5][2].onMessage?.(JSON.stringify({ type: "ready", currentSeq: 1, replayCount: 0 }));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sockets).toHaveBeenCalledTimes(6);
    expect(state().authStatus).toBe("unauthenticated");
  });

  it("resumes from delivered events if the socket closes midway through replay", async () => {
    await state().bootstrapWorkspace();
    const [,, first] = vi.mocked(nativeBridge.connectSocket).mock.calls[0];
    first.onOpen?.();
    first.onMessage?.(JSON.stringify({ type: "ready", currentSeq: 18, replayCount: 3 }));
    first.onMessage?.(JSON.stringify({ type: "event", event: { type: "message.created", seq: 12, payload: {
      conversationId: "group", message: { id: "m-12", authorId: "bob", plainText: "已收到" },
    } } }));
    first.onClose?.();
    await vi.advanceTimersByTimeAsync(1700);
    const connections = vi.mocked(nativeBridge.connectSocket);
    connections.mock.calls[1][2].onOpen?.();
    expect(connections.mock.results[1].value.send).toHaveBeenCalledWith(JSON.stringify({ type: "hello", version: 1, lastSeq: 12 }));
    connections.mock.calls[1][2].onMessage?.(JSON.stringify({ type: "ready", currentSeq: 18, replayCount: 0 }));
    connections.mock.calls[1][2].onClose?.();
    await vi.advanceTimersByTimeAsync(1700);
    connections.mock.calls[2][2].onOpen?.();
    expect(connections.mock.results[2].value.send).toHaveBeenCalledWith(JSON.stringify({ type: "hello", version: 1, lastSeq: 18 }));
  });
});
