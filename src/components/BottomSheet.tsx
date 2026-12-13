import React, { useId, useLayoutEffect, useRef } from "react";
import { X } from "lucide-react";

export function BottomSheet({
  open,
  onClose,
  title,
  subtitle,
  maxHeight = "85dvh",
  fixedContent = false,
  footer,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title?: string;
  subtitle?: string;
  maxHeight?: string;
  fixedContent?: boolean;
  footer?: React.ReactNode;
  children: React.ReactNode;
}) {
  const container = useRef<HTMLDivElement>(null);
  const heading = useId();
  const description = useId();
  useLayoutEffect(() => {
    const sheet = container.current;
    if (!open || !sheet) return;
    const prior = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!prior || !sheet.contains(prior)) sheet.focus({ preventScroll: true });
    return () => {
      if (prior?.isConnected && (sheet.contains(document.activeElement) || document.activeElement === document.body)) {
        prior.focus({ preventScroll: true });
      }
    };
  }, [open]);

  if (!open) return null;

  function handleKeys(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
    }
    if (event.key !== "Tab") return;
    const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(
      'button, input, textarea, select, a[href], [tabindex]',
    )).filter((el) => el.tabIndex >= 0 && !el.matches(":disabled") && el.getClientRects().length);
    if (!controls.length) {
      event.preventDefault();
      return;
    }
    const first = controls[0];
    const last = controls[controls.length - 1];
    if ((event.shiftKey && (event.target === first || event.target === event.currentTarget)) ||
        (!event.shiftKey && event.target === last)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex flex-col justify-end">
      <div
        className="absolute inset-0 bg-black/45 backdrop-blur-[2px] transition-opacity"
        onClick={onClose}
      />
      <div
        ref={container}
        role="dialog"
        aria-modal="true"
        aria-labelledby={title ? heading : undefined}
        aria-label={title ? undefined : "操作"}
        aria-describedby={title && subtitle ? description : undefined}
        tabIndex={-1}
        onKeyDown={handleKeys}
        style={{ maxHeight, height: fixedContent ? maxHeight : undefined }}
        className="relative w-full outline-none rounded-t-[22px] bg-[var(--dl-surface)] border-t border-[var(--dl-border)] shadow-2xl flex flex-col overflow-hidden pb-[calc(var(--safe-bottom)+var(--ime-height,0px))] animate-[dlSheetUp_180ms_cubic-bezier(0.16,1,0.3,1)]"
      >
        <div className="flex justify-center pt-2.5 pb-1 shrink-0">
          <div className="w-9 h-1 rounded-full bg-[var(--dl-text-muted)]/30" />
        </div>
        {title && (
          <div className="flex items-center justify-between px-4 py-2.5 border-b border-[var(--dl-border)] shrink-0">
            <div className="min-w-0">
              <h3 id={heading} className="text-[16px] font-semibold text-[var(--dl-text)] truncate">{title}</h3>
              {subtitle && (
                <p id={description} className="text-[12px] text-[var(--dl-text-muted)] mt-0.5">{subtitle}</p>
              )}
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭弹窗"
              className="size-11 shrink-0 rounded-full flex items-center justify-center text-[var(--dl-text-muted)] active:bg-[var(--dl-card)]"
            >
              <X size={18} />
            </button>
          </div>
        )}
        <div className={fixedContent ? "min-h-0 flex-1 overflow-hidden" : "min-h-0 flex-1 overflow-y-auto overscroll-contain"}>{children}</div>
        {footer && <div className="shrink-0 border-t border-[var(--dl-border)] px-4 py-3">{footer}</div>}
      </div>
    </div>
  );
}
