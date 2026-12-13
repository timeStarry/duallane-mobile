import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { BottomSheet } from "@/components/BottomSheet";
import { ApiClientError, mobileApi } from "@/shared/api";
import { useResendCountdown } from "@/shared/use-resend-countdown";
import { useNavStore } from "@/store/nav-store";
import { useWorkspaceStore } from "@/store/workspace-store";

const button = "min-h-11 rounded-xl px-3 text-sm font-semibold focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50";
const field = "min-h-11 min-w-0 rounded-xl border border-control bg-[var(--dl-card)] px-3 text-sm text-text outline-none focus:border-accent disabled:opacity-60";

type Challenge = { id: string; address: string };
type Mode = "view" | "change" | "remove";

export function EmailBindingSheet({ owner, epoch }: { owner?: string; epoch: number }) {
  const open = useNavStore((s) => s.meSubSheet === "email");
  const setSheet = useNavStore((s) => s.setMeSubSheet);
  const boundEmail = useWorkspaceStore((s) => s.boundEmail);
  const [mode, setMode] = useState<Mode>("view");
  const [draft, setDraft] = useState("");
  const [code, setCode] = useState("");
  const [challenge, setChallenge] = useState<Challenge>();
  const [seconds, startCountdown] = useResendCountdown();
  const [invalidCode, setInvalidCode] = useState(false);
  const errorId = useId();
  const [sending, setSending] = useState(false);
  const [write, setWrite] = useState<"bind" | "unbind" | null>(null);
  const [error, setError] = useState("");
  const revision = useRef(0);
  const addressId = useId();
  const addressField = useRef<HTMLInputElement>(null);
  const codeField = useRef<HTMLInputElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const change = useRef<HTMLButtonElement>(null);
  const remove = useRef<HTMLButtonElement>(null);
  const previous = useRef<Mode>("view");

  const reset = useCallback((next = "") => {
    revision.current++;
    setDraft(next);
    setError("");
    setCode("");
    setInvalidCode(false);
    startCountdown(0);
    setChallenge(undefined);
    setSending(false);
  }, [startCountdown]);

  useLayoutEffect(() => {
    if (!open) {
      reset();
      setMode("view");
    }
    return () => { revision.current += 1; };
  }, [open, reset]);

  useLayoutEffect(() => {
    if (open) {
      if (mode === "remove") cancel.current?.focus();
      else if (mode === "change") addressField.current?.focus();
      else if (previous.current === "remove") remove.current?.focus();
      else if (previous.current === "change") change.current?.focus();
    }
    previous.current = mode;
  }, [mode, open]);

  useEffect(() => {
    const field = codeField.current;
    const form = field?.form;
    const viewport = form?.parentElement;
    if (!field || !form || !viewport || typeof ResizeObserver === "undefined") return;
    // Android applies keyboard insets after WebView has scrolled to the focused field.
    const reveal = () => {
      if (document.activeElement === addressField.current) viewport.scrollTop = 0;
      else if (document.activeElement === field && viewport.scrollHeight > viewport.clientHeight) {
        const top = field.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
        viewport.scrollTop += top - 8;
      }
    };
    const observer = new ResizeObserver(reveal);
    observer.observe(viewport);
    observer.observe(form);
    form.addEventListener("focusin", reveal);
    return () => {
      observer.disconnect();
      form.removeEventListener("focusin", reveal);
    };
  }, [open, mode, boundEmail]);

  const cooling = seconds > 0;
  useLayoutEffect(() => {
    if (open && invalidCode && !write) {
      codeField.current?.focus();
      codeField.current?.select();
    }
  }, [invalidCode, open, write]);

  function sameLogin() {
    const live = useWorkspaceStore.getState();
    return !!owner && live.authStatus === "authenticated" && live.sessionEpoch === epoch && live.currentUser?.id === owner;
  }
  function active(version: number) {
    return revision.current === version && useNavStore.getState().meSubSheet === "email" && sameLogin();
  }
  const email = draft.trim();
  const canBind = !write && !sending && challenge?.address === email && code.length === 6;

  async function send() {
    if (write || sending || cooling || !sameLogin()) return;
    if (!email || !addressField.current?.validity.valid) {
      setError("请输入有效的邮箱地址");
      addressField.current?.focus();
      return;
    }
    const version = ++revision.current;
    setSending(true);
    setInvalidCode(false);
    setError("");
    try {
      const result = await mobileApi.sendBindEmailCode(email);
      if (!active(version)) return;
      startCountdown(result.cooldownSec);
      setCode("");
      setChallenge({ id: result.challengeId, address: email });
      codeField.current?.focus();
    } catch (err) {
      if (active(version)) setError(err instanceof ApiClientError ? err.message : "未能发送验证码，请重试");
    } finally {
      if (active(version)) setSending(false);
    }
  }

  async function save(action: "bind" | "unbind") {
    if (write || sending || !sameLogin()) return;
    if (action === "bind" ? !canBind : mode !== "remove" || !boundEmail) return;
    const version = revision.current;
    setWrite(action);
    setInvalidCode(false);
    setError("");
    try {
      let confirmed = "";
      if (action === "bind") {
        if (!challenge) return;
        const result = await mobileApi.verifyBindEmail(challenge.id, code);
        confirmed = result.email || challenge.address;
      } else if (!(await mobileApi.unbindAccountEmail()).ok) {
        throw new Error("Unconfirmed removal");
      }
      // A confirmed write still belongs to the same login after its editor closes.
      if (!sameLogin()) return;
      const live = useWorkspaceStore.getState();
      if (live.boundEmail !== boundEmail && live.boundEmail !== confirmed) return;
      live.setBoundEmailLocal(confirmed);
      if (!active(version)) return;
      reset();
      setMode("view");
      if (action === "bind") setSheet(null);
      useNavStore.getState().showToast(confirmed ? "登录邮箱已绑定" : "已解绑登录邮箱", "success");
    } catch (err) {
      if (!active(version)) return;
      setInvalidCode(action === "bind" && err instanceof ApiClientError && err.code === "v1.challenge_invalid");
      setError(err instanceof ApiClientError ? err.message :
        action === "bind" ? "未能确认绑定，请重试" : "未能解绑邮箱，请重试");
    } finally {
      setWrite(null);
    }
  }

  const abandon = () => { reset(); setMode("view"); };
  const alert = error && <p id={errorId} role="alert" className="text-sm text-danger [overflow-wrap:anywhere]">{error}</p>;
  return (
    <BottomSheet open={open} onClose={() => setSheet(null)} title="登录邮箱"
      subtitle="未绑定时使用 GitHub 已验证的主邮箱" maxHeight="calc(100dvh - var(--safe-top))">
      {boundEmail && mode !== "change" ? (
        <div className="space-y-3 p-4">
          <div>
            <p className="text-xs text-muted">当前绑定邮箱</p>
            <p className="mt-1 text-[15px] font-medium text-text [overflow-wrap:anywhere]">{boundEmail}</p>
          </div>
          {mode === "remove" ? (
            <>
              <p className="text-sm text-text">确定解绑这个登录邮箱吗？解绑后，请在“消息通知与后台连接”中核对离线邮件的收件地址。</p>
              {alert}
              <div className="grid grid-cols-2 gap-2.5">
                <button type="button" ref={cancel} disabled={!!write} className={`${button} bg-soft text-text`} onClick={abandon}>取消</button>
                <button type="button" disabled={!!write} className={`${button} bg-danger-soft text-danger`}
                  onClick={() => void save("unbind")}>{write ? "解绑中…" : "确认解绑"}</button>
              </div>
            </>
          ) : (
            <div className="grid grid-cols-2 gap-2.5">
              <button type="button" ref={change} disabled={!!write} className={`${button} bg-soft text-text`}
                onClick={() => setMode("change")}>更换邮箱</button>
              <button type="button" ref={remove} disabled={!!write} className={`${button} bg-danger-soft text-danger`}
                onClick={() => setMode("remove")}>{write === "unbind" ? "解绑中…" : "解绑邮箱"}</button>
            </div>
          )}
        </div>
      ) : (
        <form noValidate className="space-y-2 px-4 py-3" onSubmit={(e) => { e.preventDefault(); void save("bind"); }}>
          <div>
            <div className="mb-1 flex items-baseline justify-between gap-2">
              <label className="text-[13px] font-medium text-muted" htmlFor={addressId}>邮箱地址</label>
              {challenge && !error && <span role="status" className="text-xs text-success">验证码已发送</span>}
            </div>
            <input ref={addressField} id={addressId} type="email" autoComplete="email" enterKeyHint="next"
              disabled={!!write} value={draft} onChange={(e) => reset(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
                e.preventDefault();
                if (challenge) codeField.current?.focus();
                else void send();
              }} placeholder="name@example.com" className={`${field} w-full`} />
          </div>
          <div className="flex gap-2">
            <input ref={codeField} type="text" aria-label="邮箱验证码" inputMode="numeric" autoComplete="one-time-code"
              enterKeyHint="done" value={code} disabled={!!write}
              aria-invalid={invalidCode || undefined} aria-describedby={invalidCode ? errorId : undefined}
              onChange={(e) => { setCode(e.target.value.replace(/\D/g, "").slice(0, 6)); setInvalidCode(false); setError(""); }}
              placeholder="6 位数字验证码" className={`${field} flex-1 tabular-nums`} />
            <button type="button" disabled={!!write || sending || cooling || !email}
              className={`${button} shrink-0 bg-accent-soft text-accent tabular-nums`} onClick={() => void send()}>
              {sending ? "发送中…" : cooling ? `${seconds} 秒后重发` : "获取验证码"}
            </button>
          </div>
          {alert}
          <div className="flex gap-2">
            {boundEmail && <button type="button" disabled={!!write} onClick={abandon} className={`${button} bg-soft text-text`}>取消</button>}
            <button type="submit" disabled={!canBind} className={`${button} flex-1 bg-accent text-on-accent`}>
              {write === "bind" ? "校验中…" : "确认绑定"}
            </button>
          </div>
        </form>
      )}
    </BottomSheet>
  );
}
