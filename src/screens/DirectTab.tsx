import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ArrowDown, ArrowLeft, Copy, Ellipsis, Fingerprint, Image as ImageIcon,
  Link2, Lock, LogOut, Paperclip, Plus, Search, Send, Share2, ShieldAlert, Smile,
} from "lucide-react";
import { PrivateRoomExitActions } from "@/components/PrivateRoomExitActions";
import { BottomSheet } from "@/components/BottomSheet";
import { StickerDrawer } from "@/components/StickerDrawer";
import { nativeBridge } from "@/native/bridge";
import { parseP2PInviteInput, type P2PRoomSession } from "@/shared/p2p-crypto";
import { useComposerSelection } from "@/shared/use-composer-selection";
import { useMessageViewport } from "@/shared/use-message-viewport";
import { useNavStore } from "@/store/nav-store";
import { useWorkspaceStore } from "@/store/workspace-store";
import { DirectMessage } from "./DirectMessage";
import { DirectSearch } from "./DirectSearch";

const statusText = {
  idle: "尚未连接",
  connecting: "正在连接",
  waiting_peer: "等待对方加入",
  peer_connected: "对方已连接",
  room_not_found: "房间已失效",
  room_full: "房间已满",
  disconnected: "连接已断开",
  error: "连接异常",
};

export function DirectTab({ guestMode = false, onExitGuest, onClose }: {
  guestMode?: boolean;
  onExitGuest?: () => void;
  onClose?: () => void;
}) {
  const room = useWorkspaceStore((s) => s.p2pRoom);
  const epoch = useWorkspaceStore((s) => s.p2pEpoch);
  const back = onClose || (guestMode ? onExitGuest : undefined);

  return (
    <div className={"flex h-full min-w-0 flex-col bg-bg text-text " +
      (guestMode ? "pb-[var(--ime-height)]" : "pt-safe pb-ime-safe")}>
      {room
        ? <DirectRoom key={epoch} room={room} epoch={epoch} back={back} />
        : <DirectLobby back={back} />}
    </div>
  );
}

function DirectLobby({ back }: { back?: () => void }) {
  const [joinInput, setJoinInput] = useState("");
  const [busy, setBusy] = useState<"create" | "join" | null>(null);
  const showToast = useNavStore((s) => s.showToast);
  const enter = async (action: "create" | "join") => {
    if (busy) return;
    const invite = action === "join" ? parseP2PInviteInput(joinInput) : null;
    if (action === "join" && !invite) {
      showToast("请粘贴带有密钥的完整直连邀请链接", "warning");
      return;
    }
    setBusy(action);
    const state = useWorkspaceStore.getState();
    const operation = invite ? state.joinP2PRoom(invite.roomId, invite.keyStr) : state.createP2PRoom();
    const epoch = useWorkspaceStore.getState().p2pEpoch;
    try {
      await operation;
    } catch {
      if (useWorkspaceStore.getState().p2pEpoch !== epoch) return;
      showToast(invite ? "无法加入，请检查邀请链接是否完整" : "创建失败，请检查网络后重试", "danger");
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <header className="flex h-14 shrink-0 items-center gap-2 border-b border-line bg-surface px-3">
        {back && <button type="button" className="dl-search-tool" onClick={back} aria-label="返回"><ArrowLeft size={21} /></button>}
        <h1 className="text-[17px] font-semibold">一对一直连</h1>
      </header>
      <div className="mx-auto w-full max-w-md flex-1 overflow-y-auto px-5 py-6">
        <div className="flex size-12 items-center justify-center rounded-2xl bg-direct-soft text-direct"><Lock size={23} /></div>
        <h2 className="mt-4 text-xl font-semibold">端到端加密对话</h2>
        <p className="mt-2 text-sm leading-relaxed text-muted">
          直连消息和文件只在双方设备的内存中保留。离开后，此设备的记录将清空，已另存的文件不受影响。
        </p>
        <p className="mt-2 text-[13px] text-muted">支持文字、内置表情和单个不超过 8 MiB 的图片或文件。</p>
        <button type="button" disabled={!!busy} onClick={() => void enter("create")}
          className="mt-5 flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-direct text-[15px] font-semibold text-on-direct disabled:opacity-50">
          <Plus size={19} />{busy === "create" ? "正在创建…" : "新建一对一直连房间"}
        </button>
        <form className="mt-7 space-y-3 border-t border-line pt-6" onSubmit={(e) => { e.preventDefault(); void enter("join"); }}>
          <label htmlFor="direct-invite" className="flex items-center gap-2 text-sm font-medium">
            <Link2 className="text-direct" size={17} />通过邀请链接加入
          </label>
          <input id="direct-invite" type="text" value={joinInput} autoComplete="off" autoCorrect="off" spellCheck={false}
            onChange={(e) => setJoinInput(e.target.value)} placeholder="粘贴完整直连邀请链接"
            className="min-h-12 w-full rounded-xl border border-line bg-surface px-3 text-sm outline-none focus:border-direct" />
          <button type="submit" disabled={!!busy || !joinInput.trim()}
            className="min-h-11 w-full rounded-xl border border-line bg-surface text-sm font-semibold text-direct disabled:opacity-50">
            {busy === "join" ? "正在加入…" : "加入直连房间"}
          </button>
        </form>
      </div>
    </>
  );
}

function Invitation({ url }: { url: string }) {
  const copy = async () => {
    try {
      if (nativeBridge.isNativeAndroid()) nativeBridge.copyText(url);
      else await navigator.clipboard.writeText(url);
      useNavStore.getState().showToast("邀请链接已复制，请只发给信任的人", "success");
    } catch {
      useNavStore.getState().showToast("无法复制，请检查剪贴板权限", "warning");
    }
  };
  return (
    <>
      <p className="text-[13px] leading-relaxed text-muted">邀请链接包含房间密钥，请只发给信任的人。</p>
      <div className="flex gap-2">
        <button type="button" className="flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-xl bg-soft text-sm font-medium"
          onClick={() => void copy()}><Copy size={16} />复制链接</button>
        {(nativeBridge.isNativeAndroid() || !!navigator.share) &&
          <button type="button" className="flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-xl bg-direct text-sm font-semibold text-on-direct"
            onClick={() => nativeBridge.shareText("DualLane 加密直连邀请", url)}><Share2 size={16} />系统分享</button>}
      </div>
    </>
  );
}

function DirectRoom({ room, epoch, back }: { room: P2PRoomSession; epoch: number; back?: () => void }) {
  const messages = useWorkspaceStore((s) => s.p2pMessages);
  const leave = useWorkspaceStore((s) => s.leaveP2PRoom);
  const panel = useNavStore((s) => s.directPanel);
  const setPanel = useNavStore((s) => s.setDirectPanel);
  const list = useRef<HTMLDivElement>(null);
  const [atBottom, setAtBottom] = useState(true);
  const [target, setTarget] = useState<string | null>(null);
  const connected = room.status === "peer_connected";
  const lastId = messages.at(-1)?.id;
  const readOffset = useWorkspaceStore((s) => s.getP2PReadingOffset);
  const saveOffset = useWorkspaceStore((s) => s.setP2PReadingOffset);

  const measurePosition = useCallback((el: HTMLDivElement) => {
    if (!el.clientHeight) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 52;
    saveOffset(epoch, near ? null : Math.max(0, el.scrollTop));
    setAtBottom(near);
  }, [epoch, saveOffset]);

  const toBottom = useCallback(() => {
    if (list.current) list.current.scrollTop = list.current.scrollHeight;
    saveOffset(epoch, null);
    setAtBottom(true);
  }, [epoch, saveOffset]);

  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    const top = readOffset(epoch);
    if (top === null) {
      toBottom();
    } else {
      el.scrollTop = top;
      setAtBottom(false);
    }
  }, [epoch, lastId, readOffset, toBottom]);

  const followsLatest = useCallback(() => readOffset(epoch) === null, [epoch, readOffset]);
  const { isLayoutScroll, rememberPosition } = useMessageViewport(list, followsLatest);

  const searching = panel === "search";
  useEffect(() => {
    if (target === null || searching) return;
    const row = Array.from(list.current?.children || [])
      .find((el): el is HTMLElement => el instanceof HTMLElement && el.dataset.messageId === target);
    if (!row) return;
    row.focus({ preventScroll: true });
    row.scrollIntoView({ block: "center", behavior: "instant" });
    if (list.current) {
      rememberPosition(list.current.scrollTop);
      measurePosition(list.current);
    }
    const timer = window.setTimeout(() => setTarget(null), 2200);
    return () => window.clearTimeout(timer);
  }, [target, searching, measurePosition, rememberPosition]);

  return (
    <>
      <header className="flex h-14 shrink-0 items-center gap-1 border-b border-line bg-surface px-2">
        {back && <button type="button" aria-label="收起直连房间" className="dl-search-tool" onClick={back}><ArrowLeft size={21} /></button>}
        <Lock size={18} className="mx-1 shrink-0 text-direct" />
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-[15px] font-semibold">直连 #{room.roomId.slice(0, 8)}</h1>
          <p role="status" className="flex items-center gap-1.5 text-xs text-muted">
            <span className={"size-1.5 shrink-0 rounded-full " + (connected ? "bg-success" : "bg-direct")} />
            <span className="truncate">{statusText[room.status]}</span>
          </p>
        </div>
        <button type="button" className="dl-search-tool" aria-label="查找直连消息" onClick={() => setPanel("search")}><Search size={20} /></button>
        <button type="button" className="dl-search-tool" aria-label="直连详情" onClick={() => setPanel("details")}><Ellipsis size={22} /></button>
      </header>
      {room.keyMismatchWarning && (
        <p role="alert" className="flex shrink-0 items-center gap-2 bg-danger-soft px-4 py-2 text-[13px] text-danger">
          <ShieldAlert className="shrink-0" size={16} />无法解密对方消息，请核对指纹和完整邀请链接。
        </p>
      )}
      {room.errorMessage && <p role="status" className="shrink-0 bg-warning-soft px-4 py-2 text-[13px] text-warning">{room.errorMessage}</p>}
      <div className="relative min-h-0 flex-1">
        <div ref={list} className="h-full space-y-3 overflow-y-auto overscroll-contain px-3 py-3 [overflow-anchor:none]"
          onClick={() => { if (panel === "stickers") setPanel(null); }}
          onLoadCapture={(e) => {
            if (readOffset(epoch) === null) e.currentTarget.scrollTop = e.currentTarget.scrollHeight;
          }}
          onScroll={(e) => { if (!isLayoutScroll(e.currentTarget)) measurePosition(e.currentTarget); }}>
          {!messages.length && !connected && !room.errorMessage && (
            <div className="mx-auto my-5 max-w-sm space-y-3 rounded-2xl border border-line bg-surface p-4 text-center">
              <h2 className="text-[15px] font-semibold">邀请对方加入直连</h2>
              <Invitation url={room.shareUrl} />
            </div>
          )}
          {!messages.length && connected && (
            <p className="mx-auto max-w-xs py-6 text-center text-[13px] leading-relaxed text-muted">
              对话已端到端加密。可以在直连详情中核对密钥指纹。
            </p>
          )}
          {messages.map((message) => <DirectMessage key={message.id} message={message} highlighted={target === message.id} roomEpoch={epoch} />)}
        </div>
        {!atBottom && <button type="button" aria-label="回到最新消息" onPointerDown={(e) => e.preventDefault()} onClick={toBottom}
          className="absolute right-3 bottom-3 flex size-11 items-center justify-center rounded-full border border-line bg-surface text-direct shadow-sm">
          <ArrowDown size={19} /></button>}
      </div>
      <DirectComposer connected={connected} epoch={epoch} />
      {panel === "search" && <DirectSearch messages={messages} onSelect={(id) => { setPanel(null); setTarget(id); }} />}
      <BottomSheet open={panel === "details" || panel === "leave"} title={panel === "leave" ? "离开直连房间？" : "直连详情"}
        onClose={() => setPanel(panel === "leave" ? "details" : null)}>
        {panel === "leave" ? (
          <PrivateRoomExitActions confirmLabel="离开并清空" onCancel={() => setPanel("details")} onConfirm={leave} />
        ) : (
          <div className="space-y-3 p-4">
            <p className="flex items-center gap-2 text-sm font-medium"><Fingerprint size={18} className="text-direct" />密钥指纹
              <code className="ml-auto select-text break-all text-direct">{room.keyFingerprint}</code>
            </p>
            <p className="text-[13px] leading-relaxed text-muted">请通过其他可信渠道和对方核对指纹。收起房间会保持连接，离开才会清空本机记录。</p>
            {!room.errorMessage && <Invitation url={room.shareUrl} />}
            <button type="button" className="flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-danger-soft text-sm font-medium text-danger"
              onClick={() => setPanel("leave")}><LogOut size={17} />离开直连房间</button>
          </div>
        )}
      </BottomSheet>
    </>
  );
}

function DirectComposer({ connected, epoch }: { connected: boolean; epoch: number }) {
  const draft = useWorkspaceStore((s) => s.p2pDraft);
  const setDraft = useWorkspaceStore((s) => s.setP2PDraft);
  const send = useWorkspaceStore((s) => s.sendP2PMessage);
  const pick = useWorkspaceStore((s) => s.pickP2PFile);
  const open = useNavStore((s) => s.directPanel === "stickers");
  const setPanel = useNavStore((s) => s.setDirectPanel);
  const composer = useRef<HTMLTextAreaElement>(null);
  const [attaching, setAttaching] = useState(false);
  const [composing, setComposing] = useState(false);
  const selection = useComposerSelection(composer, draft, epoch);
  const canSend = connected && !!draft.trim() && !composing;

  useLayoutEffect(() => {
    const el = composer.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 112) + "px";
  }, [draft]);

  const attach = async (mode: "file" | "image") => {
    if (!connected || attaching) return;
    setPanel(null);
    setAttaching(true);
    try {
      await pick(mode);
    } catch {
      if (epoch === useWorkspaceStore.getState().p2pEpoch) {
        useNavStore.getState().showToast("文件发送失败，请重新选择", "danger");
      }
    } finally {
      setAttaching(false);
    }
  };
  const submit = () => {
    if (!canSend) return;
    composer.current?.focus({ preventScroll: true });
    void send(draft);
  };
  return (
    <>
      <div className="shrink-0 border-t border-line bg-surface px-1.5 py-2">
        {!connected && <p className="px-3 pb-1.5 text-center text-xs text-muted">可以先写草稿，双方连接后再发送</p>}
        <div className="flex items-end gap-0.5">
          <button type="button" className="dl-search-tool text-muted disabled:opacity-40" aria-label="发送加密图片"
            disabled={!connected || attaching} onClick={() => void attach("image")}><ImageIcon size={21} /></button>
          <button type="button" className="dl-search-tool text-muted disabled:opacity-40" aria-label="发送加密文件"
            disabled={!connected || attaching} onClick={() => void attach("file")}><Paperclip size={20} /></button>
          <textarea ref={composer} rows={1} enterKeyHint="send" value={draft} aria-label="直连消息"
            autoComplete="off" autoCorrect="off" spellCheck={false}
            onFocus={() => { selection.reset(); setPanel(null); }}
            onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229 && !composing) {
                e.preventDefault();
                submit();
              }
            }}
            placeholder="直连消息"
            className="max-h-28 min-h-11 min-w-0 flex-1 resize-none rounded-2xl bg-soft px-3 py-2.5 text-[15px] leading-6 outline-none placeholder:text-muted focus:ring-1 focus:ring-direct" />
          <button type="button" className="dl-search-tool text-muted" aria-label="打开表情面板" aria-expanded={open}
            disabled={composing}
            onPointerDown={selection.remember}
            onClick={() => {
              if (!open) composer.current?.blur();
              setPanel(open ? null : "stickers");
            }}><Smile size={21} /></button>
          <button type="button" disabled={!canSend} onPointerDown={(e) => e.preventDefault()} onClick={submit}
            aria-label="发送直连消息"
            className="flex size-11 shrink-0 items-center justify-center rounded-full bg-direct text-on-direct disabled:opacity-40">
            <Send size={18} />
          </button>
        </div>
      </div>
      <StickerDrawer open={open && !composing} onInsertToken={(token) => setDraft(selection.insert(token))}
        onSendBuiltInSticker={(token) => {
          if (connected) void send(token);
          else setDraft(selection.insert(token));
          setPanel(null);
        }} />
    </>
  );
}
