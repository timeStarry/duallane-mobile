import { useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, Plus, Settings2, Share2, Sparkles } from "lucide-react";
import { mobileApi, type CustomEmoteDTO } from "@/shared/api";
import { getBuiltInEmote, resolveAssetUrl, resolveLibraryStickerSrc, visibleEmotePacks, type EmotePack } from "@/shared/emotes";
import { useEmoteStore } from "@/store/emote-store";
import { useNavStore } from "@/store/nav-store";
import { useWorkspaceStore } from "@/store/workspace-store";

const RECENT_EMOJIS_KEY = "duallane:mobile:recent-emojis:v1";
const MAX_RECENT_EMOJIS = 8;

function loadRecentEmojis(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(RECENT_EMOJIS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((x) => String(x || "").trim())
      .filter(Boolean)
      .slice(0, MAX_RECENT_EMOJIS);
  } catch {
    return [];
  }
}

function saveRecentEmojis(list: string[]) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(RECENT_EMOJIS_KEY, JSON.stringify(list.slice(0, MAX_RECENT_EMOJIS)));
  } catch {
    // ignore storage errors
  }
}

function EmojiGrid({ pack, loadRecent, updateRecent, onInsert }: {
  pack: EmotePack;
  loadRecent: () => string[];
  updateRecent: (list: string[]) => void;
  onInsert: (token: string) => void;
}) {
  // Record every pick, but keep both rows stationary until the next visit.
  const [visibleRecent] = useState(loadRecent);
  const latest = useRef(visibleRecent);
  const pick = (value: string) => {
    const emoji = value.trim();
    if (!emoji) return;
    latest.current = [emoji, ...latest.current.filter((item) => item !== emoji)].slice(0, MAX_RECENT_EMOJIS);
    updateRecent(latest.current);
    onInsert(emoji);
  };
  const button = (value: string, key: string) => (
    <button key={key} type="button" onClick={() => pick(value)}
      className="flex h-11 min-w-11 shrink-0 items-center justify-center rounded-xl text-[22px] active:bg-[var(--dl-card)]">
      {value}
    </button>
  );
  return (
    <>
      {visibleRecent.length > 0 && (
        <div data-testid="recent-emojis-section" className="mb-2 border-b border-[var(--dl-border)] pb-1">
          <div className="px-1 text-xs text-[var(--dl-text-muted)]">最近使用</div>
          <div className="flex gap-1 overflow-x-auto overscroll-x-contain no-scrollbar">
            {visibleRecent.map((emoji) => button(emoji, emoji))}
          </div>
        </div>
      )}
      {visibleRecent.length > 0 && <div className="px-1 text-xs text-[var(--dl-text-muted)]">全部表情</div>}
      <div className="grid grid-cols-[repeat(auto-fill,minmax(44px,1fr))] gap-1">
        {pack.items.map((item) => button(item.value || item.token, item.id))}
      </div>
    </>
  );
}

interface PickerProps {
  conversationId?: string;
  onInsertToken: (token: string) => void;
  onSendBuiltInSticker: (token: string) => void;
}

export function StickerDrawer({ open, ...props }: PickerProps & { open: boolean }) {
  const [selectedTabId, setSelectedTabId] = useState<string>();
  const [privateRecent, setPrivateRecent] = useState<string[]>([]);
  if (!open) return null;
  return (
    <OpenStickerDrawer
      {...props}
      selectedTabId={selectedTabId}
      setSelectedTabId={setSelectedTabId}
      privateRecent={privateRecent}
      setPrivateRecent={setPrivateRecent}
    />
  );
}

function OpenStickerDrawer({
  conversationId, onInsertToken, onSendBuiltInSticker,
  selectedTabId, setSelectedTabId, privateRecent, setPrivateRecent,
}: PickerProps & {
  selectedTabId?: string;
  setSelectedTabId: (id: string) => void;
  privateRecent: string[];
  setPrivateRecent: (list: string[]) => void;
}) {
  const workspace = useEmoteStore((state) => conversationId ? state : null);
  const favoriteEmotes = workspace?.favoriteEmotes || [];
  const updateUserPreferences = useWorkspaceStore((s) => s.updateUserPreferences);
  const sendCustomSticker = useWorkspaceStore((s) => s.sendCustomSticker);
  const sendStickerPackShare = useWorkspaceStore((s) => s.sendStickerPackShare);
  const setStickerStudioOpen = useNavStore((s) => s.setStickerStudioOpen);
  const showToast = useNavStore((s) => s.showToast);

  // Private rooms expose only built-in packs and keep usage in memory.
  const tabs = workspace ? workspace.getOrderedTabs() : visibleEmotePacks.map((pack) => ({
    id: pack.id, label: pack.label, kind: "builtin" as const, packId: pack.id,
  }));
  // Resolve the default once per opening so a late library refresh cannot switch packs mid-tap.
  const [openingTabId] = useState(() => {
    const first = tabs[0];
    if (first?.kind === "favorites" && !favoriteEmotes.length &&
      !workspace?.tabOrder.includes(first.id) && tabs.some((tab) => tab.id === "emoji")) return "emoji";
    return first?.id;
  });
  const [reorderMode, setReorderMode] = useState(false);
  const stripRef = useRef<HTMLDivElement>(null);

  const activeTab = tabs.find((t) => t.id === selectedTabId) || tabs.find((t) => t.id === openingTabId) || tabs[0];
  const activeIdx = tabs.findIndex((t) => t.id === activeTab?.id);

  useLayoutEffect(() => {
    const strip = stripRef.current;
    const button = strip?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]');
    if (!strip || !button) return;
    const updateEdges = () => {
      const left = strip.scrollLeft > 1 ? 14 : 0;
      const right = strip.scrollWidth - strip.clientWidth - strip.scrollLeft > 1 ? 14 : 0;
      strip.style.maskImage = left || right
        ? `linear-gradient(to right, transparent, black ${left}px, black calc(100% - ${right}px), transparent)`
        : "none";
    };
    // Only scroll the strip. scrollIntoView also moves the chat and keyboard viewport.
    const reveal = () => {
      const bounds = strip.getBoundingClientRect();
      const item = button.getBoundingClientRect();
      if (item.left < bounds.left + 14) strip.scrollLeft += item.left - bounds.left - 14;
      else if (item.right > bounds.right - 14) strip.scrollLeft += item.right - bounds.right + 14;
      updateEdges();
    };
    reveal();
    strip.addEventListener("scroll", updateEdges, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(reveal);
    observer?.observe(strip);
    return () => {
      observer?.disconnect();
      strip.removeEventListener("scroll", updateEdges);
    };
  }, [activeTab?.id, activeIdx, tabs.length]);

  const handleMove = (dir: "left" | "right") => {
    if (!activeTab || !workspace) return;
    const nextOrder = workspace.moveTab(activeTab.id, dir);
    void updateUserPreferences({ emoteTabOrder: nextOrder });
  };

  const handleSendStickerItem = (em: CustomEmoteDTO) => {
    if (em.kind === "builtin" || em.sourceType === "builtin") {
      const builtIn = em.emoteKey ? getBuiltInEmote(em.emoteKey) : undefined;
      if (builtIn?.kind === "image") {
        onSendBuiltInSticker(builtIn.token);
      } else {
        showToast("这枚贴纸当前不可用", "warning");
      }
      return;
    }
    if (conversationId) {
      void sendCustomSticker(conversationId, em.id);
    }
  };

  const handleShareCollection = async (collectionId: string) => {
    if (!conversationId) return;
    const epoch = useWorkspaceStore.getState().sessionEpoch;
    try {
      const res = await mobileApi.createEmoteCollectionShare(collectionId);
      if (useWorkspaceStore.getState().sessionEpoch !== epoch || useNavStore.getState().activeChatId !== conversationId) return;
      if (!await sendStickerPackShare(conversationId, res.share)) return;
      showToast("已发送表情包卡片到当前会话", "success");
    } catch {
      if (useWorkspaceStore.getState().sessionEpoch !== epoch) return;
      showToast("生成表情包分享卡片失败", "warning");
    }
  };

  return (
    <div className="flex h-[268px] max-h-[50dvh] min-w-0 shrink-0 select-none flex-col border-t border-[var(--dl-border)] bg-[var(--dl-surface)]">
      {/* Reorderable Tab Strip */}
      <div className="flex min-w-0 shrink-0 items-center gap-1 border-b border-[var(--dl-border)] px-2">
        <div ref={stripRef} role="group" aria-label="表情分类"
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto overscroll-x-contain no-scrollbar">
          {tabs.map((tab) => {
            const active = tab.id === activeTab?.id;
            return (
              <button
                key={tab.id}
                type="button"
                aria-pressed={active}
                title={tab.label}
                onClick={() => setSelectedTabId(tab.id)}
                className="flex h-11 min-w-11 max-w-[min(132px,90%)] shrink-0 items-center rounded-full text-[13px] font-medium"
              >
                <span className={`w-full truncate rounded-full px-3 py-1.5 leading-5 ${
                  active ? "bg-[var(--dl-accent)] text-on-accent" : "text-[var(--dl-text-muted)]"
                }`}>
                  {tab.label}
                </span>
              </button>
            );
          })}
        </div>

        {conversationId && <div className="flex shrink-0 items-center border-l border-[var(--dl-border)]">
          <button
            type="button"
            onClick={() => setReorderMode((v) => !v)}
            aria-label="调整表情栏顺序"
            aria-pressed={reorderMode}
            className={`flex size-11 items-center justify-center rounded-full ${
              reorderMode
                ? "bg-[var(--dl-accent-soft)] text-[var(--dl-accent)]"
                : "text-[var(--dl-text-muted)]"
            }`}
          >
            <Settings2 size={18} />
          </button>
          <button
            type="button"
            onClick={() => setStickerStudioOpen(true)}
            className="flex h-11 min-w-11 items-center justify-center gap-1 px-1 text-xs font-semibold text-[var(--dl-accent)]"
          >
            <Sparkles size={15} />
            <span>工坊</span>
          </button>
        </div>}
      </div>

      {/* Optional Tab Reorder Controls */}
      {conversationId && reorderMode && activeTab && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--dl-border)] bg-[var(--dl-card)] px-3 text-xs">
          <span className="min-w-0 truncate text-[var(--dl-text-muted)]">
            移动「<strong className="text-[var(--dl-text)]">{activeTab.label}</strong>」
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={activeIdx <= 0}
              onClick={() => handleMove("left")}
              className="flex h-11 min-w-11 items-center gap-1 px-2 text-accent disabled:opacity-40"
            >
              <ArrowLeft size={12} /> 左移
            </button>
            <button
              type="button"
              disabled={activeIdx >= tabs.length - 1}
              onClick={() => handleMove("right")}
              className="flex h-11 min-w-11 items-center gap-1 px-2 text-accent disabled:opacity-40"
            >
              右移 <ArrowRight size={12} />
            </button>
          </div>
        </div>
      )}

      {/* Sticker / Emoji Grid */}
      <div key={activeTab?.id} role="region" aria-label="表情列表"
        className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain p-2.5">
        {activeTab?.kind === "favorites" && (
          <div>
            <div className="grid grid-cols-[repeat(auto-fill,minmax(64px,1fr))] gap-2">
              {conversationId && (
                <button
                  type="button"
                  onClick={() => setStickerStudioOpen(true)}
                  className="aspect-square rounded-2xl border border-dashed border-[var(--dl-border)] flex flex-col items-center justify-center gap-1 text-[var(--dl-text-muted)] active:bg-[var(--dl-card)]"
                >
                  <Plus size={20} />
                  <span className="text-xs">添加</span>
                </button>
              )}
              {favoriteEmotes.map((em) => (
                <button
                  key={em.id}
                  type="button"
                  onClick={() => handleSendStickerItem(em)}
                  className="aspect-square min-w-0 rounded-2xl p-1.5 flex items-center justify-center active:bg-[var(--dl-card)] active:scale-95 transition"
                >
                  <img
                    src={resolveLibraryStickerSrc(em)}
                    alt={em.label}
                    className="w-full h-full object-contain"
                  />
                </button>
              ))}
            </div>
            {favoriteEmotes.length === 0 && (
              <p className="text-center text-[12px] text-[var(--dl-text-muted)] mt-6">
                长按聊天中的图片或贴纸即可一键收藏到这里
              </p>
            )}
          </div>
        )}

        {activeTab?.kind === "collection" && activeTab.collection && (
          <div>
            <div className="flex items-center justify-between gap-2 mb-2 px-1">
              <span className="flex min-w-0 items-center gap-1 text-xs font-medium text-[var(--dl-text-muted)]">
                <span className="min-w-0 truncate">{activeTab.collection.name}</span>
                <span className="shrink-0">· {activeTab.collection.items?.length || 0} 枚</span>
              </span>
              {conversationId && (
                <button
                  type="button"
                  onClick={() => void handleShareCollection(activeTab.collection!.id)}
                  className="flex h-11 shrink-0 items-center gap-1 rounded-lg px-2.5 text-xs font-medium text-accent"
                >
                  <Share2 size={12} /> 分享到聊天
                </button>
              )}
            </div>
            <div className="grid grid-cols-[repeat(auto-fill,minmax(64px,1fr))] gap-2">
              {(activeTab.collection.items || []).map((em) => (
                <button
                  key={em.id}
                  type="button"
                  onClick={() => handleSendStickerItem(em)}
                  className="aspect-square min-w-0 rounded-2xl p-1.5 flex items-center justify-center active:bg-[var(--dl-card)] active:scale-95 transition"
                >
                  <img
                    src={resolveLibraryStickerSrc(em)}
                    alt={em.label}
                    className="w-full h-full object-contain"
                  />
                </button>
              ))}
            </div>
          </div>
        )}

        {activeTab?.kind === "builtin" && (() => {
          const pack = visibleEmotePacks.find((p) => p.id === activeTab.packId);
          if (!pack) return null;
          if (pack.kind === "unicode") {
            return (
              <EmojiGrid
                key={conversationId}
                pack={pack}
                loadRecent={conversationId ? loadRecentEmojis : () => privateRecent}
                updateRecent={conversationId ? saveRecentEmojis : setPrivateRecent}
                onInsert={onInsertToken}
              />
            );
          }
          return (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(64px,1fr))] gap-2">
              {pack.items.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onSendBuiltInSticker(item.token)}
                  className="min-h-[76px] min-w-0 rounded-2xl p-1 flex flex-col items-center justify-center gap-1 active:bg-[var(--dl-card)] active:scale-95 transition"
                >
                  <img
                    src={resolveAssetUrl(item.src)}
                    alt={item.label}
                    className="w-11 h-11 object-contain"
                  />
                  <span className="max-w-full truncate text-xs text-[var(--dl-text-muted)]">
                    {item.label}
                  </span>
                </button>
              ))}
            </div>
          );
        })()}
      </div>
    </div>
  );
}
