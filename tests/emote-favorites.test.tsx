import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StickerDrawer } from "@/components/StickerDrawer";
import { nativeBridge } from "@/native/bridge";
import { mobileApi, type CustomEmoteDTO, type EmoteLibraryDTO } from "@/shared/api";
import { useEmoteStore } from "@/store/emote-store";
import { useWorkspaceStore } from "@/store/workspace-store";

const cacheKey = "duallane:mobile:emote-library:v1";
const recentKey = "duallane:mobile:recent-emojis:v1";
const createdAt = "2026-11-18T00:00:00Z";
const builtin: CustomEmoteDTO = {
  id: "11db8cdd-859e-48ab-8d10-0d0d32b874a1",
  kind: "builtin",
  label: "已收藏的旧 QQ 表情",
  token: "[qq:smile]",
  src: "/emotes/qq/smile.gif",
  emoteKey: "qq:smile",
  animated: false,
  createdAt,
};

function custom(id: string, label: string): CustomEmoteDTO {
  return {
    id,
    kind: "custom",
    sourceType: "upload",
    label,
    token: `[custom:${id}]`,
    src: `/api/workspace/emotes/${id}/content`,
    animated: false,
    createdAt,
  };
}

const packOnly = custom("f532bad7-9644-478d-afcd-3c28877d17dd", "仅在表情包内");
const dual = custom("34595c15-67c0-45fc-b5f5-d603cd8df672", "同时在收藏和表情包内");
const library: EmoteLibraryDTO = {
  entries: [
    { id: "favorite-builtin", type: "emote", emote: builtin },
    { id: "pack-entry", type: "collection" },
    { id: "favorite-dual", type: "emote", emote: dual },
  ],
  emotes: [packOnly, dual, builtin],
  collections: [
    {
      id: "pack",
      name: "测试表情包",
      originalCreatorUserId: "me",
      originalCreator: { id: "me", displayName: "我" },
      revision: 1,
      createdAt,
      updatedAt: createdAt,
      sourceSubscription: { eligible: false, enabled: false, status: "off", readOnly: false },
      items: [packOnly, dual],
      itemCount: 2,
    },
  ],
  usage: { itemCount: 3, totalBytes: 0 },
  limits: { maxTotalBytes: 1024, maxInputBytes: 1024, maxCollectionItems: 10, maxBatchItems: 5 },
};

afterEach(() => {
  cleanup();
  useEmoteStore.setState(useEmoteStore.getInitialState());
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState());
  window.localStorage.removeItem(cacheKey);
  window.localStorage.removeItem(recentKey);
  window.localStorage.removeItem("duallane:v1:emote-tab-order");
  vi.restoreAllMocks();
});

describe("emoji drawer", () => {
  const picker = (open: boolean) => <StickerDrawer open={open} conversationId="group" onInsertToken={vi.fn()} onSendBuiltInSticker={vi.fn()} />;
  const selectedCategory = () => screen.getByRole("group", { name: "表情分类" }).querySelector('button[aria-pressed="true"]');

  it("opens empty default favorites on Emoji and holds that page through late library updates", () => {
    localStorage.setItem(recentKey, JSON.stringify(["😊"]));
    const { rerender } = render(picker(true));
    expect(selectedCategory()).toHaveTextContent("Emoji");
    expect(screen.getByTestId("recent-emojis-section")).toHaveTextContent("😊");
    act(() => useEmoteStore.setState({ favoriteEmotes: [builtin] }));
    expect(selectedCategory()).toHaveTextContent("Emoji");
    rerender(picker(false));
    rerender(picker(true));
    expect(selectedCategory()).toHaveTextContent("收藏");
    fireEvent.click(screen.getByText("Emoji"));
    act(() => useEmoteStore.setState({ tabOrder: ["bili", "favorites", "emoji"] }));
    expect(selectedCategory()).toHaveTextContent("Emoji");
    fireEvent.click(screen.getByText("收藏"));
    act(() => useEmoteStore.setState({ favoriteEmotes: [], tabOrder: [] }));
    expect(selectedCategory()).toHaveTextContent("收藏");
    expect(screen.getByRole("button", { name: "添加" })).toBeVisible();
  });

  it("respects an explicitly ordered first pack, even empty favorites, and disabled Emoji", () => {
    const { rerender } = render(picker(false));
    act(() => useEmoteStore.setState({ tabOrder: ["bili", "favorites"] }));
    rerender(picker(true));
    expect(selectedCategory()).toHaveTextContent("B站");
    rerender(picker(false));
    act(() => useEmoteStore.setState({ tabOrder: ["favorites", "emoji"] }));
    rerender(picker(true));
    expect(selectedCategory()).toHaveTextContent("收藏");
    rerender(picker(false));
    act(() => useEmoteStore.setState({
      tabOrder: [],
      settings: { enabledPackIds: ["bili"], availablePacks: [], clickImageEmoteToSend: true, replyAutoMention: false },
    }));
    rerender(picker(true));
    expect(selectedCategory()).toHaveTextContent("收藏");
    expect(screen.queryByText("Emoji")).toBeNull();
  });

  it("keeps the target under the user's finger until they leave the pack", () => {
    const onInsertToken = vi.fn();
    const view = (open: boolean) => (
      <StickerDrawer open={open} conversationId="group" onInsertToken={onInsertToken} onSendBuiltInSticker={vi.fn()} />
    );
    const { rerender } = render(view(true));
    fireEvent.click(screen.getByText("Emoji"));
    const first = screen.getByText("😀");
    fireEvent.click(first);
    fireEvent.click(first);
    expect(onInsertToken.mock.calls).toEqual([["😀"], ["😀"]]);
    expect(screen.queryByTestId("recent-emojis-section")).toBeNull();
    fireEvent.click(screen.getByText("😊"));
    expect(JSON.parse(localStorage.getItem(recentKey)!)).toEqual(["😊", "😀"]);

    rerender(view(false));
    rerender(view(true));
    const recent = screen.getByTestId("recent-emojis-section");
    const glyphs = () => [...recent.querySelectorAll("button")].map((button) => button.textContent);
    expect(glyphs()).toEqual(["😊", "😀"]);
    fireEvent.click(recent.querySelectorAll("button")[1]);
    expect(glyphs()).toEqual(["😊", "😀"]);
    expect(JSON.parse(localStorage.getItem(recentKey)!)).toEqual(["😀", "😊"]);
    fireEvent.click(screen.getByText("收藏"));
    fireEvent.click(screen.getByText("Emoji"));
    expect(screen.getByTestId("recent-emojis-section").querySelector("button")).toHaveTextContent("😀");
  });

  it("never reads workspace usage into private selections or writes them to storage", () => {
    localStorage.setItem(recentKey, JSON.stringify(["😀"]));
    useEmoteStore.setState({ favoriteEmotes: [builtin], tabOrder: ["favorites", "bili"] });
    const view = (open: boolean) => <StickerDrawer open={open} onInsertToken={vi.fn()} onSendBuiltInSticker={vi.fn()} />;
    const { rerender } = render(view(true));
    expect(selectedCategory()).toHaveTextContent("Emoji");
    expect(screen.queryByTestId("recent-emojis-section")).toBeNull();
    expect(screen.queryByText("收藏")).toBeNull();
    fireEvent.click(screen.getByText("😊"));
    rerender(view(false));
    rerender(view(true));
    expect(screen.getByTestId("recent-emojis-section").querySelector("button")).toHaveTextContent("😊");
    expect(JSON.parse(localStorage.getItem(recentKey)!)).toEqual(["😀"]);
  });

  it("keeps the selected pack active while moving it and resets the list on a category change", () => {
    useWorkspaceStore.setState({ updateUserPreferences: vi.fn() });
    render(<StickerDrawer open conversationId="group" onInsertToken={vi.fn()} onSendBuiltInSticker={vi.fn()} />);
    const strip = screen.getByRole("group", { name: "表情分类" });
    const emoji = screen.getByText("Emoji").closest("button")!;
    fireEvent.click(emoji);
    expect(emoji).toHaveAttribute("aria-pressed", "true");
    const grid = screen.getByRole("region", { name: "表情列表" });
    grid.scrollTop = 120;
    fireEvent.click(screen.getByRole("button", { name: "调整表情栏顺序" }));
    fireEvent.click(screen.getByRole("button", { name: "左移" }));
    expect(strip.querySelector("button")).toBe(emoji);
    expect(emoji).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByText("收藏"));
    expect(screen.getByRole("region", { name: "表情列表" }).scrollTop).toBe(0);
  });
});

describe("individual sticker favorites", () => {
  it("uses ordered favorites and sends both Go builtin and custom DTOs through their message paths", async () => {
    vi.spyOn(mobileApi, "getEmoteLibrary").mockResolvedValue(library);
    vi.spyOn(nativeBridge, "prefetchMedia").mockImplementation(() => {});
    const sendMessage = vi.spyOn(mobileApi, "sendMessage").mockResolvedValue({});
    useWorkspaceStore.setState({ currentUser: { id: "me", displayName: "我", role: "member" } });
    await useEmoteStore.getState().refreshLibrary(false);

    render(
      <StickerDrawer
        open
        conversationId="chat"
        onInsertToken={vi.fn()}
        onSendBuiltInSticker={(token) => void useWorkspaceStore.getState().sendWorkspaceMessage("chat", token)}
      />
    );
    expect(screen.getAllByRole("img").map((image) => image.getAttribute("alt"))).toEqual([
      builtin.label,
      dual.label,
    ]);
    expect(useEmoteStore.getState().customSrcMap[packOnly.id]).toBe(packOnly.src);
    expect(JSON.parse(window.localStorage.getItem(cacheKey) || "{}").favoriteEmotes).toEqual([builtin, dual]);

    fireEvent.click(screen.getByRole("button", { name: builtin.label }));
    await waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
    expect(sendMessage.mock.calls[0].slice(0, 2)).toEqual(["chat", "[qq:smile]"]);
    expect(sendMessage.mock.calls[0][2]?.blocks).toEqual([{ type: "text", text: "[qq:smile]" }]);

    fireEvent.click(screen.getByRole("button", { name: dual.label }));
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2));
    expect(sendMessage.mock.calls[1][2]?.blocks).toEqual([{ type: "emoji", shortcode: `custom:${dual.id}` }]);

    fireEvent.click(screen.getByRole("button", { name: "测试表情包" }));
    expect(screen.getByAltText(packOnly.label)).toBeInTheDocument();
    expect(screen.getByAltText(dual.label)).toBeInTheDocument();
  });

  it("keeps the asset index from an older cache without inferring favorites", async () => {
    window.localStorage.setItem(cacheKey, JSON.stringify({ emotes: library.emotes, collections: library.collections }));
    vi.resetModules();
    const { useEmoteStore: rehydrated } = await import("@/store/emote-store");
    expect(rehydrated.getState().favoriteEmotes).toEqual([]);
    expect(rehydrated.getState().customSrcMap[packOnly.id]).toBe(packOnly.src);
    expect(rehydrated.getState().collections[0].items).toEqual([packOnly, dual]);
  });
});
