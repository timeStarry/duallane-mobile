import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nativeBridge } from "@/native/bridge";
import { mobileApi } from "@/shared/api";
import { useNavStore } from "@/store/nav-store";
import { useWorkspaceStore, type V1Conversation } from "@/store/workspace-store";

const state = useWorkspaceStore.getState;
const conversation: V1Conversation = {
  id: "group", title: "测试群", kind: "group", unreadCount: 0, mentionCount: 0,
  pinnedMessageIds: [], memberIds: ["me", "peer"],
};
const old = { id: "old", authorId: "me", plainText: "历史内容", createdAt: "2026-01-01T00:00:00Z" };
const newest = { id: "newest", authorId: "peer", plainText: "最新消息", createdAt: "2026-01-01T00:00:03Z" };
const event = (type: string, message: Record<string, unknown>) =>
  state().applyRealtimeEvent({ type, payload: { conversationId: "group", message } });
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { resolve, reject, promise };
};

describe("Workspace composer and conversation summary", () => {
  beforeEach(() => {
    useNavStore.setState(useNavStore.getInitialState());
    useWorkspaceStore.setState({
      ...useWorkspaceStore.getInitialState(), currentUser: { id: "me", displayName: "我", role: "member" },
      conversations: { group: conversation }, conversationOrder: ["group"],
    });
    vi.spyOn(nativeBridge, "logout").mockImplementation(() => {});
    vi.spyOn(mobileApi, "sendMessage").mockResolvedValue({ message: { id: "done", authorId: "me" } });
    vi.spyOn(mobileApi, "editMessage").mockResolvedValue({ ok: true });
    vi.spyOn(mobileApi, "recallMessage").mockResolvedValue({});
  });

  afterEach(async () => {
    await state().logout();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("patches the revision and original blocks, omitting blocks for an ordinary text edit", async () => {
    vi.mocked(mobileApi.editMessage).mockRestore();
    const request = vi.spyOn(nativeBridge, "request").mockResolvedValue({
      status: 200, ok: true, bodyText: JSON.stringify({ ok: true, editedAt: "2026-01-12T12:00:01.123456Z" }),
    });
    const blocks = [{ type: "mention" as const, userId: "peer", label: "昵称" }, { type: "text" as const, text: " 你好" }];
    await mobileApi.editMessage("m/1", "@昵称 你好", { expectedEditedAt: "", blocks });
    expect(request).toHaveBeenCalledWith("PATCH", "/api/v1/messages/m%2F1", expect.objectContaining({
      body: JSON.stringify({ plainText: "@昵称 你好", expectedEditedAt: "", blocks }),
    }));
    event("message.created", { ...old, editedAt: "2026-01-11T12:00:01Z" });
    await state().editWorkspaceMessage("group", old.id, "  **改后正文**  ");
    expect(request).toHaveBeenLastCalledWith("PATCH", "/api/v1/messages/old", expect.objectContaining({
      body: JSON.stringify({ plainText: "**改后正文**", expectedEditedAt: "2026-01-11T12:00:01Z" }),
    }));
    expect(state().messagesByConv.group[0].editedAt).toBe("2026-01-12T12:00:01.123456Z");
  });

  it("prevents an additional broadcast on edits of a message addressed to a member named all", async () => {
    event("message.created", { ...old, content: { blocks: [
      { type: "mention", userId: "peer", label: "all" }, { type: "text", text: " 原文" },
    ] } });
    expect(await state().editWorkspaceMessage("group", old.id, "@all 原文 @所有人")).toBe(false);
    expect(mobileApi.editMessage).not.toHaveBeenCalled();
    expect(useNavStore.getState().toast?.tone).toBe("warning");
  });

  it("does not accept an echo that has the submitted words but another recipient", async () => {
    const first = { type: "mention", userId: "peer", label: "同名" };
    const second = { ...first, userId: "twin" };
    const stamp = "2026-01-01T12:12:12.654321Z";
    event("message.created", { ...old, plainText: "@同名 原文", content: { blocks: [first, { type: "text", text: " 原文" }] } });
    const pending = deferred<{ ok: boolean; editedAt: string }>();
    vi.mocked(mobileApi.editMessage).mockReturnValueOnce(pending.promise);
    const saving = state().editWorkspaceMessage("group", old.id, "@同名 新文");
    event("message.edited", { ...old, editedAt: stamp, plainText: "@同名 新文",
      content: { blocks: [second, { type: "text", text: " 新文" }] } });
    pending.resolve({ ok: true, editedAt: "2026-01-01T12:12:11.123456Z" });
    expect(await saving).toBe(false);
    expect(state().messagesByConv.group[0].blocks?.[0]).toEqual(second);
    expect(state().messagesByConv.group[0].editedAt).toBe(stamp);
  });

  it("orders replayed edits beyond milliseconds and never clears a known revision with an unversioned frame", () => {
    const latest = "2026-02-01T00:00:00.123002001Z";
    event("message.created", old);
    event("message.edited", { ...old, plainText: "精确版本", editedAt: latest });
    for (const stamp of ["2026-02-01T00:00:00.123002Z", "2026-02-01T08:00:00.123001+08:00", "", undefined]) {
      event("message.edited", { ...old, plainText: "旧版本", editedAt: stamp });
      expect(state().messagesByConv.group[0]).toMatchObject({ plainText: "精确版本", editedAt: latest });
      expect(state().conversations.group.lastMessageText).toBe("精确版本");
    }
  });

  it("keeps the attachment, reply and reactions when a body-only socket echo arrives before the HTTP preview", async () => {
    event("message.created", old);
    const attachment = { id: "file", fileName: "readme.md", mimeType: "text/plain", byteSize: 3, url: "/local" };
    const metadata = { attachments: [attachment], replyToId: "original", reactions: { "👍": { count: 1, reactedByMe: true } } };
    useWorkspaceStore.setState({ messagesByConv: { group: [{ ...state().messagesByConv.group[0], ...metadata }] } });
    const pending = deferred<{ ok: boolean; editedAt: string; plainText: string }>();
    vi.mocked(mobileApi.editMessage).mockReturnValueOnce(pending.promise);
    const saving = state().editWorkspaceMessage("group", old.id, "**更新**");
    const plainText = "更新[文件]";
    const blocks = [{ type: "text", text: "**更新**" }];
    const editedAt = "2026-02-01T00:00:00.123456Z";
    event("message.edited", { ...old, plainText, editedAt, content: { blocks } });
    pending.resolve({ ok: true, editedAt: "2026-02-01T08:00:00.123456000+08:00", plainText });
    expect(await saving).toBe(true);
    expect(state().messagesByConv.group[0]).toMatchObject({ plainText, blocks, ...metadata });
    expect(state().conversations.group.lastMessageText).toBe(plainText);
  });

  it.each([true, false])("keeps the original Markdown if a preview-only echo arrives before the receipt: %s", async (first) => {
    event("message.created", old);
    const editedAt = "2026-02-01T00:00:00.123456Z";
    const plainText = "预览";
    const pending = deferred<{ ok: boolean; editedAt: string; plainText: string }>();
    vi.mocked(mobileApi.editMessage).mockReturnValueOnce(pending.promise);
    const saving = state().editWorkspaceMessage("group", old.id, "**预览**");
    const echo = () => event("message.edited", { ...old, plainText, editedAt });
    if (first) echo();
    pending.resolve({ ok: true, editedAt, plainText });
    expect(await saving).toBe(true);
    if (!first) echo();
    expect(state().messagesByConv.group[0]).toMatchObject({
      plainText, editedAt, blocks: [{ type: "text", text: "**预览**" }],
    });
  });

  it("treats equivalent timestamps as one revision while sending the precise version captured at edit start", async () => {
    const editedAt = "2026-02-01T08:00:00.000120000+08:00";
    event("message.created", { ...old, editedAt });
    const original = state().messagesByConv.group[0];
    event("message.edited", { ...old, editedAt: "2026-02-01T00:00:00.00012Z" });
    expect(await state().editWorkspaceMessage("group", old.id, "新正文", { original, mentions: [] })).toBe(true);
    expect(mobileApi.editMessage).toHaveBeenCalledWith(old.id, "新正文", { expectedEditedAt: editedAt });
    expect(state().messagesByConv.group[0].editedAt).toBe("2026-02-01T00:00:00.00012Z");
  });

  it.each([
    ["2026-02-01T00:00:00.000123Z", false],
    ["2026-02-01T00:00:00.000125Z", true],
    [undefined, false],
  ] as const)("orders a late HTTP receipt %s against a concurrent socket edit", async (editedAt, accepted) => {
    event("message.created", old);
    const pending = deferred<{ ok: boolean; editedAt?: string }>();
    vi.mocked(mobileApi.editMessage).mockReturnValueOnce(pending.promise);
    const saving = state().editWorkspaceMessage("group", old.id, "手机正文");
    const remote = "2026-02-01T08:00:00.000124+08:00";
    event("message.edited", { ...old, plainText: "电脑正文", editedAt: remote });
    pending.resolve({ ok: true, editedAt });
    expect(await saving).toBe(accepted);
    expect(state().messagesByConv.group[0]).toMatchObject({
      plainText: accepted ? "手机正文" : "电脑正文", editedAt: accepted ? editedAt : remote,
    });
  });

  it("sends and retries broadcasts as text while keeping explicit members with a reserved name distinct", async () => {
    vi.mocked(mobileApi.sendMessage).mockRejectedValueOnce(new Error("offline"));
    const text = "请 @所有人 和 @所有人 确认";
    await state().sendWorkspaceMessage("group", text, undefined, undefined, [
      { type: "text", text: "请 " },
      { type: "mention", userId: "all", label: "所有人" },
      { type: "text", text: " 和 " },
      { type: "mention", userId: "peer", label: "所有人" },
      { type: "text", text: " 确认" },
    ]);
    await state().retryFailedMessage("group", state().messagesByConv.group[0].id);
    const calls = vi.mocked(mobileApi.sendMessage).mock.calls;
    expect(calls).toHaveLength(2);
    for (const [, , options] of calls) {
      expect(options?.blocks).toEqual([
        { type: "text", text: "请 @所有人 和 " },
        { type: "mention", userId: "peer", label: "所有人" },
        { type: "text", text: " 确认" },
      ]);
    }
    expect(calls[1][2]?.clientMessageId).toBe(calls[0][2]?.clientMessageId);
  });

  it("does not rediscover a member inside email or pick a namesake of the sender", async () => {
    useWorkspaceStore.setState({
      members: {
        peer: { id: "peer", displayName: "同名", role: "member" },
        me: { id: "me", displayName: "同名", role: "member" },
        team: { id: "team", displayName: "team", role: "member" },
      },
      conversations: { group: { ...conversation, memberIds: ["me", "peer", "team"] } },
    });
    const text = "support@team.test @同名";
    await state().sendWorkspaceMessage("group", text);
    expect(vi.mocked(mobileApi.sendMessage).mock.calls[0][2]?.blocks).toEqual([{ type: "text", text }]);
  });

  it("restores exact mentions and reply on failure and retries with the same idempotency key", async () => {
    vi.mocked(mobileApi.sendMessage).mockRejectedValueOnce(new Error("offline"));
    state().setDraft("group", " @同学 你好 ", "reply", [{ userId: "peer", label: "同学", start: 1, end: 4 }]);
    const original = state().drafts.group;
    await state().sendWorkspaceMessage("group", original.text.trim(), "reply");
    expect(state().drafts.group).toMatchObject(original);
    expect(state().messagesByConv.group[0].status).toBe("failed");
    await state().sendWorkspaceMessage("group", original.text.trim(), "reply");
    const [first, retry] = vi.mocked(mobileApi.sendMessage).mock.calls;
    expect(retry[2]?.clientMessageId).toBe(first[2]?.clientMessageId);
    expect(state().messagesByConv.group).toHaveLength(1);
    expect(state().drafts.group).toBeUndefined();
    expect(state().messagesByConv.group[0]).toMatchObject({ id: "done", plainText: "@同学 你好" });
  });

  it("keeps a newer draft when an older request fails, and sending a sticker leaves it alone", async () => {
    const pending = deferred<Record<string, unknown>>();
    vi.mocked(mobileApi.sendMessage).mockReturnValueOnce(pending.promise);
    state().setDraft("group", "第一条");
    const sending = state().sendWorkspaceMessage("group", "第一条");
    state().setDraft("group", "下一条");
    pending.reject(new Error("offline"));
    await sending;
    await state().sendWorkspaceMessage("group", "[qq:smile]");
    expect(state().drafts.group?.text).toBe("下一条");
  });

  it("acknowledges out-of-order HTTP and WS replies without replacing the latest summary", async () => {
    const first = deferred<Record<string, unknown>>();
    vi.mocked(mobileApi.sendMessage).mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ message: { id: "b", authorId: "me", plainText: "第二条" } });
    const sending = state().sendWorkspaceMessage("group", "第一条");
    const firstId = vi.mocked(mobileApi.sendMessage).mock.calls[0][2]?.clientMessageId;
    await state().sendWorkspaceMessage("group", "第二条");
    event("message.created", { id: "a", authorId: "me", plainText: "第一条", clientMessageId: firstId });
    first.resolve({ message: { id: "a", authorId: "me", plainText: "第一条", clientMessageId: firstId } });
    await sending;
    expect(state().messagesByConv.group.map((m) => m.id)).toEqual(["a", "b"]);
    expect(state().conversations.group.lastMessageText).toBe("第二条");
  });

  it("a real-time receipt outweighs an HTTP timeout, even with another sender reusing a client id", async () => {
    const pending = deferred<Record<string, unknown>>();
    vi.mocked(mobileApi.sendMessage).mockReturnValueOnce(pending.promise);
    state().setDraft("group", "我的消息");
    const sending = state().sendWorkspaceMessage("group", "我的消息");
    const id = vi.mocked(mobileApi.sendMessage).mock.calls[0][2]?.clientMessageId;
    event("message.created", { ...newest, clientMessageId: id });
    event("message.created", { id: "confirmed", authorId: "me", plainText: "我的消息", clientMessageId: id });
    pending.reject(new Error("timeout"));
    await sending;
    expect(state().messagesByConv.group.map((m) => m.id)).toEqual(["confirmed", "newest"]);
    expect(state().drafts.group).toBeUndefined();
    expect(useNavStore.getState().toast).toBeNull();
  });

  it("does not promote a prior edit, recall or unloaded historical message", async () => {
    event("message.created", old);
    event("message.created", newest);
    useWorkspaceStore.setState({ conversationOrder: ["other", "group"] });
    event("message.edited", { ...old, plainText: "已编辑" });
    event("message.recalled", old);
    event("message.edited", { ...old, id: "unloaded" });
    expect(state().conversationOrder).toEqual(["other", "group"]);
    expect(state().messagesByConv.group.map((m) => m.id)).toEqual(["old", "newest"]);
    expect(state().messagesByConv.group[0].plainText).not.toContain(old.plainText);
    expect(state().conversations.group.lastMessageText).toBe("最新消息");
  });

  it("keeps confirmed text when saving an edit or recall fails, then updates the tail on success", async () => {
    event("message.created", old);
    vi.mocked(mobileApi.editMessage).mockRejectedValueOnce(new Error("offline"));
    vi.mocked(mobileApi.recallMessage).mockRejectedValueOnce(new Error("offline"));
    await state().editWorkspaceMessage("group", old.id, "草稿").catch(() => {});
    expect(state().messagesByConv.group[0].plainText).toBe(old.plainText);
    await state().recallWorkspaceMessage("group", old.id).catch(() => {});
    expect(state().recalledDrafts[old.id]).toBeUndefined();
    await state().editWorkspaceMessage("group", old.id, "修改完成");
    expect(state().conversations.group.lastMessageText).toBe("修改完成");
    await state().recallWorkspaceMessage("group", old.id);
    expect(state().conversations.group.lastMessageRecalled).toBe(true);
    expect(state().messagesByConv.group[0].plainText).not.toContain("修改完成");
    state().setDraft("group", "正在写");
    state().restoreRecalledDraft("group", old.id);
    expect(state().drafts.group?.text).toBe("正在写");
  });

  it("ignores a late send after logout without leaking any prior message or notice", async () => {
    const pending = deferred<Record<string, unknown>>();
    vi.mocked(mobileApi.sendMessage).mockReturnValueOnce(pending.promise);
    const sending = state().sendWorkspaceMessage("group", "上个账号");
    await state().logout();
    pending.reject(new Error("offline"));
    await sending;
    expect(state().messagesByConv).toEqual({});
    expect(useNavStore.getState().toast).toBeNull();
  });

  it("retries an attachment using one client id and prevents a duplicate while sending", async () => {
    const file = { id: "uploaded", fileName: "文档.txt", mimeType: "text/plain", byteSize: 9, url: "/local" };
    const pending = deferred<Record<string, unknown>>();
    vi.mocked(mobileApi.sendMessage).mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new Error("HTTP timeout")).mockReturnValueOnce(pending.promise);
    await state().sendWorkspaceMessage("group", "", undefined, [file]);
    const failed = state().messagesByConv.group[0];
    expect(await state().retryFailedMessage("group", failed.id)).toBe(false);
    expect(state().messagesByConv.group).toHaveLength(1);
    expect(state().messagesByConv.group[0].status).toBe("failed");
    const sending = state().retryFailedMessage("group", failed.id);
    expect(await state().retryFailedMessage("group", failed.id)).toBe(false);
    pending.resolve({ message: { id: "uploaded-message", authorId: "me" } });
    expect(await sending).toBe(true);
    expect(mobileApi.sendMessage).toHaveBeenCalledTimes(3);
    const requests = vi.mocked(mobileApi.sendMessage).mock.calls;
    expect(requests[0]).toEqual(requests[1]);
    expect(requests[0]).toEqual(requests[2]);
    expect(state().messagesByConv.group).toHaveLength(1);
    expect(state().messagesByConv.group[0]).toMatchObject({ id: "uploaded-message", status: "sent" });
  });

  it("treats a delayed acknowledgement as confirmation after a failed request", async () => {
    vi.mocked(mobileApi.sendMessage).mockRejectedValueOnce(new Error("timeout"));
    state().setDraft("group", "已收到");
    await state().sendWorkspaceMessage("group", "已收到");
    const clientMessageId = state().messagesByConv.group[0].clientMessageId;
    event("message.created", { id: "ack", clientMessageId, authorId: "me", plainText: "已收到" });
    expect(state().messagesByConv.group).toHaveLength(1);
    expect(state().messagesByConv.group[0].id).toBe("ack");
    expect(state().drafts.group).toBeUndefined();
  });
});
