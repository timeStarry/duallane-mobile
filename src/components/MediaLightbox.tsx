import React, { useLayoutEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Download, ImageOff, LocateFixed, RotateCcw, Star, X, ZoomIn } from "lucide-react";
import { nativeBridge } from "@/native/bridge";
import { resolveAssetUrl } from "@/shared/emotes";
import { useThemeStore } from "@/shared/theme-store";
import { canPreviewWorkspaceImage, isPendingMediaMessage, isStickerImageMimeType } from "@/shared/workspace-image";
import { useEmoteStore } from "@/store/emote-store";
import { sourceRecalled } from "@/store/message-recalls";
import { useNavStore, type LightboxMediaPayload } from "@/store/nav-store";
import { locateWorkspaceSource, saveWorkspaceFile } from "@/store/workspace-source";
import { useWorkspaceStore, type V1MessageAttachment } from "@/store/workspace-store";

type Point = { x: number; y: number };
type View = Point & { scale: number };
const initialView: View = { scale: 1, x: 0, y: 0 };

function measure(image: HTMLImageElement) {
  const stage = image.parentElement!;
  const rect = stage.getBoundingClientRect();
  return {
    center: { x: rect.left + stage.clientWidth / 2, y: rect.top + stage.clientHeight / 2 },
    width: stage.clientWidth, height: stage.clientHeight,
    imageWidth: image.clientWidth, imageHeight: image.clientHeight,
  };
}

type Frame = ReturnType<typeof measure>;

function constrain(view: View, frame: Frame): View {
  if (view.scale <= 1) return initialView;
  // Intrinsic proportions differ from the viewport. A letterboxed axis stays centered.
  const maxX = Math.max(0, Math.floor((frame.imageWidth * view.scale - frame.width) / 2));
  const maxY = Math.max(0, Math.floor((frame.imageHeight * view.scale - frame.height) / 2));
  const x = Math.max(-maxX, Math.min(maxX, view.x));
  const y = Math.max(-maxY, Math.min(maxY, view.y));
  return x === view.x && y === view.y ? view : { scale: view.scale, x, y };
}

function zoomAt(view: View, frame: Frame, scale: number, start: Point, end = start): View {
  // Keep the same point on the image underneath the fingers as their midpoint moves.
  const ratio = scale / view.scale;
  return constrain({
    scale,
    x: end.x - frame.center.x - (start.x - frame.center.x - view.x) * ratio,
    y: end.y - frame.center.y - (start.y - frame.center.y - view.y) * ratio,
  }, frame);
}

function touchPoints(touches: React.TouchList) {
  const [a, b] = [touches[0], touches[1]];
  return b ? {
    point: { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 },
    distance: Math.max(1, Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY)),
  } : { point: { x: a.clientX, y: a.clientY }, distance: 0 };
}

type Gesture = ReturnType<typeof touchPoints> & {
  view: View; frame: Frame; time: number; moved: boolean;
};

type Gallery = { items: V1MessageAttachment[]; index: number };

export function MediaLightbox() {
  const media = useNavStore((s) => s.lightboxMedia);
  const source = media?.source;
  // Missing rows are normal during pagination. Only explicit restrictions invalidate the preview.
  const rows = useWorkspaceStore((s) => source && s.conversations[source.conversationId]
    ? s.messagesByConv[source.conversationId] : undefined);
  const message = rows?.find((m) => m.id === source?.messageId && m.conversationId === source.conversationId);
  const rootId = source?.threadRootId || message?.threadRootId;
  const root = rootId ? rows?.find((m) => m.id === rootId && m.conversationId === source?.conversationId) : undefined;
  const recalled = useWorkspaceStore((s) => sourceRecalled(s.recalledMessageIds, source?.messageId, rootId));
  const unavailable = Boolean(recalled || message?.recalledAt || message?.hiddenByCurrentUser ||
    root?.recalledAt || root?.hiddenByCurrentUser || (message && isPendingMediaMessage(message)));
  useLayoutEffect(() => {
    if (!unavailable) return;
    const nav = useNavStore.getState();
    if (nav.lightboxMedia === media) nav.setLightboxMedia(null);
  }, [unavailable, media]);
  if (!media || unavailable) return null;
  const files = media.attachmentId ? message?.attachments : undefined;
  const items = files?.filter((file) => file.id && (!file.sourceMessageId || file.sourceMessageId === source?.messageId) &&
    canPreviewWorkspaceImage(file.mimeType, file.url)) ?? [];
  const index = items.findIndex((file) => file.id === media.attachmentId);
  const gallery = items.length > 1 && index >= 0 ? { items, index } : undefined;
  // The same sticker URL can belong to multiple messages. Never reuse the previous gesture or error.
  const identity = [source?.conversationId, source?.messageId ?? media.favoriteInput?.messageId, media.attachmentId, media.src].join(":");
  return <ImagePreview key={identity} media={media} gallery={gallery} />;
}

function ImagePreview({ media, gallery }: { media: LightboxMediaPayload; gallery?: Gallery }) {
  const setLightboxMedia = useNavStore((s) => s.setLightboxMedia);
  const showToast = useNavStore((s) => s.showToast);
  const favoriteFromMessage = useEmoteStore((s) => s.favoriteFromMessage);
  const reducedMotion = useThemeStore((s) => s.reducedMotion);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [favoriting, setFavoriting] = useState(false);
  const [view, setView] = useState(initialView);
  const [interacting, setInteracting] = useState(false);
  const dialog = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const tap = useRef<(Point & { time: number }) | null>(null);
  const lastTouch = useRef(-Infinity);
  const ready = status === "ready";
  const zoomed = view.scale > 1;
  const close = () => setLightboxMedia(null);

  const step = (direction: -1 | 1) => {
    if (!gallery || !media.source || useNavStore.getState().lightboxMedia !== media) return;
    const file = gallery.items[gallery.index + direction];
    if (!file) return;
    setLightboxMedia({
      source: media.source,
      title: file.fileName,
      attachmentId: file.id,
      src: resolveAssetUrl(file.url),
      downloadUrl: resolveAssetUrl(file.downloadUrl || file.url),
      favoriteInput: isStickerImageMimeType(file.mimeType)
        ? { messageId: media.source.messageId, attachmentId: file.id } : undefined,
    });
  };

  useLayoutEffect(() => {
    const prior = document.activeElement;
    const node = dialog.current;
    closeButton.current?.focus({ preventScroll: true });
    return () => {
      if (prior instanceof HTMLElement && prior.isConnected &&
          (node?.contains(document.activeElement) || document.activeElement === document.body)) {
        prior.focus({ preventScroll: true });
      }
    };
  }, []);

  useLayoutEffect(() => {
    const img = image.current;
    if (status === "error" && !dialog.current?.contains(document.activeElement)) {
      closeButton.current?.focus({ preventScroll: true });
    }
    if (!ready || !img) return;
    const resize = () => {
      if (!img.parentElement) return;
      const frame = measure(img);
      setView((value) => constrain(value, frame));
    };
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(resize) : null;
    observer?.observe(img.parentElement!);
    observer?.observe(img);
    window.addEventListener("resize", resize);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", resize);
    };
  }, [ready, status]);

  const resetGesture = () => {
    gesture.current = null;
    tap.current = null;
    setInteracting(false);
  };

  const toggleZoom = (point?: Point) => {
    if (!ready || !image.current) return;
    nativeBridge.haptic("selection");
    resetGesture();
    const frame = measure(image.current);
    setView(zoomed ? initialView : zoomAt(view, frame, 2.2, point ?? frame.center));
  };

  const handleFavorite = async () => {
    if (!media.favoriteInput || favoriting || !ready) return;
    setFavoriting(true);
    try {
      await favoriteFromMessage(media.favoriteInput);
      if (useNavStore.getState().lightboxMedia === media) showToast("已添加到收藏表情", "success");
    } catch {
      if (useNavStore.getState().lightboxMedia === media) showToast("收藏表情失败", "warning");
    } finally {
      setFavoriting(false);
    }
  };

  const startGesture = (touches: React.TouchList, continuing = false) => {
    if (!ready || !image.current || !touches.length) return;
    const moved = continuing || touches.length > 1;
    if (moved) tap.current = null;
    gesture.current = { ...touchPoints(touches), time: Date.now(), frame: measure(image.current), view, moved };
    setInteracting(moved || zoomed);
  };

  const handleTouchMove = (event: React.TouchEvent) => {
    const start = gesture.current;
    if (!start || !event.touches.length) return;
    const { point, distance } = touchPoints(event.touches);
    if (!!distance !== !!start.distance) return;
    if (Math.hypot(point.x - start.point.x, point.y - start.point.y) > 6) start.moved = true;
    if (!start.moved) return;
    const next = distance ? Math.max(1, Math.min(4.5, start.view.scale * distance / start.distance)) : start.view.scale;
    setView(zoomAt(start.view, start.frame, next, start.point, point));
  };

  const handleTouchEnd = (event: React.TouchEvent) => {
    const start = gesture.current;
    if (!start) return;
    if (event.touches.length) {
      startGesture(event.touches, true);
      return;
    }
    const now = Date.now();
    lastTouch.current = now;
    const prior = tap.current;
    resetGesture();
    if (start.moved || now - start.time > 330) {
      if (view.scale < 1.05) setView(initialView);
      return;
    }
    const { x, y } = start.point;
    if (prior && now - prior.time < 300 && Math.hypot(x - prior.x, y - prior.y) < 36) {
      toggleZoom(start.point);
    } else {
      tap.current = { x, y, time: now };
    }
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
    } else if (gallery && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      event.preventDefault();
      step(event.key === "ArrowLeft" ? -1 : 1);
    } else if (event.key === "Tab") {
      const controls = event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)");
      const first = controls[0];
      const last = controls[controls.length - 1];
      if (event.target === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    }
  };

  return (
    <div
      ref={dialog}
      role="dialog"
      aria-modal="true"
      aria-label={media.title || "图片预览"}
      data-testid="media-lightbox"
      className="fixed inset-0 z-50 bg-black flex flex-col pt-[var(--safe-top)] pb-[var(--safe-bottom)] select-none text-white"
      onKeyDown={handleKeyDown}
    >
      <div className="flex shrink-0 items-center justify-between gap-2 px-3 py-2 [@media(max-height:340px)]:py-0.5">
        <span className="min-w-0 flex-1 text-[14px] font-medium truncate" title={media.title}>
          {media.title || "图片预览"}
        </span>
        <div className="flex shrink-0 items-center gap-1.5">
          {ready && (
            <button
              type="button"
              onClick={() => toggleZoom()}
              aria-label={zoomed ? `还原缩放，当前 ${Math.round(view.scale * 100)}%` : "放大图片"}
              className="min-h-11 min-w-11 px-2 rounded-full bg-white/15 text-[12px] tabular-nums font-medium flex items-center justify-center gap-1 active:bg-white/25"
            >
              {zoomed ? <><RotateCcw size={13} /><span>{Math.round(view.scale * 100)}%</span></> : <ZoomIn size={17} />}
            </button>
          )}
          {ready && media.favoriteInput && (
            <button
              type="button"
              disabled={favoriting}
              onClick={() => void handleFavorite()}
              aria-label={favoriting ? "收藏中…" : "存为表情"}
              className="min-h-11 min-w-11 px-2 rounded-full bg-white/15 text-[12px] font-medium flex items-center justify-center gap-1 active:bg-white/25"
            >
              <Star size={14} />
              <span className="max-[440px]:hidden">{favoriting ? "收藏中…" : "存为表情"}</span>
            </button>
          )}
          {media.downloadUrl && (
            <button
              type="button"
              onClick={() => media.attachmentId
                ? void saveWorkspaceFile(media.attachmentId, media.title || "图片")
                : nativeBridge.openExternalUrl(media.downloadUrl!)}
              aria-label="原图下载"
              className="size-11 rounded-full bg-white/15 flex items-center justify-center active:bg-white/25"
            >
              <Download size={17} />
            </button>
          )}
          <button
            ref={closeButton}
            type="button"
            onClick={close}
            aria-label="关闭预览"
            className="size-11 rounded-full bg-white/15 flex items-center justify-center active:bg-white/25"
          >
            <X size={18} />
          </button>
        </div>
      </div>

      <div className="relative flex min-h-0 flex-1">
        {status === "error" ? (
          <div className="flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-4 py-2">
            <div className="my-auto flex flex-col items-center gap-3 text-sm">
              <ImageOff size={30} aria-hidden="true" className="text-white/60 [@media(max-height:300px)]:hidden" />
              <p role="alert">图片加载失败</p>
              <button type="button" className="flex min-h-11 min-w-11 items-center gap-2 rounded-full bg-white/15 px-5 font-medium active:bg-white/25"
                onClick={() => {
                  closeButton.current?.focus({ preventScroll: true });
                  setStatus("loading");
                }}>
                <RotateCcw size={16} />重新加载
              </button>
            </div>
          </div>
        ) : (
          <div
            onTouchStart={(event) => {
              if (event.target === image.current || event.touches.length > 1 || zoomed) startGesture(event.touches);
            }}
            onTouchMove={handleTouchMove}
            onTouchEnd={handleTouchEnd}
            onTouchCancel={resetGesture}
            onClick={(event) => {
              if (event.target === event.currentTarget && ready && !zoomed && Date.now() - lastTouch.current > 350) close();
            }}
            className="relative min-h-0 flex-1 flex items-center justify-center p-4 overflow-hidden touch-none [@media(max-height:340px)]:py-1"
          >
            {!ready && <span role="status" className="absolute text-sm text-white/80">正在加载图片…</span>}
            <img
              ref={image}
              src={media.src}
              alt={media.title || "预览"}
              draggable={false}
              data-zoom-scale={view.scale.toFixed(1)}
              onLoad={() => setStatus("ready")}
              onError={() => {
                resetGesture();
                setView(initialView);
                setStatus("error");
              }}
              onDoubleClick={(event) => {
                // WebView may synthesize a second dblclick after the touch sequence.
                if (Date.now() - lastTouch.current > 350) toggleZoom({ x: event.clientX, y: event.clientY });
              }}
              style={{
                transform: `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.scale})`,
                transition: interacting || reducedMotion ? "none" : "transform 200ms cubic-bezier(0.16, 1, 0.3, 1)",
              }}
              className={`max-w-full max-h-full object-contain rounded-lg ${ready ? "" : "invisible"}`}
            />
          </div>
        )}
      </div>
      {media.source && (
        <div role="group" aria-label="图片导航"
          className={`flex shrink-0 items-center gap-1 px-3 ${gallery ? "justify-between" : "justify-center"}`}>
          {gallery && (
            <div className="flex shrink-0 items-center gap-0.5">
              <button type="button" aria-label="上一张" aria-keyshortcuts="ArrowLeft" disabled={gallery.index === 0}
                onClick={() => step(-1)}
                className="grid size-11 place-items-center rounded-full bg-white/15 active:bg-white/25 disabled:opacity-35">
                <ChevronLeft size={22} />
              </button>
              <span className="min-w-10 text-center text-xs text-white/80 tabular-nums whitespace-nowrap" aria-live="polite">
                <span aria-hidden="true">{gallery.index + 1} / {gallery.items.length}</span>
                <span className="sr-only">第 {gallery.index + 1} 张，共 {gallery.items.length} 张</span>
              </span>
              <button type="button" aria-label="下一张" aria-keyshortcuts="ArrowRight" disabled={gallery.index === gallery.items.length - 1}
                onClick={() => step(1)}
                className="grid size-11 place-items-center rounded-full bg-white/15 active:bg-white/25 disabled:opacity-35">
                <ChevronRight size={22} />
              </button>
            </div>
          )}
          <button type="button" className="flex min-h-11 min-w-11 items-center gap-1.5 rounded-full bg-white/15 px-3 text-sm active:bg-white/25"
            onClick={() => {
              const source = media.source!;
              close();
              locateWorkspaceSource(source.conversationId, source.messageId, source.threadRootId);
            }}>
            <LocateFixed size={16} className="shrink-0" />
            <span className="truncate">{media.source.threadRootId ? "查看话题" : "定位原消息"}</span>
          </button>
        </div>
      )}
      <div className="h-7 shrink-0 flex items-center justify-center text-xs text-white/70 pointer-events-none [@media(max-height:340px)]:hidden">
        {ready && "双击或双指捏合缩放"}
      </div>
    </div>
  );
}
