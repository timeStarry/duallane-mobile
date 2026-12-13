import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageItem } from "@/components/MessageItem";
import { ChatMarkdown } from "@/shared/markdown";
import { mapRawMessage, useWorkspaceStore, type V1User } from "@/store/workspace-store";

const members: Record<string, V1User> = {
  me: { id: "me", displayName: "林", role: "member" },
  peer: { id: "peer", displayName: "苏沐", role: "member" },
  first: { id: "first", displayName: "林溪", role: "member" },
  bot: { id: "bot", displayName: "林溪", role: "bot" },
};
const mention = (userId: string, label = "旧称") => ({ type: "mention", userId, label });
const text = (value: string) => ({ type: "text", text: value });
const state = useWorkspaceStore.getState;
let seq = 0;

function message(plainText: string, blocks?: unknown[]) {
  return { id: "receive-" + ++seq, authorId: "peer", conversationId: "chat", plainText,
    createdAt: "2026-11-18T00:00:01Z", content: blocks && { blocks } };
}

function show(plainText: string, blocks?: unknown[], group = true) {
  const msg = mapRawMessage("chat", message(plainText, blocks), members);
  const click = vi.fn();
  const { container } = render(<MessageItem msg={msg} isGroup={group} isOwn={false}
    onMentionSender={click} onQuickReply={vi.fn()} />);
  const tags = Array.from(container.querySelectorAll("[data-mention-id]"));
  for (const tag of tags) fireEvent.click(tag);
  return { container, tags, calls: click.mock.calls };
}

describe("received mention identity", () => {
  beforeEach(() => {
    useWorkspaceStore.setState({
      members, currentUser: members.me, authStatus: "authenticated", readingConversationId: null,
      conversations: { chat: { id: "chat", kind: "group", title: "阅读小组", memberIds: Object.keys(members),
        pinnedMessageIds: [], unreadCount: 0, mentionCount: 0 } },
      conversationOrder: ["chat"], messagesByConv: {}, recalledMessageIds: new Map(),
    });
  });
  afterEach(cleanup);

  it("keeps each identity through repeated labels, hand-typed names, inline formatting and CRLF", () => {
    const { container, calls } = show("聊天记录", [
      text("🪴 @林溪 **"), mention("first"), text("** 同名\r\n> @林溪 "),
      mention("bot"), text(" 还有 "), mention("me"), text("溪，@林 不在这里。"),
    ]);
    expect(container.querySelector("strong")).toHaveTextContent("@林溪");
    expect(container.querySelector("blockquote")).toHaveTextContent("@林溪 @林溪 还有 @林溪");
    expect(calls).toEqual([["first", "林溪"], ["bot", "林溪"], ["me", "林"]]);
  });

  it("does not shift a target past identical text in a link, inline code or a table cell", () => {
    const { calls } = show("表格", [
      text("[@林溪](https://example.test) `@林溪` "), mention("first"),
      text("\n\n| 左 | 右 |\n| --- | --- |\n| @林溪 | "), mention("bot"), text(" |"),
      text("\n\n1. "), mention("me"), text("\n- "), mention("first"),
    ]);
    expect(calls).toEqual([["first", "林溪"], ["bot", "林溪"], ["me", "林"], ["first", "林溪"]]);
  });

  it("keeps forwarded words visible without turning them into a second notification or a profile action", () => {
    const item = { ...message("@旧称 @all", [mention("me"), text(" @all")]), forwarded: true, creationSeq: 26 };
    state().applyRealtimeEvent({ type: "message.created", payload: { message: item } });
    const received = state().messagesByConv.chat[0];
    expect(received.forwarded).toBe(true);
    expect(state().conversations.chat).toMatchObject({ unreadCount: 1, mentionCount: 0 });
    const { container } = render(<MessageItem msg={received} isGroup isOwn={false}
      onMentionSender={vi.fn()} onQuickReply={vi.fn()} />);
    expect(container).toHaveTextContent("转发消息");
    expect(container).toHaveTextContent("@旧称 @all");
    expect(container.querySelector("[data-mention-id]")).toBeNull();
    state().applyRealtimeEvent({ type: "message.edited", payload: { message: {
      ...message("@所有人", [text("@所有人")]), id: item.id, editedAt: "2026-11-18T00:01:01Z",
    } } });
    expect(state().conversations.chat).toMatchObject({ unreadCount: 1, mentionCount: 0 });
    expect(state().messagesByConv.chat[0].forwarded).toBe(true);
  });

  it("keeps a member with a misleading label distinct from a group broadcast", () => {
    const { calls } = show("@所有人", [
      mention("first", "所有人"), text(" @ALL，@所有人的书\n@所有人！ "), mention("all"),
    ]);
    expect(calls).toEqual([["first", "林溪"], ["all", "ALL"], ["all", "所有人"], ["all", "所有人"]]);
  });

  it("does not invent group recipients in a one-to-one conversation or the private lane", () => {
    expect(show("@所有人 好", [text("@所有人 好")], false).tags).toHaveLength(0);
    const { container } = render(<ChatMarkdown text="@所有人 @all" lane="direct" />);
    expect(container.querySelector("[data-mention-id]")).toBeNull();
  });

  it("allows keyboard users to activate each structured mention without turning typed text into an action", () => {
    const { container } = show("聊天记录", [
      text("## 先请 "), mention("first"), text("\n\n@林溪 与 ~~"), mention("bot"), text("~~"),
    ]);
    const buttons = Array.from(container.querySelectorAll("button[data-mention-id]"));
    expect(buttons.map((e) => e.getAttribute("data-mention-id"))).toEqual(["first", "bot"]);
    expect(buttons.every((button) => button.getAttribute("type") === "button")).toBe(true);
  });

  it("keeps malformed or unknown blocks inert even if the preview looks like a broadcast", () => {
    expect(show("@所有人", [null, { type: "mention", userId: "", label: "所有人" }]).calls).toEqual([]);
    expect(show("@all", [{ type: "unknown" }]).calls).toEqual([]);
    expect(show("@all", []).calls).toEqual([["all", "all"]]);
  });

  it("takes the server's personal count, including zero, without applying the same delta twice", () => {
    const item = message("@林", [mention("me")]);
    const publish = (type: string, mentionCount: number, lastReadSeq = 12) =>
      state().applyRealtimeEvent({ type, payload: {
        conversation: { id: "chat", unreadCount: 7, mentionCount, lastReadSeq }, message: item,
      } });
    publish("message.created", 4);
    publish("message.created", 4);
    expect(state().conversations.chat).toMatchObject({ unreadCount: 7, mentionCount: 4 });
    publish("message.edited", 0);
    expect(state().conversations.chat.mentionCount).toBe(0);
    publish("message.edited", 3, 10);
    expect(state().conversations.chat.mentionCount).toBe(0);
    publish("message.recalled", 1);
    expect(state().conversations.chat.mentionCount).toBe(1);
  });

  it("updates older servers' counts only for an unread edited or recalled message", () => {
    useWorkspaceStore.setState({ conversations: { chat: {
      ...state().conversations.chat, unreadCount: 3, mentionCount: 1, lastReadSeq: 11,
    } } });
    const item = { ...message("你好", [text("你好")]), creationSeq: 13 };
    const publish = (type: string, blocks: unknown[]) =>
      state().applyRealtimeEvent({ type, payload: { message: { ...item, content: { blocks } } } });
    publish("message.created", [text("你好")]);
    publish("message.edited", [mention("me")]);
    publish("message.edited", [mention("me")]);
    expect(state().conversations.chat).toMatchObject({ unreadCount: 4, mentionCount: 2 });
    publish("message.edited", [mention("first")]);
    expect(state().conversations.chat.mentionCount).toBe(1);
    publish("message.edited", [mention("all")]);
    publish("message.recalled", []);
    publish("message.recalled", []);
    expect(state().conversations.chat).toMatchObject({ unreadCount: 3, mentionCount: 1 });
  });

  it("does not reintroduce badges when a previously read record is edited and recalled", () => {
    const item = { ...message("旧消息", [text("旧消息")]), creationSeq: 2 };
    useWorkspaceStore.setState({
      conversations: { chat: { ...state().conversations.chat, unreadCount: 2, mentionCount: 1, lastReadSeq: 4 } },
      messagesByConv: { chat: [mapRawMessage("chat", item, members)] },
    });
    for (const type of ["message.edited", "message.recalled"]) {
      state().applyRealtimeEvent({ type, payload: { message: { ...item, content: { blocks: [mention("me")] } } } });
      expect(state().conversations.chat).toMatchObject({ unreadCount: 2, mentionCount: 1 });
    }
  });

  it("ignores a delayed creation at the read cursor even when only the message carries its sequence", () => {
    useWorkspaceStore.setState({ conversations: { chat: {
      ...state().conversations.chat, unreadCount: 1, mentionCount: 0, lastReadSeq: 9,
    } } });
    const item = { ...message("@林", [mention("me")]), creationSeq: 9 };
    state().applyRealtimeEvent({ type: "message.created", payload: { message: item } });
    expect(state().conversations.chat).toMatchObject({ unreadCount: 1, mentionCount: 0 });
  });

  it("never treats all-member spellings in a direct conversation as broadcasts", () => {
    useWorkspaceStore.setState({ conversations: { chat: { ...state().conversations.chat, kind: "direct" } } });
    for (const blocks of [undefined, [mention("all")], [text("@所有人")]]) {
      state().applyRealtimeEvent({ type: "message.created", payload: { message: message("@所有人", blocks) } });
    }
    expect(state().conversations.chat).toMatchObject({ unreadCount: 3, mentionCount: 0 });
  });

  it("bounds the server's count by the number of unread messages", () => {
    state().applyRealtimeEvent({ type: "message.created", payload: {
      message: message("新消息"), conversation: { unreadCount: 2, mentionCount: 9 },
    } });
    expect(state().conversations.chat).toMatchObject({ unreadCount: 2, mentionCount: 2 });
  });

  it("applies the same read cursor and bounds to conversation updates", () => {
    const publish = (fields: Record<string, number>) =>
      state().applyRealtimeEvent({ type: "conversation.updated", payload: { conversation: { id: "chat", ...fields } } });
    publish({ lastReadSeq: 10, unreadCount: 3, mentionCount: 1 });
    publish({ lastReadSeq: 8, unreadCount: 6, mentionCount: 4 });
    expect(state().conversations.chat).toMatchObject({ lastReadSeq: 10, unreadCount: 3, mentionCount: 1 });
    publish({ mentionCount: 6 });
    expect(state().conversations.chat.mentionCount).toBe(3);
    publish({ lastReadSeq: 11, unreadCount: 2 });
    expect(state().conversations.chat.mentionCount).toBe(2);
    publish({ mentionCount: 0 });
    expect(state().conversations.chat.mentionCount).toBe(0);
  });

  it.each([
    ["@所有人", [mention("first", "所有人")], 0],
    ["@林", [mention("first", "林")], 0],
    ["@所有人", [text("没有提醒")], 0],
    ["@所有人", [{ type: "link", label: "@所有人", url: "https://example.test" }], 0],
    ["@所有人", [{ type: "unknown" }], 0],
    ["@林溪", [mention("me"), mention("me")], 1],
    ["提醒", [mention("all")], 1],
    ["小组 @all。", [text("小组 @all。")], 1],
    ["@所有人来开会", [text("@所有人来开会")], 0],
    ["x@所有人", undefined, 0],
    ["@所有人 来开会", undefined, 1],
    ["@ALL!", [], 1],
  ] as const)("counts only addressed messages, once, for %s %#", (plainText, blocks, count) => {
    const event = { type: "message.created", payload: { message: message(plainText, blocks && [...blocks]) } };
    state().applyRealtimeEvent(event);
    state().applyRealtimeEvent(event);
    expect(state().conversations.chat).toMatchObject({ unreadCount: 1, mentionCount: count });
  });
});
