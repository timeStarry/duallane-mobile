import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nativeBridge, type PickedNativeFile } from "@/native/bridge";
import { ApiClientError, mobileApi } from "@/shared/api";
import { workspaceCacheOwner } from "@/store/workspace-cache";
import { useUpdateStore } from "@/shared/updater";
import { MeTab } from "@/screens/MeTab";
import { EntryScreen } from "@/screens/EntryScreen";
import { DirectTab } from "@/screens/DirectTab";
import * as direct from "@/shared/p2p-crypto";
import { useWorkspaceStore } from "@/store/workspace-store";
import { useNavStore } from "@/store/nav-store";

const state = useWorkspaceStore.getState;
const sockets: direct.P2PRoomTransport[] = [];
const events: direct.P2PRoomTransportCallbacks[] = [];
const photo: PickedNativeFile = { id: "file", name: "私人图片.png", size: 3, mimeType: "image/png" };
const incoming = (blobUrl: string) => ({
  id: "file-1", author: "访客", caption: "", at: new Date().toISOString(),
  attachment: { fileName: photo.name, mimeType: photo.mimeType, byteSize: 3, blobUrl },
});
async function join() {
  await state().joinP2PRoom("room", await direct.generateRoomKeyString());
  events.at(-1)!.onPresenceChange({ status: "peer_connected", connectedPeers: 2, remotePeerCount: 1 });
}

async function stageUpdate() {
  vi.spyOn(nativeBridge, "isNativeAndroid").mockReturnValue(true);
  vi.spyOn(nativeBridge, "downloadAndStageOta").mockResolvedValue({ ok: true, version: "1.2.1", bundleId: "candidate" });
  const apply = vi.spyOn(nativeBridge, "applyStagedOta").mockImplementation(() => {});
  useUpdateStore.setState({
    otaStagedBundleId: null, installing: false,
    latestRelease: {
      version: "1.2.1", tagName: "v1.2.1", title: "测试更新", notes: "", publishedAt: "",
      htmlUrl: "", apkUrl: "", apkName: "", apkSizeBytes: 0, source: "server",
      ota: { enabled: true, version: "1.2.1", bundleId: "candidate", minNativeVersionCode: 10200,
        byteSize: 100, sha256: "b".repeat(64), otaUrl: "https://local.test/ota.zip" },
    },
  });
  expect(await useUpdateStore.getState().performOtaUpdate(true)).toEqual({ ok: true });
  return apply;
}

describe("private direct session isolation", () => {
  beforeEach(() => {
    localStorage.clear();
    sockets.length = events.length = 0;
    useWorkspaceStore.setState({ ...useWorkspaceStore.getInitialState(), currentUser: { id: "user", displayName: "共享空间的昵称", role: "member" } });
    useNavStore.setState(useNavStore.getInitialState());
    vi.stubGlobal("URL", class extends URL {
      static revokeObjectURL = vi.fn();
      static createObjectURL = vi.fn(() => "blob:sent");
    });
    vi.spyOn(nativeBridge, "haptic").mockImplementation(() => {});
    vi.spyOn(nativeBridge, "readPickedFileBytes").mockResolvedValue(new Uint8Array([1, 2, 3]));
    vi.spyOn(nativeBridge, "pickMedia").mockResolvedValue([photo]);
    vi.spyOn(direct, "connectP2PRoomTransport").mockImplementation((_room, _key, callbacks) => {
      const transport = {
        isOpen: () => true, close: vi.fn(),
        sendFile: vi.fn().mockResolvedValue(true), sendChat: vi.fn().mockResolvedValue(true),
      };
      events.push(callbacks);
      sockets.push(transport);
      return transport;
    });
  });

  afterEach(() => {
    cleanup();
    state().leaveP2PRoom();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("preserves the room, scroll, files and draft on malformed or repeated invitations", async () => {
    await join();
    const current = state().p2pRoom!;
    const epoch = state().p2pEpoch;
    events[0].onIncomingFile(incoming("blob:protected"));
    state().setP2PReadingOffset(epoch, 76);
    state().setP2PDraft("继续填写");
    for (const url of [
      "com.timestarry.duallane://direct/another#k=invalid",
      "/direct/another#k=" + "B".repeat(43),
      "/direct/another#k=" + "A".repeat(43) + "&k=extra",
      "/direct/another/unexpected#k=" + "A".repeat(43),
      current.shareUrl,
    ]) await state().handleDeepLink(url);
    await expect(state().joinP2PRoom("other", "invalid")).rejects.toThrow();
    expect(state().p2pRoom).toBe(current);
    expect(state().getP2PReadingOffset(epoch)).toBe(76);
    expect(state().p2pDraft).toBe("继续填写");
    expect(state().p2pMessages).toHaveLength(1);
    expect(sockets[0].close).not.toHaveBeenCalled();
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    expect(useNavStore.getState().pendingDirectInvite).toBeNull();
  });

  it("handles Android WebView custom schemes with an opaque path and no host", async () => {
    await join();
    const previous = state().p2pRoom;
    state().setP2PDraft("暂时保留");
    // WebView 122 exposes the authority as part of the path for app schemes.
    vi.stubGlobal("URL", class extends URL {
      get host() { return this.protocol === "com.timestarry.duallane:" ? "" : super.host; }
      get pathname() {
        return this.protocol === "com.timestarry.duallane:" ? "//" + super.host + super.pathname : super.pathname;
      }
    });
    const key = await direct.generateRoomKeyString();
    const nav = useNavStore.getState;
    for (const malformed of [
      "com.timestarry.duallane://r/broken?invite=other#k=x&k=y",
      "com.timestarry.duallane:///direct/broken?invite=other",
      "com.timestarry.duallane://DIRECT/broken?invite=other",
      "com.timestarry.duallane://open?invite=other#k=invalid",
    ]) {
      await state().handleDeepLink("com.timestarry.duallane://direct/next_room#k=" + key);
      const stale = nav().pendingDirectInvite;
      expect(stale).toBeTypeOf("function");
      expect(nav().toast).toBeNull();
      await state().handleDeepLink(malformed);
      expect(nav().pendingDirectInvite).toBeNull();
      expect(nav().toast?.message).toContain("邀请链接无效");
      expect(state().pendingInviteCode).not.toBe("other");
      await stale!();
      expect(state().p2pRoom).toBe(previous);
      expect(state().p2pDraft).toBe("暂时保留");
    }
    await state().handleDeepLink("com.timestarry.duallane://r/next_room#k=" + key);
    expect(nav().toast).toBeNull();
    await nav().pendingDirectInvite!();
    expect(state().p2pRoom?.roomId).toBe("next_room");
    expect(sockets[0].close).toHaveBeenCalledOnce();
  });

  it("asks before replacing a room, supports system back and invalidates stale confirmations", async () => {
    await join();
    const room = state().p2pRoom!;
    state().setP2PDraft("暂时保留");
    const nav = useNavStore.getState;
    const key = await direct.generateRoomKeyString();
    const url = "com.timestarry.duallane://direct/room#k=" + key;
    await state().handleDeepLink(url);
    const cancelled = nav().pendingDirectInvite!;
    expect(cancelled).toBeTypeOf("function");
    expect(state().p2pRoom).toBe(room);
    expect(JSON.stringify(nav())).not.toContain(key);
    expect(nav().popBack()).toBe(true);
    expect(nav().pendingDirectInvite).toBeNull();
    await state().handleDeepLink(url);
    await cancelled();
    expect(state().p2pRoom).toBe(room);
    expect(state().p2pDraft).toBe("暂时保留");
    await nav().pendingDirectInvite!();
    expect(state().p2pRoom?.shareUrl).toBe(direct.buildP2PShareUrl("room", key));
    expect(state().p2pDraft).toBe("");
    expect(sockets[0].close).toHaveBeenCalledOnce();
    expect(nav().pendingDirectInvite).toBeNull();
    await state().handleDeepLink(room.shareUrl);
    const late = nav().pendingDirectInvite!;
    state().leaveP2PRoom();
    await late();
    expect(state().p2pRoom).toBeNull();
    expect(sockets).toHaveLength(2);
  });

  it("lets the user cancel sign-out without losing a minimized room, and releases it on confirmation", async () => {
    await join();
    state().setP2PDraft("仍在写");
    vi.spyOn(nativeBridge, "logout").mockImplementation(() => {});
    useWorkspaceStore.setState({ authStatus: "authenticated" });
    useNavStore.setState({ activeTab: "me" });
    render(<MeTab />);
    const signOut = () => fireEvent.click(screen.getByRole("button", { name: "退出当前账号" }));
    signOut();
    expect(screen.getByRole("dialog")).toHaveTextContent("未另存的文件");
    act(() => { useNavStore.getState().popBack(); });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(state().p2pDraft).toBe("仍在写");
    expect(sockets[0].close).not.toHaveBeenCalled();
    signOut();
    fireEvent.click(screen.getByRole("button", { name: "退出并清空" }));
    expect(nativeBridge.logout).toHaveBeenCalledOnce();
    expect(sockets[0].close).toHaveBeenCalledOnce();
    expect(state().p2pRoom).toBeNull();
  });

  it("discards a minimized room and pending invitations only on a confirmed server change", async () => {
    const guest = { apiOrigin: "https://local.test", authenticated: false, platform: "android", appVersion: "1.2.0", versionCode: 10200 };
    vi.spyOn(nativeBridge, "getSessionSnapshot").mockImplementation(() => ({ ...guest }));
    const saveOrigin = vi.spyOn(nativeBridge, "setApiOrigin").mockImplementation((apiOrigin) => {
      guest.apiOrigin = apiOrigin;
      return { ok: true, apiOrigin };
    });
    useWorkspaceStore.setState({ authStatus: "unauthenticated", currentUser: null, pendingInviteCode: "previous" });
    await join();
    events[0].onIncomingFile(incoming("blob:previous"));
    state().setP2PDraft("私密草稿");
    render(<EntryScreen />);
    const edit = (value: string) => {
      fireEvent.click(screen.getByRole("button", { name: "服务器设置" }));
      fireEvent.change(screen.getByLabelText("服务器地址"), { target: { value } });
    };
    edit("https://LOCAL.test:443/");
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(sockets[0].close).not.toHaveBeenCalled();
    expect(state().p2pDraft).toBe("私密草稿");
    edit("https://other.test");
    expect(screen.getByRole("dialog")).toHaveTextContent("直连");
    fireEvent.click(screen.getByRole("button", { name: "关闭弹窗" }));
    expect(state().p2pDraft).toBe("私密草稿");
    edit("https://other.test");
    fireEvent.click(screen.getByRole("button", { name: "切换并清空直连" }));
    expect(saveOrigin).toHaveBeenCalledOnce();
    expect(guest.apiOrigin).toBe("https://other.test");
    expect(state()).toMatchObject({ p2pRoom: null, p2pDraft: "", p2pMessages: [], pendingInviteCode: "" });
    expect(sockets[0].close).toHaveBeenCalledOnce();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:previous");
  });

  it("defers a staged interface update until a minimized private room and its files are released", async () => {
    await join();
    events[0].onIncomingFile(incoming("blob:protected"));
    useNavStore.setState({ directOverlayOpen: true });
    useNavStore.getState().setDirectOverlayOpen(false);
    const apply = await stageUpdate();
    expect(apply).not.toHaveBeenCalled();
    expect(state().p2pMessages[0].attachment?.blobUrl).toBe("blob:protected");
    // A replacement room must not expose a transient idle window during key derivation.
    await join();
    expect(apply).not.toHaveBeenCalled();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:protected");
    state().leaveP2PRoom();
    expect(apply).toHaveBeenCalledOnce();
  });

  it("does not reload in the middle of a private send when consuming the last draft", async () => {
    await join();
    const text = "准备出发";
    state().setP2PDraft(text);
    const apply = await stageUpdate();
    let done!: (ok: boolean) => void;
    vi.mocked(sockets[0].sendChat).mockReturnValueOnce(new Promise((resolve) => { done = resolve; }));
    const sent = state().sendP2PMessage(text);
    expect(state().p2pDraft).toBe("");
    expect(apply).not.toHaveBeenCalled();
    done(true);
    await sent;
    expect(apply).not.toHaveBeenCalled();
    state().leaveP2PRoom();
    expect(apply).toHaveBeenCalledOnce();
  });

  it.each(["401", "native-expiry", "disabled"] as const)(
    "keeps an open direct room, its transport and unsaved files on automatic workspace %s", async (failure) => {
      const login = {
        cacheSessionId: "sign-in-A", authenticated: true, apiOrigin: "https://local.test",
        platform: "android", appVersion: "1.1.0", versionCode: 10100,
      };
      useWorkspaceStore.setState({
        authStatus: "authenticated", cacheOwner: workspaceCacheOwner(login, "user"), cacheSessionId: login.cacheSessionId,
        drafts: { group: { text: "应当清除的共享空间草稿" } },
      });
      vi.spyOn(nativeBridge, "isNativeAndroid").mockReturnValue(true);
      vi.spyOn(nativeBridge, "getSessionSnapshot").mockReturnValue(failure === "native-expiry"
        ? { ...login, cacheSessionId: undefined, authenticated: false } : login);
      const bootstrap = vi.spyOn(mobileApi, "getBootstrap");
      if (failure === "401") bootstrap.mockRejectedValue(new ApiClientError("expired", "请登录", 401));
      else bootstrap.mockResolvedValue({ auth: { enabled: false } });
      await join();
      useNavStore.setState({ directOverlayOpen: true, activeChatId: "group", searchOpen: true });
      events[0].onIncomingFile(incoming("blob:active"));
      state().setP2PDraft("不要丢失的直连草稿");
      const room = state().p2pRoom;
      await state().bootstrapWorkspace();
      expect(state()).toMatchObject({
        authStatus: "unauthenticated", currentUser: null, drafts: {}, p2pDraft: "不要丢失的直连草稿",
      });
      expect(state().p2pRoom).toBe(room);
      expect(useNavStore.getState()).toMatchObject({
        entryLane: "direct_guest", directOverlayOpen: false, activeChatId: null, searchOpen: false,
      });
      expect(URL.revokeObjectURL).not.toHaveBeenCalledWith("blob:active");
      expect(sockets[0].close).not.toHaveBeenCalled();
      events[0].onIncomingChat({ id: "live", at: new Date().toISOString(), author: "访客", body: "仍能收信" });
      expect(state().p2pMessages.map((m) => m.id)).toEqual(["file-1", "live"]);
      expect(JSON.stringify(localStorage)).not.toContain("不要丢失的直连草稿");
      expect(JSON.stringify(localStorage)).not.toContain("blob:active");
      vi.spyOn(nativeBridge, "logout").mockImplementation(() => {});
      await state().logout();
      expect(sockets[0].close).toHaveBeenCalledTimes(1);
      expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:active");
    }
  );

  it("does not forward a file to a replacement transport even when the room id is reused", async () => {
    await join();
    let finish!: (bytes: Uint8Array) => void;
    vi.mocked(nativeBridge.readPickedFileBytes).mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const pending = state().sendP2PPickedFile(photo.id, photo.name, photo.mimeType);
    await join();
    finish(new Uint8Array([1, 2, 3]));
    await pending;
    for (const socket of sockets) expect(socket.sendFile).not.toHaveBeenCalled();
    expect(state().p2pMessages).toEqual([]);
  });

  it("binds the picker to the original room before Android returns a file", async () => {
    await join();
    let finish!: (files: PickedNativeFile[]) => void;
    vi.mocked(nativeBridge.pickMedia).mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    render(<DirectTab />);
    fireEvent.click(screen.getByRole("button", { name: "发送加密图片" }));
    await act(join);
    await act(async () => finish([{ ...photo, previewDataUrl: "blob:picker" }]));
    expect(nativeBridge.readPickedFileBytes).not.toHaveBeenCalled();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:picker");
    expect(state().p2pMessages).toEqual([]);
  });

  it("drops old callbacks, invalidates the draft and releases all received previews", async () => {
    await join();
    state().setP2PDraft("私密草稿");
    const old = events[0];
    old.onIncomingFile(incoming("blob:first"));
    old.onIncomingFile(incoming("blob:duplicate"));
    useNavStore.getState().setLightboxMedia({ src: "blob:first" });
    await join();
    old.onIncomingChat({ id: "late", at: new Date().toISOString(), author: "访客", body: "旧消息" });
    old.onIncomingFile(incoming("blob:late"));
    old.onPresenceChange({ status: "disconnected", connectedPeers: 0, remotePeerCount: 0 });
    old.onKeyMismatch();
    expect(state().p2pRoom?.keyMismatchWarning).toBeFalsy();
    expect(state().p2pRoom?.status).toBe("peer_connected");
    expect(state().p2pDraft).toBe("");
    expect(state().p2pMessages).toEqual([]);
    expect(useNavStore.getState().lightboxMedia).toBeNull();
    for (const url of ["blob:first", "blob:duplicate", "blob:late"]) {
      expect(URL.revokeObjectURL).toHaveBeenCalledWith(url);
    }
    expect(JSON.stringify(localStorage)).not.toContain("私密草稿");
  });

  it("cannot reopen after leave while deriving a shared key or creating a room", async () => {
    const key = await direct.generateRoomKeyString();
    const deriving = state().joinP2PRoom("late", key);
    state().leaveP2PRoom();
    await deriving;
    expect(state().p2pRoom).toBeNull();
    vi.spyOn(direct, "createRemoteP2PRoom").mockResolvedValue({ roomId: "new", inviteLink: "", expiresAt: "", maxPeers: 2 });
    const creating = state().createP2PRoom();
    state().leaveP2PRoom();
    await creating;
    expect(state().p2pRoom).toBeNull();
    expect(sockets).toHaveLength(0);
  });

  it("sends as a guest, retains unsent input, and keeps acknowledgements ahead of local send results", async () => {
    await join();
    const socket = sockets[0];
    state().setP2PDraft("下一条");
    vi.mocked(socket.sendChat).mockImplementationOnce(async ({ id }) => {
      events[0].onDeliveryAck(id);
      return true;
    });
    await state().sendP2PMessage("内置贴纸");
    expect(state().p2pMessages[0]).toMatchObject({ deliveryStatus: "delivered", senderName: "直连访客" });
    expect(state().p2pDraft).toBe("下一条");
    await state().sendP2PPickedFile(photo.id, photo.name, photo.mimeType);
    expect(socket.sendFile).toHaveBeenCalledWith(expect.objectContaining({ author: "直连访客" }));
    events[0].onPresenceChange({ status: "waiting_peer", connectedPeers: 1, remotePeerCount: 0 });
    await state().sendP2PMessage("下一条");
    expect(socket.sendChat).toHaveBeenCalledTimes(1);
    expect(state().p2pDraft).toBe("下一条");
    state().leaveP2PRoom();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:sent");
  });

  it("follows the bottom on reflow without interrupting a reader who scrolled up", async () => {
    await join();
    let resize!: () => void;
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) { resize = callback; }
      observe() {}
      disconnect() {}
    });
    const height = vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(1500);
    const viewport = vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(500);
    events.at(-1)!.onIncomingChat({ id: "reflow", author: "访客", body: "换行前后", at: new Date().toISOString() });
    render(<DirectTab />);
    const list = document.querySelector<HTMLElement>("[data-message-id]")!.parentElement!;
    // jsdom has no layout engine. Chromium's own anchoring can emit a scroll
    // before ResizeObserver and make a width change look like a user gesture.
    expect(list).toHaveClass("[overflow-anchor:none]");
    viewport.mockReturnValue(240);
    list.scrollTop = 1000;
    fireEvent.scroll(list);
    act(() => resize());
    expect(list.scrollTop).toBeGreaterThanOrEqual(1260);
    expect(screen.queryByRole("button", { name: "回到最新消息" })).toBeNull();
    viewport.mockReturnValue(500);
    height.mockReturnValue(1750);
    act(() => resize());
    expect(list.scrollTop).toBeGreaterThanOrEqual(1250);
    expect(screen.queryByRole("button", { name: "回到最新消息" })).toBeNull();

    list.scrollTop = 280;
    fireEvent.scroll(list);
    height.mockReturnValue(1900);
    act(() => resize());
    expect(list.scrollTop).toBe(280);
    expect(screen.getByRole("button", { name: "回到最新消息" })).toBeVisible();

    list.scrollTop = 1230;
    fireEvent.scroll(list);
    viewport.mockReturnValue(780);
    list.scrollTop = 1120;
    fireEvent.scroll(list);
    act(() => resize());
    expect(state().getP2PReadingOffset(state().p2pEpoch)).toBe(1230);
    viewport.mockReturnValue(500);
    act(() => resize());
    expect(list.scrollTop).toBe(1230);
  });

  it("resumes the same private reading position on reopening, but never across room epochs", async () => {
    await join();
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(1600);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(400);
    const incomingText = (id: string) => events.at(-1)!.onIncomingChat({
      id, author: "访客", body: id, at: new Date().toISOString(),
    });
    incomingText("第一条");
    await state().sendP2PMessage("待确认");
    const sent = state().p2pMessages.at(-1)!;
    const history = () => document.querySelector<HTMLElement>("[data-message-id]")!.parentElement!;
    const latest = () => screen.queryByRole("button", { name: "回到最新消息" });
    const one = render(<DirectTab />);
    history().scrollTop = 420;
    fireEvent.scroll(history());
    expect(latest()).toBeVisible();
    act(() => events[0].onDeliveryAck(sent.id));
    expect(history().scrollTop).toBe(420);
    one.unmount();

    incomingText("暂时收起时收到");
    const two = render(<DirectTab />);
    expect(history().scrollTop).toBe(420);
    expect(latest()).toBeVisible();
    fireEvent.click(latest()!);
    expect(history().scrollTop).toBeGreaterThanOrEqual(1200);
    expect(latest()).toBeNull();
    history().scrollTop = 0;
    fireEvent.scroll(history());
    act(() => incomingText("阅读顶部时收到"));
    expect(history().scrollTop).toBe(0);
    await act(async () => state().sendP2PMessage("主动回到底部"));
    expect(history().scrollTop).toBeGreaterThanOrEqual(1200);
    expect(latest()).toBeNull();
    history().scrollTop = 260;
    fireEvent.scroll(history());
    two.unmount();

    await join();
    incomingText("新会话");
    render(<DirectTab />);
    expect(history().scrollTop).toBeGreaterThanOrEqual(1200);
    expect(latest()).toBeNull();
    expect(localStorage.length).toBe(0);
  });

  it("finds local file names and text, jumps to the hit, and forgets the query on back or room change", async () => {
    await join();
    const request = vi.spyOn(nativeBridge, "request");
    const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    events[0].onIncomingFile(incoming("blob:private"));
    events[0].onIncomingChat({ id: "text", author: "访客", body: "私人记录", at: new Date().toISOString() });
    render(<DirectTab />);
    const open = () => fireEvent.click(screen.getByRole("button", { name: "查找直连消息" }));
    const input = () => screen.getByRole("searchbox", { name: "查找直连消息" });
    open();
    fireEvent.change(input(), { target: { value: "私人" } });
    const results = within(screen.getByRole("list", { name: "直连查找结果" }));
    expect(results.getAllByRole("button")).toHaveLength(2);
    fireEvent.click(results.getByRole("button", { name: /私人图片/ }));
    expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
    expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ block: "center" }));
    expect(document.activeElement).toHaveAttribute("data-message-id", "file-1");
    open();
    expect(input()).toHaveValue("");
    fireEvent.change(input(), { target: { value: "私人" } });
    act(() => { useNavStore.getState().popBack(); });
    open();
    expect(input()).toHaveValue("");
    fireEvent.change(input(), { target: { value: "旧房间" } });
    await act(join);
    expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
    expect(JSON.stringify(localStorage)).not.toContain("私人");
    expect(request).not.toHaveBeenCalled();
  });

  it("offers file saving only on explicit action and confirms leaving", async () => {
    await join();
    const save = vi.spyOn(nativeBridge, "savePrivateFile").mockResolvedValue(true);
    events[0].onIncomingFile(incoming("blob:private"));
    render(<DirectTab />);
    expect(save).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "另存为 私人图片.png" })); });
    expect(save).toHaveBeenCalledWith("blob:private", photo.name, expect.any(Function));
    fireEvent.click(screen.getByRole("button", { name: "直连详情" }));
    fireEvent.click(screen.getByRole("button", { name: "离开直连房间" }));
    act(() => { useNavStore.getState().popBack(); });
    expect(state().p2pMessages).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "离开直连房间" }));
    fireEvent.click(screen.getByRole("button", { name: "离开并清空" }));
    expect(Boolean(state().p2pRoom)).toBe(false);
    expect(state().p2pMessages).toHaveLength(0);
  });

  it("inserts consecutive emoji at a private selection without opening the keyboard or retaining an old cursor", async () => {
    await join();
    render(<DirectTab />);
    const editor = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "直连消息" });
    const toggle = screen.getByRole("button", { name: "打开表情面板" });
    fireEvent.change(editor, { target: { value: "你好朋友" } });
    editor.focus();
    editor.setSelectionRange(1, 2);
    fireEvent.pointerDown(toggle);
    editor.blur();
    editor.setSelectionRange(0, 0);
    fireEvent.click(toggle);
    fireEvent.click(screen.getByText("😀"));
    fireEvent.click(screen.getByText("😄"));
    expect(editor).toHaveValue("你😀😄朋友");
    expect([editor.selectionStart, editor.selectionEnd]).toEqual([5, 5]);
    expect(editor).not.toHaveFocus();
    expect(useNavStore.getState().directPanel).toBe("stickers");
    expect(sockets[0].sendChat).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "发送直连消息" })); });
    expect(editor).toHaveValue("");
    fireEvent.change(editor, { target: { value: "新的长句子草稿" } });
    fireEvent.click(toggle);
    fireEvent.click(screen.getByText("😆"));
    expect(editor).toHaveValue("新的长句子草稿😆");
    expect(JSON.stringify(localStorage)).not.toContain("😆");
  });

  it("keeps a waiting draft editable without sending, copying or exposing a secret link", async () => {
    const copy = vi.spyOn(nativeBridge, "copyText").mockImplementation(() => {});
    vi.spyOn(direct, "createRemoteP2PRoom").mockResolvedValue({ roomId: "new", inviteLink: "", expiresAt: "", maxPeers: 2 });
    render(<DirectTab />);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /新建一对一直连房间/ })); });
    expect(copy).not.toHaveBeenCalled();
    expect(document.body.textContent?.includes("#k=")).toBe(false);
    const composer = await screen.findByRole("textbox", { name: "直连消息" });
    fireEvent.change(composer, { target: { value: "等你加入" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(screen.getByRole("button", { name: "发送直连消息" })).toBeDisabled();
    expect(sockets[0].sendChat).not.toHaveBeenCalled();
    expect(state().p2pDraft).toBe("等你加入");
  });
});
