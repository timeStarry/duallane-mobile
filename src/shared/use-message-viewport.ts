import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";

interface Viewport {
  height: number;
  readingTop: number | null;
  layoutTop: number | null;
}

/** A keyboard resize shrinks the message list even when the WebView itself never resizes. */
export function useMessageViewport(
  list: RefObject<HTMLDivElement | null>,
  followsLatest: () => boolean,
  content?: RefObject<HTMLDivElement | null>,
) {
  const viewport = useRef<Viewport | null>(null);

  useLayoutEffect(() => {
    const el = list.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const view: Viewport = {
      height: el.clientHeight,
      readingTop: followsLatest() ? null : el.scrollTop,
      layoutTop: null,
    };
    viewport.current = view;
    const observer = new ResizeObserver(() => {
      if (viewport.current !== view || !el.clientHeight) return;
      const resized = view.height !== el.clientHeight;
      view.height = el.clientHeight;
      if (followsLatest()) {
        el.scrollTop = el.scrollHeight;
        view.readingTop = null;
      } else if (resized && view.readingTop !== null) {
        // Closing the keyboard may clamp scrollTop. Keep the reading anchor for
        // the next smaller viewport instead of mistaking that clamp for a read.
        const max = Math.max(0, el.scrollHeight - view.height);
        el.scrollTop = Math.min(view.readingTop, max);
      }
      if (resized) view.layoutTop = el.scrollTop;
    });
    observer.observe(el);
    if (content?.current) observer.observe(content.current);
    return () => {
      observer.disconnect();
      viewport.current = null;
    };
  }, [content, followsLatest, list]);

  // A search or unread jump can precede its browser scroll event by a frame.
  const rememberPosition = useCallback((top: number) => {
    const view = viewport.current;
    if (!view) return;
    // An explicit jump supersedes any unreported resize at the previous position.
    view.layoutTop = null;
    view.readingTop = top;
  }, []);

  function isLayoutScroll(el: HTMLDivElement) {
    const view = viewport.current;
    if (!view) return false;
    // WebView may deliver scroll before or after the resize notification.
    if (el.clientHeight !== view.height) return true;
    const fromLayout = view.layoutTop !== null && Math.abs(el.scrollTop - view.layoutTop) < 1;
    view.layoutTop = null;
    if (!fromLayout) view.readingTop = el.scrollTop;
    return fromLayout;
  }

  return { isLayoutScroll, rememberPosition };
}
