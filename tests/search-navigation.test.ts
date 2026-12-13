import { beforeEach, describe, expect, it } from "vitest";
import { useNavStore } from "@/store/nav-store";

const nav = useNavStore.getState;

describe("navigation above a conversation", () => {
  beforeEach(() => {
    useNavStore.setState(useNavStore.getInitialState(), true);
  });

  it("dismisses in-chat search first and never reuses its scope for global search", () => {
    nav().openChat("alpha");
    nav().openSearchInConversation("alpha");
    expect(nav().popBack()).toBe(true);
    expect(nav()).toMatchObject({ activeChatId: "alpha", searchOpen: false, searchConversationId: null });
    nav().closeChat();
    nav().setSearchOpen(true);
    expect(nav().searchConversationId).toBeNull();
    nav().openSearchInConversation("alpha");
    nav().openChat("beta");
    expect(nav()).toMatchObject({ activeChatId: "beta", searchOpen: false, searchConversationId: null });
  });

  it("never leaves a private room when backing out of its search or confirmation", () => {
    nav().setDirectOverlayOpen(true);
    nav().setDirectPanel("search");
    nav().popBack();
    expect(nav()).toMatchObject({ directPanel: null, directOverlayOpen: true });
    nav().setDirectPanel("leave");
    nav().popBack();
    expect(nav().directPanel).toBe("details");
    nav().popBack();
    expect(nav()).toMatchObject({ directPanel: null, directOverlayOpen: true });
    nav().setDirectPanel("search");
    nav().setDirectOverlayOpen(false);
    expect(nav().directPanel).toBeNull();
  });

  it("forgets a reply target on dismissal and subsequent normal thread opens", () => {
    nav().openChat("alpha");
    nav().setThreadRootId("topic", "reply");
    expect(nav().threadReplyId).toBe("reply");
    nav().popBack();
    expect(nav()).toMatchObject({ threadReplyId: null, threadRootId: null, activeChatId: "alpha" });
    nav().setThreadRootId("other");
    expect(nav().threadReplyId).toBeNull();
  });
});
