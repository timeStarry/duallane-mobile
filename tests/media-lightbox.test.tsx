import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MediaLightbox } from "@/components/MediaLightbox";
import { isMessageEffectivelyCollapsed, MessageItem } from "@/components/MessageItem";
import { nativeBridge } from "@/native/bridge";
import { mobileApi } from "@/shared/api";
import { resolveAssetUrl } from "@/shared/emotes";
import { useThemeStore } from "@/shared/theme-store";
import { useNavStore, type LightboxMediaPayload } from "@/store/nav-store";
import { useWorkspaceStore, type V1Message, type V1MessageAttachment } from "@/store/workspace-store";
import * as workspaceSource from "@/store/workspace-source";

const media: LightboxMediaPayload = {
  title: "图片.png", src: "/preview/image?size=full", attachmentId: "a", downloadUrl: "/download/a",
  source: { conversationId: "room", messageId: "m1" }, favoriteInput: { messageId: "m1", attachmentId: "a" },
};
const nav = useNavStore.getState;
const button = (name: string) => screen.getByRole("button", { name });
function open(value = media) {
  nav().setLightboxMedia(value);
  render(<StrictMode><MediaLightbox /></StrictMode>);
  return screen.getByAltText(value.title!);
}
function finger(x: number, y: number) { return { clientX: x, clientY: y }; }
function tap(img: HTMLElement, x = 100, y = 120) {
  const point = finger(x, y);
  fireEvent.touchStart(img, { touches: [point] });
  fireEvent.touchEnd(img, { touches: [], changedTouches: [point] });
}

function attachment(id: string, mimeType: string, url = "/api/workspace/files/" + id + "/preview"): V1MessageAttachment {
  return { id, fileName: id, mimeType, byteSize: 64, url, downloadUrl: "/api/workspace/files/" + id + "/download" };
}
const first = attachment("一.png", "image/png");
const last = attachment("二.jpg", "IMAGE/JPEG");
const files = [
  attachment("间隔.txt", "text/plain"), attachment("向量.svg", "image/svg+xml"),
  attachment("无地址.webp", "image/webp", ""), attachment("仅下载.png", "image/png", "/api/workspace/files/d/download?x=1"),
];
function sourceMessage(attachments: V1MessageAttachment[]) {
  const row: V1Message = {
    id: "m1", conversationId: "room", senderId: "peer", senderName: "小林", createdAt: "2026-02-01T06:00:00Z",
    plainText: "第一张和第二张之间有文件", reactions: {}, attachments,
  };
  useWorkspaceStore.setState({
    authStatus: "authenticated", currentUser: { id: "me", displayName: "我", role: "member" },
    conversations: { room: { id: "room", title: "工作群", kind: "group", memberIds: ["me", "peer"],
      unreadCount: 0, mentionCount: 0, pinnedMessageIds: [] } },
    messagesByConv: { room: [row, { ...row, id: "another", attachments: [attachment("隔壁.png", "image/png")] }] },
  });
  return row;
}

describe("media preview", () => {
  beforeEach(() => {
    useNavStore.setState(useNavStore.getInitialState(), true);
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
    vi.spyOn(nativeBridge, "haptic").mockImplementation(() => {});
    vi.spyOn(nativeBridge, "logout").mockImplementation(() => {});
    vi.spyOn(nativeBridge, "openExternalUrl").mockImplementation(() => {});
    vi.spyOn(nativeBridge, "saveWorkspaceAttachment").mockResolvedValue(true);
    vi.spyOn(nativeBridge, "request").mockRejectedValue(new Error("Unexpected network request"));
    vi.spyOn(workspaceSource, "locateWorkspaceSource").mockImplementation(() => {});
  });
  afterEach(async () => {
    cleanup();
    await useWorkspaceStore.getState().logout();
    vi.restoreAllMocks();
    useNavStore.setState(useNavStore.getInitialState(), true);
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
    useThemeStore.setState(useThemeStore.getInitialState(), true);
  });

  it("reports a real image failure and retries the exact preview without downloading or dismissing the overlay", () => {
    const img = open();
    fireEvent.load(img);
    fireEvent.doubleClick(img);
    expect(button("存为表情")).toBeVisible();
    fireEvent.error(img);
    expect(screen.getByRole("alert")).toHaveTextContent("图片加载失败");
    expect(screen.queryByText("双击或双指捏合缩放")).toBeNull();
    expect(screen.queryByLabelText("存为表情")).toBeNull();
    expect(screen.queryByText("220%")).toBeNull();
    expect(button("关闭预览")).toBeEnabled();
    expect(button("定位原消息")).toBeEnabled();
    fireEvent.click(screen.getByText("图片加载失败"));
    expect(button("重新加载")).toHaveClass("min-h-11");
    fireEvent.click(button("重新加载"));
    const retry = screen.getByAltText(media.title!);
    expect(retry).not.toBe(img);
    expect(retry).toHaveAttribute("src", media.src);
    expect(retry).toHaveAttribute("data-zoom-scale", "1.0");
    expect(screen.queryByText("图片加载失败")).toBeNull();
    expect(nav().lightboxMedia).toBe(media);
    expect(nativeBridge.request).not.toHaveBeenCalled();
    expect(nativeBridge.openExternalUrl).not.toHaveBeenCalled();
    expect(nativeBridge.saveWorkspaceAttachment).not.toHaveBeenCalled();
    fireEvent.load(retry);
    expect(button("存为表情")).toBeVisible();
    expect(screen.getByText("双击或双指捏合缩放")).toBeVisible();
  });

  it("can return to the original thread even when the image is unavailable", () => {
    const img = open({ ...media, source: { conversationId: "room", messageId: "reply", threadRootId: "topic" } });
    fireEvent.error(img);
    expect(within(screen.getByRole("group", { name: "图片导航" })).getAllByRole("button")).toEqual([button("查看话题")]);
    fireEvent.click(button("查看话题"));
    expect(nav().lightboxMedia).toBeNull();
    expect(workspaceSource.locateWorkspaceSource).toHaveBeenCalledWith("room", "reply", "topic");
  });

  it.each([
    { id: "m1", reason: "recalled", patch: { recalledAt: "2026-02-01T07:00:00Z" } },
    { id: "m1", reason: "hidden", patch: { hiddenByCurrentUser: true } },
    { id: "topic", reason: "recalled", patch: { recalledAt: "2026-02-01T07:00:00Z" } },
    { id: "topic", reason: "hidden", patch: { hiddenByCurrentUser: true } },
  ])("dismisses a preview when a history page marks $id as $reason without a realtime event", async ({ id, patch }) => {
    const row = sourceMessage([first, last]);
    const img = open({ ...media, attachmentId: first.id, src: first.url,
      source: { conversationId: "room", messageId: row.id, threadRootId: "topic" } });
    fireEvent.load(img);
    vi.spyOn(mobileApi, "listMessages").mockResolvedValue({ messages: [{ ...row, id, ...patch }] });
    await act(async () => { expect(await useWorkspaceStore.getState().loadConversationMessages("room")).toBe(true); });
    expect(screen.queryByTestId("media-lightbox")).toBeNull();
    expect(nav().lightboxMedia).toBeNull();
  });

  it("does not mount an image if its topic was hidden while the preview module was loading", () => {
    const row = sourceMessage([first, last]);
    nav().setLightboxMedia({ ...media, attachmentId: first.id, src: first.url });
    useWorkspaceStore.setState({ messagesByConv: { room: [
      { ...row, id: "topic", hiddenByCurrentUser: true }, { ...row, threadRootId: "topic" },
    ] } });
    render(<StrictMode><MediaLightbox /></StrictMode>);
    expect(screen.queryByRole("img")).toBeNull();
    expect(nav().lightboxMedia).toBeNull();
    expect(nativeBridge.request).not.toHaveBeenCalled();
  });

  it("keeps an open image when the source scrolls out of the loaded page and only another row was hidden", async () => {
    const row = sourceMessage([first, last]);
    const img = open({ ...media, attachmentId: first.id, src: first.url });
    fireEvent.load(img);
    fireEvent.doubleClick(img);
    vi.spyOn(mobileApi, "listMessages").mockResolvedValue({ messages: [{ ...row, id: "new", hiddenByCurrentUser: true }] });
    await act(async () => { expect(await useWorkspaceStore.getState().loadConversationMessages("room")).toBe(true); });
    expect(screen.getByAltText(media.title!)).toBe(img);
    expect(img).toHaveAttribute("data-zoom-scale", "2.2");
    expect(screen.queryByLabelText("下一张")).toBeNull();
  });

  it.each([
    { label: "inactive source chat", active: null, preview: media, dismissed: true },
    { label: "another chat", active: "room", preview: { ...media, source: { conversationId: "other", messageId: "m1" } }, dismissed: false },
    { label: "an avatar", active: "room", preview: { src: "/avatar", title: "头像" }, dismissed: false },
    { label: "a private blob", active: "room", preview: { src: "blob:private", title: "直连" }, dismissed: false },
  ])("matches the removed conversation against the actual preview source for $label", ({ active, preview, dismissed }) => {
    sourceMessage([first, last]);
    useNavStore.setState({ activeChatId: active });
    open(preview);
    act(() => useWorkspaceStore.getState().applyRealtimeEvent({
      type: "conversation.member_removed", conversationId: "room", payload: { userId: "me", conversationId: "room" },
    }));
    expect(useWorkspaceStore.getState().conversations.room).toBeUndefined();
    expect(nav().lightboxMedia).toBe(dismissed ? null : preview);
  });

  it("does not expose Workspace actions for a private blob, including retries and close", () => {
    const privateImage = { src: "blob:private-image", title: "本机临时图片" };
    const img = open(privateImage);
    expect(screen.queryByRole("group", { name: "图片导航" })).toBeNull();
    fireEvent.error(img);
    fireEvent.click(button("重新加载"));
    const retry = screen.getByAltText(privateImage.title);
    expect(retry).toHaveAttribute("src", privateImage.src);
    fireEvent.load(retry);
    for (const action of ["存为表情", "原图下载", "定位原消息"]) {
      expect(screen.queryByRole("button", { name: action })).toBeNull();
    }
    fireEvent.click(button("关闭预览"));
    expect(nav().lightboxMedia).toBeNull();
    expect(nativeBridge.openExternalUrl).not.toHaveBeenCalled();
    expect(nativeBridge.saveWorkspaceAttachment).not.toHaveBeenCalled();
    expect(nativeBridge.request).not.toHaveBeenCalled();
  });

  it("clears errors, offsets and zoom on changing sources, closing, reopening and recall", () => {
    const first = open();
    fireEvent.load(first);
    fireEvent.doubleClick(first);
    const second = { ...media, source: { conversationId: "room", messageId: "m2" }, title: "另一张.png" };
    act(() => nav().setLightboxMedia(second));
    const next = screen.getByAltText(second.title);
    expect(next).not.toBe(first);
    expect(next).toHaveAttribute("data-zoom-scale", "1.0");
    fireEvent.error(next);
    expect(button("重新加载")).toBeEnabled();
    fireEvent.click(button("关闭预览"));
    act(() => nav().setLightboxMedia(media));
    expect(screen.queryByText("图片加载失败")).toBeNull();
    fireEvent.error(screen.getByAltText(media.title!));
    act(() => useWorkspaceStore.getState().applyRealtimeEvent({
      type: "message.recalled", conversationId: "room", targetId: "m1", payload: {},
    }));
    expect(screen.queryByTestId("media-lightbox")).toBeNull();
    act(() => nav().setLightboxMedia(second));
    expect(screen.queryByText("图片加载失败")).toBeNull();
    expect(screen.getByAltText(second.title)).toHaveAttribute("data-zoom-scale", "1.0");
  });

  it("counts a WebView touch double tap and its synthetic dblclick as one zoom", () => {
    const img = open();
    fireEvent.load(img);
    const now = vi.spyOn(Date, "now").mockReturnValue(1000);
    tap(img);
    now.mockReturnValue(1100);
    tap(img);
    fireEvent.doubleClick(img);
    expect(img).toHaveAttribute("data-zoom-scale", "2.2");
    expect(nativeBridge.haptic).toHaveBeenCalledTimes(1);
    now.mockReturnValue(1800);
    fireEvent.doubleClick(img);
    expect(img).toHaveAttribute("data-zoom-scale", "1.0");
  });

  it("clamps movement to the rendered image on each axis and recenters after pinching back", () => {
    const img = open();
    const stage = img.parentElement!;
    Object.defineProperties(stage, { clientWidth: { value: 320 }, clientHeight: { value: 460 } });
    Object.defineProperties(img, { clientWidth: { value: 200 }, clientHeight: { value: 90 } });
    fireEvent.load(img);
    fireEvent.doubleClick(img);
    fireEvent.touchStart(img, { touches: [finger(100, 100)] });
    fireEvent.touchMove(img, { touches: [finger(9999, -9999)] });
    expect(img.style.transform).toMatch(/^translate3d\(60(?:\.0+)?px, 0px, 0\)/);
    fireEvent.touchEnd(img, { touches: [] });
    fireEvent.touchStart(img, { touches: [finger(0, 0), finger(100, 0)] });
    fireEvent.touchMove(img, { touches: [finger(0, 0), finger(60, 0)] });
    expect(img.style.transform).toMatch(/^translate3d\(0px, 0px, 0\)/);
    fireEvent.touchMove(img, { touches: [finger(0, 0), finger(20, 0)] });
    fireEvent.touchEnd(img, { touches: [] });
    expect(img).toHaveAttribute("data-zoom-scale", "1.0");
    expect(nav().lightboxMedia).toBe(media);
  });

  it("respects reduced motion and closes with Escape from the focused dialog", () => {
    useThemeStore.setState({ reducedMotion: true });
    const img = open();
    fireEvent.load(img);
    const dialog = screen.getByRole("dialog", { name: media.title });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog.contains(document.activeElement)).toBe(true);
    fireEvent.doubleClick(img);
    expect(img.style.transition).toBe("none");
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(nav().lightboxMedia).toBeNull();
  });

  it("pages only through the eligible images of the same message and updates download, favorite and source", async () => {
    const row = sourceMessage([first, ...files, last]);
    render(<>
      <MessageItem msg={row} isGroup isOwn={false} onMentionSender={vi.fn()} onQuickReply={vi.fn()} />
      <MediaLightbox />
    </>);
    for (const file of files) expect(screen.queryByAltText(file.fileName)).toBeNull();
    fireEvent.click(screen.getByAltText(first.fileName));
    const viewer = () => within(screen.getByTestId("media-lightbox"));
    const img = viewer().getByAltText(first.fileName);
    fireEvent.load(img);
    fireEvent.doubleClick(img);
    expect(button("上一张")).toBeDisabled();
    expect(button("下一张")).toHaveClass("size-11");
    const toolbar = viewer().getByRole("group", { name: "图片导航" });
    expect(screen.getByTestId("media-lightbox")).toHaveClass("bg-black");
    expect(within(toolbar).getByText("1 / 2")).toBeVisible();
    for (const label of ["上一张", "下一张", "定位原消息"]) expect(toolbar).toContainElement(button(label));
    expect(toolbar).not.toContainElement(img);
    expect(toolbar).not.toContainElement(button("关闭预览"));
    expect(toolbar.compareDocumentPosition(img) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    fireEvent.click(button("下一张"));
    const next = viewer().getByAltText(last.fileName);
    expect(next).toHaveAttribute("data-zoom-scale", "1.0");
    expect(next).toHaveAttribute("src", resolveAssetUrl(last.url));
    expect(button("下一张")).toBeDisabled();
    expect(viewer().getByText("2 / 2")).toBeVisible();
    expect(nav().lightboxMedia).toMatchObject({
      attachmentId: last.id, downloadUrl: resolveAssetUrl(last.downloadUrl),
      favoriteInput: { messageId: row.id, attachmentId: last.id }, source: { conversationId: "room", messageId: row.id },
    });
    expect(nativeBridge.saveWorkspaceAttachment).not.toHaveBeenCalled();
    fireEvent.load(next);
    await act(async () => { fireEvent.click(button("原图下载")); });
    expect(nativeBridge.saveWorkspaceAttachment).toHaveBeenCalledWith(last.id, last.fileName);
    expect(nativeBridge.openExternalUrl).not.toHaveBeenCalled();
    fireEvent.error(next);
    fireEvent.click(button("上一张"));
    expect(viewer().getByAltText(first.fileName)).toHaveAttribute("data-zoom-scale", "1.0");
    expect(screen.queryByText("图片加载失败")).toBeNull();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "ArrowRight" });
    expect(nav().lightboxMedia?.attachmentId).toBe(last.id);
    act(() => useWorkspaceStore.getState().applyRealtimeEvent({
      type: "message.recalled", conversationId: "room", targetId: row.id, payload: {},
    }));
    expect(screen.queryByTestId("media-lightbox")).toBeNull();
  });

  it("offers no adjacent image for a single eligible image, unrelated message, avatar or private blob", () => {
    const row = sourceMessage([first, ...files]);
    const fileRow = { ...row, attachments: files };
    expect(isMessageEffectivelyCollapsed(fileRow,
      { ...useWorkspaceStore.getState().collapsePrefs, collapseImages: true }, {})).toBe(false);
    const one = { ...media, attachmentId: first.id, src: first.url };
    open(one);
    for (const payload of [one, { ...one, source: { conversationId: "other", messageId: "m1" } },
      { src: "blob:private" }, { title: "头像", src: first.url }]) {
      act(() => nav().setLightboxMedia(payload));
      expect(screen.queryByRole("button", { name: "上一张" })).toBeNull();
      expect(screen.queryByRole("button", { name: "下一张" })).toBeNull();
    }
  });

  it.each(["sending", "failed"] as const)("keeps %s image thumbnails visible without opening a temporary source", (status) => {
    const row = { ...sourceMessage([first]), id: "opt_local", clientMessageId: "local",
      senderId: "me", plainText: "[文件]", status };
    const item = (msg: V1Message) => (
      <MessageItem msg={msg} isGroup isOwn onMentionSender={vi.fn()} onQuickReply={vi.fn()} />
    );
    const { rerender } = render(item(row));
    const img = screen.getByAltText(first.fileName);
    expect(img).toBeVisible();
    expect(img.closest("button")).toBeDisabled();
    fireEvent.click(img);
    expect(nav().lightboxMedia).toBeNull();
    rerender(item({ ...row, attachments: [first, last] }));
    expect(screen.getByAltText(last.fileName).closest("button")).toBeDisabled();
    fireEvent.click(screen.getByAltText(last.fileName));
    expect(nav().lightboxMedia).toBeNull();
    if (status === "failed") expect(button("发送失败，重试")).toBeEnabled();
    rerender(item({ ...row, id: "delivered", status: "sent" }));
    expect(screen.getByAltText(first.fileName).closest("button")).toBeEnabled();
    fireEvent.click(screen.getByAltText(first.fileName));
    expect(nav().lightboxMedia?.source?.messageId).toBe("delivered");
  });

  it("previews and downloads AVIF without suggesting the unsupported sticker action, including after paging", () => {
    const avif = attachment("封面.avif", "IMAGE/AVIF");
    const row = sourceMessage([avif, first]);
    render(<>
      <MessageItem msg={row} isGroup isOwn={false} onMentionSender={vi.fn()} onQuickReply={vi.fn()} />
      <MediaLightbox />
    </>);
    fireEvent.click(screen.getByAltText(avif.fileName));
    const viewer = () => within(screen.getByTestId("media-lightbox"));
    fireEvent.load(viewer().getByAltText(avif.fileName));
    expect(button("原图下载")).toBeEnabled();
    expect(screen.queryByLabelText("存为表情")).toBeNull();
    fireEvent.click(button("下一张"));
    fireEvent.load(viewer().getByAltText(first.fileName));
    expect(button("存为表情")).toBeEnabled();
    fireEvent.click(button("上一张"));
    fireEvent.load(viewer().getByAltText(avif.fileName));
    expect(screen.queryByLabelText("存为表情")).toBeNull();
    expect(nav().lightboxMedia?.favoriteInput).toBeUndefined();
  });

  it("starts on the selected item, excludes stale sources, and clamps again after orientation changes", () => {
    sourceMessage([first, { ...attachment("其他来源.png", "image/png"), sourceMessageId: "another" }, last]);
    const img = open({ ...media, attachmentId: last.id, src: last.url, title: last.fileName });
    expect(screen.getByText("2 / 2")).toBeVisible();
    let width = 300;
    Object.defineProperties(img.parentElement!, { clientWidth: { get: () => width }, clientHeight: { value: 440 } });
    Object.defineProperties(img, { clientWidth: { value: 200 }, clientHeight: { value: 120 } });
    fireEvent.load(img);
    fireEvent.click(button("放大图片"));
    fireEvent.touchStart(img, { touches: [finger(120, 120)] });
    fireEvent.touchMove(img, { touches: [finger(300, 300)] });
    fireEvent.touchEnd(img, { touches: [] });
    expect(img.style.transform).toContain("70px, 0px");
    width = 600;
    fireEvent(window, new Event("resize"));
    expect(img.style.transform).toContain("0px, 0px");
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "ArrowLeft" });
    expect(nav().lightboxMedia?.attachmentId).toBe(first.id);
  });
});
