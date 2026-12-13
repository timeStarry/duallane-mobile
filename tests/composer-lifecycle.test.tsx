import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nativeBridge, type PickedNativeFile } from "@/native/bridge";
import { ChatRoomScreen } from "@/screens/ChatRoomScreen";
import { ApiClientError, mobileApi } from "@/shared/api";
import { hasMobileDrafts } from "@/shared/activity";
import { useNavStore } from "@/store/nav-store";
import { useWorkspaceStore, type V1Message } from "@/store/workspace-store";

vi.mock("@/components/MessageItem", () => ({
  isMessageEffectivelyCollapsed: () => false,
  MessageItem: ({ msg, onQuickReply, onMentionSender }: {
    msg: V1Message;
    onQuickReply: (msg: V1Message) => void;
    onMentionSender: (userId: string, name: string) => void;
  }) => <>
    <article>{msg.plainText}</article>
    <button onClick={() => onMentionSender("peer", "小林")}>模拟提及</button>
    <button onClick={() => onQuickReply(msg)}>模拟滑动</button>
  </>,
}));
vi.mock("@/components/StickerDrawer", () => ({ StickerDrawer: () => null }));

const state = useWorkspaceStore.getState;
const upload = { id: "upload", fileName: "file.txt", byteSize: 8, mimeType: "text/plain", url: "/local", downloadUrl: "/local" };
const file: PickedNativeFile = { id: "file", name: "file.txt", size: 8, mimeType: "text/plain" };
const input = () => screen.getByRole("combobox", { name: "消息输入框" });
const button = (name: string) => screen.getByRole("button", { name });
const edit = () => {
  act(() => { useNavStore.getState().setActionMessageId("own"); });
  fireEvent.click(button("编辑"));
};
async function open() {
  const result = render(<StrictMode><ChatRoomScreen conversationId="chat" /></StrictMode>);
  await screen.findByText("已发表", { selector: "article" });
  return result;
}

const mention = (userId: string, label = "同名") => ({ type: "mention", userId, label });
const text = (value: string) => ({ type: "text", text: value });
const originalTime = "2026-01-11T12:12:12.123456Z";
const savedTime = "2026-01-12T00:00:01.234567Z";
function publish(blocks: unknown[], editedAt?: string) {
  vi.mocked(mobileApi.listMessages).mockResolvedValueOnce({ messages: [{
    id: "own", plainText: "已发表", authorId: "me", editedAt, createdAt: "2026-01-11T11:11:11Z", content: { blocks },
  }] });
}

function replaceSelection(start: number, end: number, replacement: string) {
  const editor = input() as HTMLTextAreaElement;
  act(() => {
    editor.setSelectionRange(start, end);
    fireEvent.select(editor);
  });
  const next = editor.value.slice(0, start) + replacement + editor.value.slice(end);
  const caret = start + replacement.length;
  fireEvent.input(editor, { target: { value: next, selectionStart: caret, selectionEnd: caret } });
}

describe("Workspace composer lifecycle", () => {
  beforeEach(() => {
    vi.spyOn(mobileApi, "listMessages").mockResolvedValue({ messages: [
      { id: "own", plainText: "已发表", authorId: "me", createdAt: new Date().toISOString() },
    ] });
    vi.spyOn(mobileApi, "listConversationBotCommands").mockResolvedValue({ commands: [] });
    vi.spyOn(mobileApi, "markConversationRead").mockResolvedValue({});
    vi.spyOn(mobileApi, "sendConversationTyping").mockResolvedValue({ ok: true });
    vi.spyOn(mobileApi, "sendMessage").mockResolvedValue({ message: { id: "sent", authorId: "me" } });
    vi.spyOn(mobileApi, "editMessage").mockResolvedValue({ ok: true });
    vi.spyOn(nativeBridge, "pickMedia").mockResolvedValue([file]);
    vi.spyOn(nativeBridge, "uploadConversationFile").mockResolvedValue(upload);
    vi.spyOn(nativeBridge, "releasePickedFile").mockImplementation(() => {});
    vi.spyOn(nativeBridge, "haptic").mockImplementation(() => {});
    vi.spyOn(nativeBridge, "logout").mockImplementation(() => {});
    useNavStore.setState({ ...useNavStore.getInitialState(), activeChatId: "chat" });
    useWorkspaceStore.setState({
      ...useWorkspaceStore.getInitialState(),
      currentUser: { id: "me", displayName: "我", role: "member" },
      conversations: { chat: { id: "chat", kind: "group", title: "测试群", unreadCount: 0,
        mentionCount: 0, pinnedMessageIds: [], memberIds: ["me", "peer"] } },
    });
  });
  afterEach(async () => {
    cleanup();
    await state().logout();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("edits the Markdown source, retaining the original ID and label even when the display name has changed", async () => {
    useWorkspaceStore.setState({ members: { peer: { id: "peer", displayName: "新昵称", role: "member" } } });
    const blocks = [text("**"), mention("peer", "所有人"), text("**\n[链接](https://example.test) 原文")];
    publish(blocks, originalTime);
    state().setDraft("chat", "没写完的草稿", "own");
    await open();
    edit();
    const original = "**@所有人**\n[链接](https://example.test) 原文";
    expect(input()).toHaveValue(original);
    replaceSelection(original.length - 2, original.length, "改好了  ");
    vi.mocked(mobileApi.editMessage).mockResolvedValueOnce({ ok: true, editedAt: savedTime });
    await act(async () => { fireEvent.click(button("保存修改")); });
    const expected = [blocks[0], blocks[1], text("**\n[链接](https://example.test) 改好了")];
    expect(mobileApi.editMessage).toHaveBeenCalledWith("own", original.slice(0, -2) + "改好了", {
      expectedEditedAt: originalTime, blocks: expected,
    });
    expect(state().messagesByConv.chat[0]).toMatchObject({ blocks: expected, editedAt: savedTime });
    expect(input()).toHaveValue("没写完的草稿");
    expect(state().drafts.chat.replyToMessageId).toBe("own");
  });

  it("keeps the second of two same-name recipients when the first is deleted in the editor", async () => {
    publish([mention("peer"), text(" "), mention("twin"), text(" 一起来")]);
    await open();
    edit();
    replaceSelection(0, 4, "");
    await act(async () => { fireEvent.click(button("保存修改")); });
    expect(mobileApi.editMessage).toHaveBeenCalledWith("own", "@同名 一起来", {
      expectedEditedAt: "", blocks: [mention("twin"), text(" 一起来")],
    });
    expect(state().messagesByConv.chat[0].editedAt).toBeUndefined();
  });

  it("keeps the second same-name recipient in an ordinary draft and never reassigns pasted text by name", async () => {
    useWorkspaceStore.setState({ members: { peer: { id: "peer", displayName: "同名", role: "member" } } });
    state().setDraft("chat", "@同名 @同名 一起来", "", [
      { userId: "peer", label: "同名", start: 0, end: 3 }, { userId: "twin", label: "同名", start: 4, end: 7 },
    ]);
    await open();
    replaceSelection(0, 4, "");
    expect(state().drafts.chat.mentions).toEqual([{ userId: "twin", label: "同名", start: 0, end: 3 }]);
    replaceSelection(0, 7, "@同名 另一件事");
    await act(async () => { fireEvent.click(button("发送消息")); });
    expect(vi.mocked(mobileApi.sendMessage).mock.calls[0][2]?.blocks).toEqual([text("@同名 另一件事")]);
  });

  it("does not retain a member by matching the text of a replacement, even with the same label", async () => {
    publish([mention("peer"), text(" 原文")]);
    await open();
    edit();
    replaceSelection(0, 6, "@同名 新正文");
    await act(async () => { fireEvent.click(button("保存修改")); });
    expect(mobileApi.editMessage).toHaveBeenCalledWith("own", "@同名 新正文", {
      expectedEditedAt: "", blocks: [text("@同名 新正文")],
    });
  });

  it("keeps the edit open when replacing the entire text would turn a member into a broadcast", async () => {
    publish([mention("peer", "所有人"), text(" 原文")]);
    await open();
    edit();
    replaceSelection(0, 7, "@所有人 新正文");
    await act(async () => { fireEvent.click(button("保存修改")); });
    expect(mobileApi.editMessage).not.toHaveBeenCalled();
    expect(input()).toHaveValue("@所有人 新正文");
    expect(useNavStore.getState().toast?.tone).toBe("warning");
  });

  it("keeps a replaced reserved-name member from becoming a broadcast on restore, paste or later typing", async () => {
    state().setDraft("chat", "@所有人 原文", "", [{ userId: "peer", label: "所有人", start: 0, end: 4 }]);
    await open();
    replaceSelection(0, 7, "@所有人 原文");
    replaceSelection(7, 7, "！");
    await act(async () => { fireEvent.click(button("发送消息")); });
    expect(mobileApi.sendMessage).not.toHaveBeenCalled();
    expect(input()).toHaveValue("@所有人 原文！");
    expect(useNavStore.getState().toast?.tone).toBe("warning");
    replaceSelection(0, 5, "");
    await act(async () => { fireEvent.click(button("发送消息")); });
    expect(vi.mocked(mobileApi.sendMessage).mock.calls[0][2]?.blocks).toEqual([text("原文！")]);
  });

  it("keeps a deliberate plain-text broadcast independent of nearby deleted members", async () => {
    state().setDraft("chat", "@ALL @ALL 你好", "", [{ userId: "peer", label: "ALL", start: 0, end: 4 }]);
    await open();
    replaceSelection(0, 5, "");
    await act(async () => { fireEvent.click(button("发送消息")); });
    expect(vi.mocked(mobileApi.sendMessage).mock.calls[0][2]?.blocks).toEqual([text("@ALL 你好")]);
  });

  it("preserves local edits and the original draft on both server and realtime conflicts", async () => {
    state().setDraft("chat", "普通消息", "own");
    await open();
    edit();
    fireEvent.change(input(), { target: { value: "手机上修改" } });
    vi.mocked(mobileApi.editMessage).mockRejectedValueOnce(new ApiClientError("v1.message_changed", "changed", 409));
    await act(async () => { fireEvent.click(button("保存修改")); });
    expect(useNavStore.getState().toast?.tone).toBe("warning");
    expect(input()).toHaveValue("手机上修改");
    act(() => {
      state().applyRealtimeEvent({ type: "message.edited", payload: { message: {
        id: "own", conversationId: "chat", authorId: "me", plainText: "电脑上修改", editedAt: savedTime,
      } } });
    });
    await act(async () => { fireEvent.click(button("保存修改")); });
    expect(mobileApi.editMessage).toHaveBeenCalledOnce();
    expect(input()).toHaveValue("手机上修改");
    expect(state().messagesByConv.chat[0].plainText).toBe("电脑上修改");
    fireEvent.click(button("取消编辑"));
    expect(input()).toHaveValue("普通消息");
    expect(state().drafts.chat.replyToMessageId).toBe("own");
  });

  it("fetches a conflicting revision without a socket and requires explicit review before retrying", async () => {
    state().setDraft("chat", "原先的回复", "own");
    await open();
    edit();
    fireEvent.change(input(), { target: { value: "手机上的新正文" } });
    const remoteBody = "**电脑更新**\n第二行";
    vi.mocked(mobileApi.listMessages).mockResolvedValueOnce({ messages: [{
      id: "own", authorId: "me", conversationId: "chat", plainText: "电脑更新 第二行",
      editedAt: originalTime, content: { blocks: [text(remoteBody)] },
    }] });
    vi.mocked(mobileApi.editMessage).mockRejectedValueOnce(new ApiClientError("v1.message_changed", "changed", 409));
    await act(async () => { fireEvent.click(button("保存修改")); });
    expect(mobileApi.listMessages).toHaveBeenLastCalledWith("chat", expect.objectContaining({ around: "own" }));
    expect(input()).toHaveValue("手机上的新正文");
    expect(button("保存修改")).toBeDisabled();
    fireEvent.click(button("核对原文"));
    expect(screen.getByRole("dialog", { name: "核对原文" })).toHaveTextContent("**电脑更新** 第二行");
    expect(mobileApi.editMessage).toHaveBeenCalledOnce();
    fireEvent.click(button("保留修改继续编辑"));
    expect(input()).toHaveValue("手机上的新正文");
    vi.mocked(mobileApi.editMessage).mockResolvedValueOnce({ ok: true, editedAt: savedTime });
    await act(async () => { fireEvent.click(button("保存修改")); });
    expect(mobileApi.editMessage).toHaveBeenLastCalledWith("own", "手机上的新正文", { expectedEditedAt: originalTime });
    expect(input()).toHaveValue("原先的回复");
    expect(state().drafts.chat.replyToMessageId).toBe("own");
  });

  it("does not resend forwarded mentions on recall and asks for an explicit choice before broadcasting", async () => {
    vi.spyOn(mobileApi, "recallMessage").mockResolvedValue({});
    publish([mention("peer", "方"), text(" @所有人 明天见")]);
    await open();
    act(() => {
      useWorkspaceStore.setState({ messagesByConv: { chat: [{ ...state().messagesByConv.chat[0], forwarded: true }] } });
    });
    await act(async () => {
      await state().recallWorkspaceMessage("chat", "own");
      state().restoreRecalledDraft("chat", "own");
    });
    expect(input()).toHaveValue("@方 @所有人 明天见");
    expect(state().drafts.chat.mentions).toEqual([
      { userId: "", label: "所有人", start: 3, end: 7, unconfirmedBroadcast: true },
    ]);
    await act(async () => { fireEvent.click(button("发送消息")); });
    expect(mobileApi.sendMessage).not.toHaveBeenCalled();
    replaceSelection(3, 8, "");
    await act(async () => { fireEvent.click(button("发送消息")); });
    expect(vi.mocked(mobileApi.sendMessage).mock.calls[0][2]?.blocks).toEqual([text("@方 明天见")]);
  });

  it("restores structured mentions, original Markdown and the reply when resending a recalled message", async () => {
    vi.spyOn(mobileApi, "recallMessage").mockResolvedValue({});
    const blocks = [mention("peer", "所有人"), text(" **注意**")];
    publish(blocks);
    await open();
    act(() => {
      useWorkspaceStore.setState({ messagesByConv: { chat: [{ ...state().messagesByConv.chat[0], replyToId: "older" }] } });
    });
    await act(async () => {
      await state().recallWorkspaceMessage("chat", "own");
      state().restoreRecalledDraft("chat", "own");
    });
    expect(input()).toHaveValue("@所有人 **注意**");
    expect(state().drafts.chat.replyToMessageId).toBe("older");
    await act(async () => { fireEvent.click(button("发送消息")); });
    expect(vi.mocked(mobileApi.sendMessage).mock.calls[0][2]?.blocks).toEqual(blocks);
  });

  it("refits a restored draft when a command button arrives or the viewport gets wider", async () => {
    let resize: (() => void) | undefined;
    vi.stubGlobal("ResizeObserver", class {
      callback: () => void;
      constructor(callback: () => void) { this.callback = callback; }
      observe(node: Element) {
        if (node instanceof HTMLTextAreaElement) resize = this.callback;
      }
      disconnect() {}
    });
    try {
      state().setDraft("chat", "我再确认一下签到台的具体位置。");
      const width = vi.spyOn(HTMLTextAreaElement.prototype, "clientWidth", "get").mockReturnValue(268);
      const height = vi.spyOn(HTMLTextAreaElement.prototype, "scrollHeight", "get").mockReturnValue(44);
      await open();
      expect(input()).toHaveStyle({ height: "44px" });
      expect(resize).toBeDefined();
      width.mockReturnValue(222);
      height.mockReturnValue(68);
      act(() => resize?.());
      expect(input()).toHaveStyle({ height: "68px" });
      width.mockReturnValue(360);
      height.mockReturnValue(44);
      act(() => resize?.());
      expect(input()).toHaveStyle({ height: "44px" });
      expect(input()).toHaveValue("我再确认一下签到台的具体位置。");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not publish an unchanged caption, but can remove a recipient without renaming them", async () => {
    publish([mention("peer"), text(" 原文")]);
    await open();
    edit();
    expect(button("保存修改")).toBeDisabled();
    replaceSelection(6, 6, " ");
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(mobileApi.editMessage).not.toHaveBeenCalled();
    expect(button("保存修改")).toBeDisabled();
    replaceSelection(0, 3, "@同名");
    expect(button("保存修改")).toBeEnabled();
    await act(async () => { fireEvent.click(button("保存修改")); });
    expect(mobileApi.editMessage).toHaveBeenCalledWith("own", "@同名 原文", {
      expectedEditedAt: "", blocks: [text("@同名 原文")],
    });
  });

  it("edits only an attachment caption and never offers to edit a bare file placeholder", async () => {
    await open();
    const own = state().messagesByConv.chat[0];
    const setRow = (plainText: string) => act(() => {
      useWorkspaceStore.setState({ messagesByConv: { chat: [{ ...own, plainText, attachments: [upload] }] } });
      useNavStore.getState().setActionMessageId("own");
    });
    setRow("[文件]");
    expect(screen.queryByRole("button", { name: "编辑" })).toBeNull();
    setRow("正文 [文件]");
    fireEvent.click(button("编辑"));
    expect(input()).toHaveValue("正文");
    expect(screen.getByText("保留 1 个附件")).toBeVisible();
    expect(button("保存修改")).toBeDisabled();
    vi.mocked(mobileApi.editMessage).mockResolvedValueOnce({
      ok: true, editedAt: savedTime, plainText: "修改后的正文[文件]",
    });
    fireEvent.change(input(), { target: { value: "**修改后的正文**" } });
    await act(async () => { fireEvent.click(button("保存修改")); });
    expect(mobileApi.editMessage).toHaveBeenCalledWith("own", "**修改后的正文**", { expectedEditedAt: "" });
    expect(state().messagesByConv.chat[0]).toMatchObject({
      plainText: "修改后的正文[文件]", editedAt: savedTime, attachments: [upload], blocks: [text("**修改后的正文**")],
    });
    expect(state().conversations.chat.lastMessageText).toBe("修改后的正文[文件]");
    edit();
    expect(input()).toHaveValue("**修改后的正文**");
    expect(nativeBridge.uploadConversationFile).not.toHaveBeenCalled();
  });

  it("ignores author and swipe callbacks during editing and never overwrites the existing reply", async () => {
    state().setDraft("chat", "原草稿", "own");
    await open();
    edit();
    fireEvent.change(input(), { target: { value: "待核对的修改" } });
    fireEvent.click(button("模拟提及"));
    expect(state().drafts.chat).toMatchObject({ text: "原草稿", replyToMessageId: "own" });
    fireEvent.click(button("模拟滑动"));
    expect(input()).toHaveValue("待核对的修改");
    act(() => { useNavStore.getState().setActionMessageId("own"); });
    for (const name of ["编辑", "回复"]) expect(screen.queryByRole("button", { name })).toBeNull();
    expect(button("复制")).toBeEnabled();
    act(() => { useNavStore.getState().setActionMessageId(null); });
    fireEvent.click(button("取消编辑"));
    expect(input()).toHaveValue("原草稿");
    expect(state().drafts.chat.replyToMessageId).toBe("own");
    expect(mobileApi.sendMessage).not.toHaveBeenCalled();
  });

  it("isolates a failed edit from the active reply and restores the untouched draft on cancel or save", async () => {
    state().setDraft("chat", "原草稿", "own");
    await open();
    edit();
    expect(input()).toHaveValue("已发表");
    fireEvent.change(input(), { target: { value: "未保存的修改" } });
    vi.mocked(mobileApi.editMessage).mockRejectedValueOnce(new Error("offline"));
    await act(async () => { fireEvent.keyDown(input(), { key: "Enter" }); });
    expect(input()).toHaveValue("未保存的修改");
    expect(state().messagesByConv.chat[0].plainText).toBe("已发表");
    expect(screen.queryByRole("button", { name: "发送图片或文件" })).toBeNull();
    expect(screen.queryByRole("button", { name: "表情与贴纸" })).toBeNull();
    fireEvent.click(button("取消编辑"));
    expect(input()).toHaveValue("原草稿");
    edit();
    fireEvent.change(input(), { target: { value: "确认修改" } });
    await act(async () => { fireEvent.click(button("保存修改")); });
    expect(input()).toHaveValue("原草稿");
    expect(state().drafts.chat.replyToMessageId).toBe("own");
    expect(state().messagesByConv.chat[0].plainText).toBe("确认修改");
    expect(mobileApi.sendMessage).not.toHaveBeenCalled();
  });

  it("keeps a reply visible outside the loaded window and sends normally after cancelling", async () => {
    const mentions = [{ userId: "peer", label: "同名", start: 0, end: 3 }];
    state().setDraft("chat", "@同名 确认一下", "outside", mentions);
    await open();
    expect(screen.getByText("原消息尚未加载")).toBeVisible();
    expect(button("定位回复原消息")).toBeEnabled();
    fireEvent.click(button("取消回复"));
    expect(state().drafts.chat).toMatchObject({ text: "@同名 确认一下", replyToMessageId: undefined, mentions });
    await act(async () => { fireEvent.click(button("发送消息")); });
    expect(mobileApi.sendMessage).toHaveBeenCalledOnce();
    const [, text, request] = vi.mocked(mobileApi.sendMessage).mock.calls[0];
    expect(text).toBe("@同名 确认一下");
    expect(request?.replyToMessageId).toBeUndefined();
    expect(request?.blocks?.[0]).toEqual({ type: "mention", userId: "peer", label: "同名" });
  });

  it("uses the existing history window to locate a reply and never previews hidden or recalled text", async () => {
    state().setDraft("chat", "回复草稿", "older");
    await open();
    vi.mocked(mobileApi.listMessages).mockResolvedValueOnce({ messages: [
      { id: "older", plainText: "历史原文", authorId: "peer", createdAt: "2026-01-10T00:00:00Z" },
    ] });
    await act(async () => { fireEvent.click(button("定位回复原消息")); });
    expect(mobileApi.listMessages).toHaveBeenCalledWith("chat", expect.objectContaining({ around: "older" }));
    expect(button("定位回复原消息")).toHaveTextContent("历史原文");
    expect(input()).toHaveValue("回复草稿");
    act(() => {
      useWorkspaceStore.setState({ messagesByConv: {
        chat: state().messagesByConv.chat.map((m) => m.id === "older" ? { ...m, hiddenByCurrentUser: true } : m),
      } });
    });
    expect(screen.queryByText("历史原文")).toBeNull();
    expect(screen.queryByRole("button", { name: "取消回复" })).toBeNull();
    expect(state().drafts.chat).toMatchObject({ text: "回复草稿", replyToMessageId: undefined });
    act(() => {
      useWorkspaceStore.setState({ recalledMessageIds: new Map([["gone", "2026-01-12T00:00:00Z"]]) });
      state().setDraft("chat", "另一条草稿", "gone");
    });
    expect(state().drafts.chat).toMatchObject({ text: "另一条草稿", replyToMessageId: undefined });
    expect(mobileApi.sendMessage).not.toHaveBeenCalled();
  });

  it("does not upload a late picker result after leaving the original conversation", async () => {
    let resolve!: (value: PickedNativeFile[]) => void;
    vi.mocked(nativeBridge.pickMedia).mockReturnValue(new Promise((done) => { resolve = done; }));
    const view = await open();
    fireEvent.click(button("发送图片或文件"));
    fireEvent.click(button("本地文件"));
    view.unmount();
    await act(async () => { resolve([file]); });
    expect(nativeBridge.uploadConversationFile).not.toHaveBeenCalled();
    expect(mobileApi.sendMessage).not.toHaveBeenCalled();
    expect(nativeBridge.releasePickedFile).toHaveBeenCalledWith(file);
  });

  it("restores the paste selection after the prompt, avoiding stale replacement after another edit", async () => {
    state().setDraft("chat", "甲丙乙 @同名 ", "own", [{ userId: "a", label: "同名", start: 4, end: 7 }]);
    await open();
    const editor = input() as HTMLTextAreaElement;
    const long = "文本".repeat(3100);
    editor.setSelectionRange(1, 2);
    fireEvent.paste(editor, { clipboardData: { getData: () => long } });
    editor.setSelectionRange(0, 0);
    fireEvent.click(button("直接粘贴"));
    expect(editor).toHaveValue("甲" + long + "乙 @同名 ");
    expect([editor.selectionStart, editor.selectionEnd]).toEqual([6201, 6201]);
    expect(state().drafts.chat).toMatchObject({
      replyToMessageId: "own", mentions: [{ userId: "a", start: 6203, end: 6206 }],
    });
    editor.setSelectionRange(0, 6201);
    fireEvent.paste(editor, { clipboardData: { getData: () => long } });
    fireEvent.change(editor, { target: { value: "新草稿" } });
    fireEvent.click(button("直接粘贴"));
    expect(editor).toHaveValue("新草稿" + long);
    expect(mobileApi.sendMessage).not.toHaveBeenCalled();
  });

  it("retains a long paste after the attachment is staged but its message fails to send", async () => {
    vi.spyOn(nativeBridge, "uploadTextAttachment").mockResolvedValue(upload);
    vi.mocked(mobileApi.sendMessage).mockRejectedValueOnce(new Error("offline"));
    await open();
    fireEvent.paste(input(), { clipboardData: { getData: () => "长".repeat(6100) } });
    await act(async () => { fireEvent.click(button("转为 .txt 发送")); });
    expect(button("直接粘贴")).toBeInTheDocument();
    expect(useNavStore.getState().toast?.tone).toBe("danger");
    expect(hasMobileDrafts()).toBe(true);
    await act(async () => { fireEvent.click(button("重试发送 .txt")); });
    expect(nativeBridge.uploadTextAttachment).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("直接粘贴")).not.toBeInTheDocument();
    const [first, retry] = vi.mocked(mobileApi.sendMessage).mock.calls;
    expect(first[2]?.clientMessageId).toBe(retry[2]?.clientMessageId);
  });
});
