import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nativeBridge } from "@/native/bridge";
import { mapRawMessage, useWorkspaceStore } from "@/store/workspace-store";

const state = useWorkspaceStore.getState;
const me = { id: "me", displayName: "我", role: "member" as const };
const peer = { id: "peer", displayName: "苏沐", role: "member" as const };
const projection = {
  id: "group", type: "group", displayTitle: "周六分享会", title: "周六分享会", avatarEmoji: "🌤️",
  members: [me, peer], notificationLevel: "mentions", unreadCount: 0, mentionCount: 0,
  latestMessages: [{ id: "intro", kind: "system", plainText: "已创建群聊" }],
};

function deliver(type: string, conversationId: string, fields: Record<string, unknown>) {
  state().applyRealtimeEvent({ type, conversationId, payload: { conversationId, ...fields } });
}

function intro(fields: Record<string, unknown> = {}) {
  deliver("message.created", "group", {
    message: { id: "intro", kind: "system", createdAt: "2026-12-12T11:10:10Z", plainText: "已创建群聊" },
    ...fields,
  });
}

describe("message timeline metadata", () => {
  it.each([true, false, undefined])("preserves the channel visibility of a thread reply (%s)", (alsoSendToChannel) => {
    const reply = mapRawMessage("group", {
      id: "reply", threadRootId: "root", ...(alsoSendToChannel !== undefined && { alsoSendToChannel }),
    }, {});
    expect(reply.threadRootId).toBe("root");
    expect(reply.alsoSendToChannel).toBe(alsoSendToChannel);
    expect(reply.topicId).toBeUndefined();
  });

  it("keeps the topic identifier and does not coerce a non-boolean channel flag", () => {
    const message = mapRawMessage("group", { id: "topic-message", topicId: "topic", alsoSendToChannel: "false" }, {});
    expect(message.topicId).toBe("topic");
    expect(message.alsoSendToChannel).toBeUndefined();
  });
});

describe("conversation identity across devices", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(nativeBridge, "logout").mockImplementation(() => {});
    vi.spyOn(nativeBridge, "clearConversationNotification").mockImplementation(() => {});
    useWorkspaceStore.setState({
      currentUser: me, authStatus: "authenticated", members: { me }, conversations: {}, conversationOrder: [],
      messagesByConv: {}, drafts: {}, recalledMessageIds: new Map(), bootstrapWorkspace: vi.fn(async () => {}),
    });
  });
  afterEach(async () => {
    await state().logout();
    vi.clearAllTimers();
    vi.restoreAllMocks();
    vi.useRealTimers();
    localStorage.clear();
  });

  it("keeps the creator's projected group when Go sends creation, a peer join and a system message", () => {
    deliver("conversation.created", "group", { type: "group", title: "旧名称", conversation: projection });
    deliver("conversation.member_added", "group", { userId: "peer", member: peer });
    intro({ conversation: projection });
    const posted = {
      message: { id: "question", kind: "user", authorId: "peer", plainText: "流程表更新了吗？", createdAt: "2026-12-12T11:11:00Z" },
      conversation: { ...projection, unreadCount: 1, firstUnreadMessageId: "question" },
    };
    deliver("message.created", "group", posted);
    deliver("message.created", "group", posted);
    expect(state().conversations.group).toMatchObject({
      title: "周六分享会", kind: "group", memberIds: ["me", "peer"], avatarEmoji: "🌤️",
      notificationLevel: "mentions", lastMessageSenderName: "苏沐", unreadCount: 1, lastMessageId: "question",
    });
    expect(state().conversationOrder).toEqual(["group"]);
    expect(state().messagesByConv.group.map((m) => m.id)).toEqual(["intro", "question"]);
    expect(state().bootstrapWorkspace).not.toHaveBeenCalled();
  });

  it("can open a new direct conversation before either person sends a message", () => {
    deliver("conversation.created", "dm", { conversation: {
      id: "dm", type: "direct", displayTitle: "策划组", title: "成员", members: [me, peer], notificationLevel: "muted",
      otherMember: { ...peer, remark: "策划组", avatarUrl: "/avatar/peer" },
    } });
    expect(state().conversations.dm).toMatchObject({
      kind: "direct", title: "策划组", memberIds: ["me", "peer"], avatarUrl: "/avatar/peer", notificationLevel: "muted",
    });
    expect(state().members.peer.displayName).toBe("策划组");
    expect(state().conversationOrder).toEqual(["dm"]);
    expect(state().bootstrapWorkspace).not.toHaveBeenCalled();
  });

  it("uses the direct peer's alias on a legacy otherMember-only projection, not the author of an outgoing row", () => {
    deliver("message.created", "dm", {
      conversation: { id: "dm", type: "direct", title: "旧昵称", otherMember: {
        id: "peer", displayName: "苏沐", remark: "志愿者联络", avatarUrl: "/avatars/p" },
      },
      message: { id: "mine", authorId: "me", plainText: "确认", kind: "user", createdAt: "2026-12-12T11:12:00Z" },
    });
    expect(state().conversations.dm).toMatchObject({
      kind: "direct", memberIds: ["me", "peer"], title: "志愿者联络", avatarUrl: "/avatars/p", unreadCount: 0,
    });
    expect(state().bootstrapWorkspace).not.toHaveBeenCalled();
  });

  it("preserves a locally confirmed notification change when delayed room details arrive", () => {
    intro();
    useWorkspaceStore.setState((s) => ({ conversations: {
      ...s.conversations, group: { ...s.conversations.group, notificationLevel: "muted" },
    } }));
    deliver("conversation.created", "group", { conversation: { ...projection, notificationLevel: "all" } });
    expect(state().conversations.group).toMatchObject({ title: "周六分享会", notificationLevel: "muted" });
  });

  it("recovers metadata from a projected first message without counting the snapshot twice", () => {
    const created = {
      conversation: { ...projection, unreadCount: 2, mentionCount: 1, lastReadSeq: 6, firstUnreadMessageId: "other" },
      message: { id: "reply", authorId: "peer", kind: "user", plainText: "明天见", createdAt: "2026-12-12T11:12:00Z" },
    };
    deliver("message.created", "group", created);
    expect(state().conversations.group).toMatchObject({
      title: "周六分享会", unreadCount: 2, mentionCount: 1, lastReadSeq: 6, firstUnreadMessageId: "other",
      memberIds: ["me", "peer"], lastMessageId: "reply", lastMessageSenderName: "苏沐",
    });
    expect(state().messagesByConv.group.map((m) => m.id)).toEqual(["reply"]);
    expect(state().bootstrapWorkspace).not.toHaveBeenCalled();
  });

  it("repairs a sparse system-first room, without rolling back local progress on replay", () => {
    intro();
    expect(state().conversations.group.title).not.toBe("系统通知");
    state().setDraft("group", "稍后回复");
    deliver("message.created", "group", {
      message: { id: "new", authorId: "peer", plainText: "已更新", createdAt: "2026-12-12T11:15:00Z" },
    });
    deliver("conversation.created", "group", { conversation: projection });
    deliver("conversation.updated", "group", { conversation: { ...projection, displayTitle: "周日分享会", title: "周日分享会",
      avatarEmoji: null, unreadCount: 1 } });
    deliver("conversation.created", "group", { conversation: projection });
    expect(state().conversations.group).toMatchObject({
      title: "周日分享会", kind: "group", memberIds: ["me", "peer"], lastMessageId: "new", unreadCount: 1,
    });
    expect(state().conversations.group.avatarEmoji).toBeUndefined();
    expect(state().drafts.group?.text).toBe("稍后回复");
    expect(state().conversationOrder).toEqual(["group"]);
  });

  it("does not count an already projected unread again when an older peer replays its sparse event", () => {
    const question = { id: "already-projected", authorId: "peer", kind: "user", plainText: "流程表", createdAt: "2026-12-12T11:12:00Z" };
    deliver("conversation.created", "group", { conversation: {
      ...projection, latestMessages: [question], unreadCount: 1, firstUnreadMessageId: question.id, mentionCount: 1,
    } });
    expect(state().conversations.group.lastMessageText).toBe("流程表");
    deliver("message.created", "group", { message: question });
    expect(state().conversations.group).toMatchObject({ unreadCount: 1, mentionCount: 1 });
    expect(state().messagesByConv.group).toHaveLength(1);
  });

  it("does not reintroduce a recalled preview when the group is first discovered", () => {
    useWorkspaceStore.setState({ recalledMessageIds: new Map([["removed", "2026-12-12T11:14:00Z"]]) });
    deliver("conversation.created", "group", { conversation: {
      ...projection, latestMessages: [{ id: "removed", authorId: "peer", kind: "user", plainText: "旧消息" }],
    } });
    expect(state().conversations.group).toMatchObject({ lastMessageText: "消息已撤回", lastMessageRecalled: true });
  });

  it("does not replace a confirmed avatar-only change when an earlier creation repeats", () => {
    deliver("conversation.created", "group", { conversation: projection });
    deliver("conversation.updated", "group", { conversation: { id: "group", avatarEmoji: "☕" } });
    deliver("conversation.created", "group", { conversation: projection });
    expect(state().conversations.group).toMatchObject({ title: "周六分享会", avatarEmoji: "☕" });
    deliver("conversation.member_added", "group", { userId: "third", member: { id: "third", displayName: "林泉" } });
    deliver("conversation.member_added", "group", { userId: "third", member: { id: "third", displayName: "林泉" } });
    expect(state().conversations.group.memberIds).toEqual(["me", "peer", "third"]);
    expect(state().members.third.displayName).toBe("林泉");
  });

  it("does not let a delayed nesting-only creation resurrect an unseen, removed conversation", () => {
    deliver("conversation.member_removed", "gone", { userId: "me" });
    state().applyRealtimeEvent({ type: "conversation.created", payload: { conversation: { ...projection, id: "gone" } } });
    expect(state().conversations.gone).toBeUndefined();
    expect(state().conversationOrder).toEqual([]);
  });

  it("ignores mismatched identifiers and does not recreate a group from delayed events after removal", () => {
    deliver("conversation.created", "elsewhere", { conversation: projection });
    deliver("message.created", "elsewhere", { conversation: projection, message: { id: "wrong", plainText: "wrong" } });
    expect(state().conversationOrder).toEqual([]);
    deliver("conversation.created", "group", { conversation: projection });
    deliver("conversation.member_removed", "group", { userId: "me" });
    deliver("conversation.created", "group", { conversation: projection });
    intro({ conversation: projection });
    expect(state().conversationOrder).toEqual([]);
    expect(state().messagesByConv.group).toBeUndefined();
    deliver("conversation.member_added", "group", { userId: "me", member: me });
    expect(state().bootstrapWorkspace).toHaveBeenCalledOnce();
    expect(state().conversations.group).toBeUndefined();
  });
});
