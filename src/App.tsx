import React, { useEffect, useMemo, useRef, useState } from "react";
import { MessageCircle, User, Users } from "lucide-react";
import { AnnouncementModal } from "./components/AnnouncementModal";
import { PrivateRoomExitActions } from "./components/PrivateRoomExitActions";
import { BottomSheet } from "./components/BottomSheet";
import { BrandLogo } from "./components/BrandLogo";
import { RequiredNativeUpdate } from "./components/RequiredNativeUpdate";
import { nativeBridge } from "./native/bridge";
import { ChatsTab } from "./screens/ChatsTab";
import { EntryScreen } from "./screens/EntryScreen";
import { useUpdateStore } from "./shared/updater";
import { useNavStore, type MobileTabId } from "./store/nav-store";
import { computeTotalBadgeUnread, useWorkspaceStore } from "./store/workspace-store";

import { ScreenBoundary } from "./components/ScreenBoundary";
import {
  ChatRoomScreen, ContactsTab, CreateAndForwardSheets, DirectTab, ExternalLinkGuardSheet, MeTab,
  MediaLightbox, MemberProfileSheet, SearchScreen, StickerAndBotSheets, ThreadAndDetailSheets,
} from "./screens/deferred";

function ConversationPanels() {
  const open = useNavStore((s) => Boolean(s.threadRootId || s.chatDetailOpen));
  // Once opened, the session owns the thread drafts until sign-out.
  const [visited, setVisited] = useState(open);
  if (open && !visited) setVisited(true);
  if (!open && !visited) return null;
  return <ScreenBoundary visible={open}><ThreadAndDetailSheets /></ScreenBoundary>;
}

function SharedOverlays() {
  const accept = useNavStore((s) => s.pendingDirectInvite);
  const decline = () => useNavStore.getState().setPendingDirectInvite(null);
  const preview = useNavStore((s) => Boolean(s.lightboxMedia));
  const profile = useNavStore((s) => Boolean(s.profileSheetUserId));
  const externalLink = useNavStore((s) => Boolean(s.pendingExternalUrl));
  return (
    <>
      {profile && <ScreenBoundary><MemberProfileSheet /></ScreenBoundary>}
      {preview && <ScreenBoundary><MediaLightbox /></ScreenBoundary>}
      {externalLink && <ScreenBoundary><ExternalLinkGuardSheet /></ScreenBoundary>}
      {accept && (
        <BottomSheet open title="离开当前直连，加入新房间？" onClose={decline}>
          <PrivateRoomExitActions confirmLabel="离开并加入" cancelLabel="留在当前房间"
            onCancel={decline} onConfirm={() => void accept()} />
        </BottomSheet>
      )}
    </>
  );
}

export function App() {
  const authStatus = useWorkspaceStore((s) => s.authStatus);
  const sessionEpoch = useWorkspaceStore((s) => s.sessionEpoch);
  const conversations = useWorkspaceStore((s) => s.conversations);
  const p2pRoom = useWorkspaceStore((s) => s.p2pRoom);
  const bootstrapWorkspace = useWorkspaceStore((s) => s.bootstrapWorkspace);
  const handleDeepLink = useWorkspaceStore((s) => s.handleDeepLink);

  const activeTab = useNavStore((s) => s.activeTab);
  const setActiveTab = useNavStore((s) => s.setActiveTab);
  const activeChatId = useNavStore((s) => s.activeChatId);
  const showSearch = useNavStore((s) => s.searchOpen);
  const showComposer = useNavStore((s) => Boolean(s.createChatMode || s.forwardingMessageIds?.length));
  const showTools = useNavStore((s) => Boolean(s.stickerStudioOpen || s.sharedPackId || s.botManageOpen || s.botSetupSessionId));
  const directOverlayOpen = useNavStore((s) => s.directOverlayOpen);
  const setDirectOverlayOpen = useNavStore((s) => s.setDirectOverlayOpen);
  const toast = useNavStore((s) => s.toast);
  const popBack = useNavStore((s) => s.popBack);
  const hasUpdate = useUpdateStore((s) => s.hasUpdate);
  const recommendedMode = useUpdateStore((s) => s.recommendedMode);
  const requiredNativeUpdate = useUpdateStore((s) => s.requiredNativeUpdate);
  const [nativePolicyReady, setNativePolicyReady] = useState(() => !nativeBridge.isNativeAndroid());
  const wasRequired = useRef(false);

  useEffect(() => {
    if (wasRequired.current && !requiredNativeUpdate) void bootstrapWorkspace();
    wasRequired.current = requiredNativeUpdate;
  }, [requiredNativeUpdate, bootstrapWorkspace]);

  useEffect(() => {
    let cancelled = false;
    nativeBridge.markBundleHealthy();
    if (nativeBridge.isNativeAndroid()) {
      void useUpdateStore.getState().checkForUpdates(true).finally(() => {
        if (cancelled) return;
        setNativePolicyReady(true);
        if (!useUpdateStore.getState().requiredNativeUpdate) void bootstrapWorkspace();
      });
    } else {
      void bootstrapWorkspace();
    }
    return () => { cancelled = true; };
  }, [bootstrapWorkspace]);

  // Auto-check & auto-apply OTA hot-updates when returning to foreground (throttled to 45s)
  useEffect(() => {
    let lastCheckMs = 0;
    const triggerSilentUpdateCheck = () => {
      const now = Date.now();
      if (!useUpdateStore.getState().requiredNativeUpdate && now - lastCheckMs < 45_000) return;
      lastCheckMs = now;
      void useUpdateStore.getState().checkForUpdates(true);
    };
    const offResume = nativeBridge.onAppResumed(triggerSilentUpdateCheck);
    return () => offResume();
  }, []);

  useEffect(() => {
    nativeBridge.setBackPressHandler(() => requiredNativeUpdate || popBack());
    return () => nativeBridge.setBackPressHandler(null);
  }, [popBack, requiredNativeUpdate]);

  useEffect(() => {
    const off = nativeBridge.onDeepLink((url) => {
      void handleDeepLink(url);
    });
    if (typeof window !== "undefined" && (window.location.search || window.location.hash)) {
      void handleDeepLink(window.location.href);
    }
    return off;
  }, [handleDeepLink]);

  const totalUnread = useMemo(
    () => computeTotalBadgeUnread(conversations),
    [conversations]
  );

  const renderToast = () => {
    if (!toast) return null;
    const toneCls =
      toast.tone === "success"
        ? "bg-emerald-600 text-white"
        : toast.tone === "danger"
        ? "bg-rose-600 text-white"
        : toast.tone === "warning"
        ? "bg-amber-600 text-white"
        : "bg-slate-900/90 dark:bg-slate-100/95 text-white dark:text-slate-900";
    return (
      <div role={toast.tone === "danger" ? "alert" : "status"} className="fixed top-[calc(var(--safe-top)+12px)] left-1/2 -translate-x-1/2 z-[70] w-max max-w-[90vw] text-[13px] font-medium pointer-events-none">
        <span className={`px-3.5 py-2 rounded-xl inline-block break-words shadow-md ${toneCls}`}>
          {toast.message}
        </span>
      </div>
    );
  };

  if (requiredNativeUpdate) return <RequiredNativeUpdate />;

  if (authStatus === "checking" || !nativePolicyReady) {
    return (
      <div className="h-full w-full flex flex-col items-center justify-center bg-[var(--dl-bg)] gap-3">
        <BrandLogo size={56} withTile />
        <span className="text-[13px] text-[var(--dl-text-muted)]">正在载入 DualLane…</span>
      </div>
    );
  }

  if (authStatus === "unauthenticated") {
    return (
      <>
        <EntryScreen />
        <SharedOverlays />
        {renderToast()}
      </>
    );
  }

  const tabs: Array<{
    id: MobileTabId;
    label: string;
    icon: React.ComponentType<{ size?: number; className?: string }>;
    badge?: number | "dot";
  }> = [
    {
      id: "chats",
      label: "消息",
      icon: MessageCircle,
      badge: totalUnread > 0 ? totalUnread : undefined,
    },
    {
      id: "contacts",
      label: "通讯录",
      icon: Users,
    },
    {
      id: "me",
      label: "我",
      icon: User,
      badge: (hasUpdate && recommendedMode === "apk") || Boolean(p2pRoom) ? "dot" : undefined,
    },
  ];

  return (
    <div key={sessionEpoch} className="h-full w-full flex flex-col bg-[var(--dl-bg)] overflow-hidden">
      {/* Main Tab Viewport */}
      {!activeChatId && (
        <main className="relative flex-1 min-h-0 overflow-hidden">
          {activeTab === "chats" && <ChatsTab />}
          {activeTab === "contacts" && <ScreenBoundary><ContactsTab /></ScreenBoundary>}
          {activeTab === "me" && <ScreenBoundary><MeTab /></ScreenBoundary>}
        </main>
      )}

      {/* Bottom Tab Navigation (Hidden when inside full-screen ChatRoom or Direct Overlay) */}
      {!activeChatId && !directOverlayOpen && (
        <nav
          aria-label="主导航栏"
          className="bg-[var(--dl-surface)] dl-glass border-t border-[var(--dl-border)] pb-[var(--safe-bottom)] shrink-0 z-20"
        >
          <div className="h-14 grid grid-cols-3">
            {tabs.map((tab) => {
              const Icon = tab.icon;
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  className={`relative flex flex-col items-center justify-center gap-0.5 transition ${
                    active ? "text-[var(--dl-accent)]" : "text-[var(--dl-text-muted)]"
                  }`}
                >
                  <div className="relative">
                    <Icon size={21} />
                    {typeof tab.badge === "number" && (
                      <span className="absolute -top-1.5 -right-2.5 px-1 min-w-[16px] h-4 rounded-full bg-accent text-on-accent text-[10px] font-bold flex items-center justify-center">
                        {tab.badge > 99 ? "99+" : tab.badge}
                      </span>
                    )}
                    {tab.badge === "dot" && (
                      <span className="absolute -top-0.5 -right-1 w-2 h-2 rounded-full bg-amber-500" />
                    )}
                  </div>
                  <span className="text-[11px] font-medium">{tab.label}</span>
                </button>
              );
            })}
          </div>
        </nav>
      )}

      {/* Full-Screen 1-on-1 Encrypted Direct Overlay */}
      {directOverlayOpen && (
        <div className="fixed inset-0 z-30 bg-[var(--dl-bg)]">
          <ScreenBoundary><DirectTab onClose={() => setDirectOverlayOpen(false)} /></ScreenBoundary>
        </div>
      )}

      {/* Full-Screen Chat Room Stack */}
      {activeChatId && (
        <ScreenBoundary key={activeChatId}>
          <ChatRoomScreen conversationId={activeChatId} />
        </ScreenBoundary>
      )}

      {/* Global Search Screen */}
      {showSearch && <ScreenBoundary><SearchScreen /></ScreenBoundary>}

      {/* Sheets & Modals */}
      {showComposer && <ScreenBoundary><CreateAndForwardSheets /></ScreenBoundary>}
      <ConversationPanels />
      {showTools && <ScreenBoundary><StickerAndBotSheets /></ScreenBoundary>}
      <AnnouncementModal />
      <SharedOverlays />
      {renderToast()}
    </div>
  );
}
