import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import {
  ArrowRight,
  Check,
  CircleX,
  Github,
  KeyRound,
  Lock,
  Mail,
  Server,
  ShieldCheck,
} from "lucide-react";
import { BrandLogo } from "@/components/BrandLogo";
import { BottomSheet } from "@/components/BottomSheet";
import { canonicalServerOrigin, nativeBridge } from "@/native/bridge";
import { mobileApi } from "@/shared/api";
import { useResendCountdown } from "@/shared/use-resend-countdown";
import { useNavStore } from "@/store/nav-store";
import { useWorkspaceStore } from "@/store/workspace-store";
import { ScreenBoundary } from "@/components/ScreenBoundary";
import { DirectTab } from "./deferred";

function LoginNotice({ origin, pending }: { origin: string; pending: boolean }) {
  // Boot and background reads must not consume a notice before this page is visible.
  const [visible] = useState(pending);
  const acknowledged = useRef(false);
  useEffect(() => {
    if (!visible || acknowledged.current) return;
    acknowledged.current = true;
    nativeBridge.acknowledgeLoginNotice(origin);
  }, [origin, visible]);
  return visible ? (
    <p role="status" className="mt-2 text-[13px] font-medium leading-5 text-[var(--dl-text)]">
      登录已失效，请重新登录。
    </p>
  ) : null;
}

export function EntryScreen() {
  const entryLane = useNavStore((s) => s.entryLane);
  const setEntryLane = useNavStore((s) => s.setEntryLane);
  const serverConfigOpen = useNavStore((s) => s.serverConfigOpen);
  const setServerConfigOpen = useNavStore((s) => s.setServerConfigOpen);
  const showToast = useNavStore((s) => s.showToast);

  const pendingInviteCode = useWorkspaceStore((s) => s.pendingInviteCode);
  const setPendingInviteCode = useWorkspaceStore((s) => s.setPendingInviteCode);
  const statusError = useWorkspaceStore((s) => s.statusError);
  const bootstrapWorkspace = useWorkspaceStore((s) => s.bootstrapWorkspace);
  const hasDirectRoom = useWorkspaceStore((s) => Boolean(s.p2pRoom));

  const entryScroll = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const scroll = entryScroll.current;
    if (!scroll || typeof ResizeObserver === "undefined") return;
    // Native IME insets arrive after WebView's built-in focus scroll.
    const observer = new ResizeObserver(() => {
      const field = document.activeElement;
      if (!(field instanceof HTMLInputElement) || !scroll.contains(field) || field.closest('[role="dialog"]')) return;
      const bounds = scroll.getBoundingClientRect();
      const input = field.getBoundingClientRect();
      if (input.bottom > bounds.bottom - 16 || input.top < bounds.top + 16) {
        field.scrollIntoView({ block: "center", inline: "nearest" });
      }
    });
    observer.observe(scroll);
    return () => observer.disconnect();
  }, [entryLane]);

  const [loginMode, setLoginMode] = useState<"github" | "email">("github");
  const [inviteOpen, setInviteOpen] = useState(Boolean(pendingInviteCode));
  const [oauthBusy, setOauthBusy] = useState(false);

  const [emailInput, setEmailInput] = useState("");
  const [codeInput, setCodeInput] = useState("");
  const [challengeId, setChallengeId] = useState("");
  const [cooldown, setCooldown] = useResendCountdown();
  const emailField = useRef<HTMLInputElement>(null);
  const codeField = useRef<HTMLInputElement>(null);
  const [retryCode, setRetryCode] = useState(0);
  const emailRevision = useRef(0);
  const [sendingCode, setSendingCode] = useState(false);
  const [verifyingCode, setVerifyingCode] = useState(false);

  const serverFieldId = useId();
  const serverField = useRef<HTMLInputElement>(null);
  const [originDraft, setOriginDraft] = useState(
    () => nativeBridge.getSessionSnapshot().apiOrigin
  );

  const bindServerField = useCallback((input: HTMLInputElement | null) => {
    serverField.current = input;
    if (!input) return;
    return () => {
      // An input's selection is separate from the document range. Collapse it
      // before WebView detaches the editor or its copy toolbar can outlive the sheet.
      input.setSelectionRange(0, 0);
      input.blur();
      serverField.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    if (!serverConfigOpen) return;
    // Returning focus to the opener can itself create a document range.
    return () => {
      document.getSelection()?.removeAllRanges();
      nativeBridge.dismissTextSelection();
    };
  }, [serverConfigOpen]);

  useEffect(() => {
    const off = nativeBridge.onOAuthResult((res) => {
      setOauthBusy(false);
      if (res.ok) {
        showToast("登录成功，正在同步空间…", "success");
        void bootstrapWorkspace();
      } else if (res.error) {
        showToast(res.error, "danger");
      }
    });
    return off;
  }, [bootstrapWorkspace, showToast]);

  useEffect(() => () => { emailRevision.current++; }, []);

  useLayoutEffect(() => {
    if (retryCode) {
      codeField.current?.focus();
      codeField.current?.select();
    }
  }, [retryCode]);

  useEffect(() => {
    if (!oauthBusy) return;
    const timer = window.setTimeout(() => setOauthBusy(false), 12_000);
    return () => window.clearTimeout(timer);
  }, [oauthBusy]);

  if (entryLane === "direct_guest") {
    return (
      <div className="h-full flex flex-col bg-[var(--dl-bg)] pt-[var(--safe-top)] pb-[var(--safe-bottom)]">
        <ScreenBoundary><DirectTab guestMode onExitGuest={() => setEntryLane("welcome")} /></ScreenBoundary>
      </div>
    );
  }

  const snap = nativeBridge.getSessionSnapshot();
  const currentOrigin = snap.apiOrigin;

  const handleStartLogin = () => {
    setOauthBusy(true);
    nativeBridge.haptic("medium");
    nativeBridge.startGitHubOAuth(pendingInviteCode);
  };

  function clearChallenge() {
    emailRevision.current++;
    setCodeInput("");
    setChallengeId("");
    setSendingCode(false);
    setCooldown(0);
    setRetryCode(0);
  }

  const handleSendEmailCode = async () => {
    const cleanEmail = emailInput.trim();
    if (!cleanEmail || !emailField.current?.validity.valid) {
      emailField.current?.focus();
      showToast("请输入有效的邮箱地址", "warning");
      return;
    }
    if (sendingCode || verifyingCode || cooldown > 0) return;
    const revision = ++emailRevision.current;
    setSendingCode(true);
    try {
      const res = await mobileApi.sendLoginEmailCode(cleanEmail);
      if (emailRevision.current !== revision) return;
      setCodeInput("");
      setChallengeId(res.challengeId);
      setCooldown(res.cooldownSec);
      if (!useNavStore.getState().serverConfigOpen) codeField.current?.focus();
      nativeBridge.haptic("light");
      showToast("若该邮箱可用于登录，请查收验证码");
    } catch (err) {
      if (emailRevision.current === revision) showToast(err instanceof Error ? err.message : "发送验证码失败", "danger");
    } finally {
      if (emailRevision.current === revision) setSendingCode(false);
    }
  };

  const handleVerifyEmailLogin = async () => {
    const cleanEmail = emailInput.trim();
    const cleanCode = codeInput.trim();
    if (sendingCode || verifyingCode || !cleanEmail || !challengeId || cleanCode.length !== 6) return;
    const revision = emailRevision.current;
    setVerifyingCode(true);
    try {
      const result = await mobileApi.verifyLoginEmail(cleanEmail, challengeId, cleanCode);
      if (emailRevision.current !== revision) return;
      if (!result.ok) throw new Error("未能确认登录，请重试");
      nativeBridge.haptic("medium");
      showToast("登录成功，正在同步空间…", "success");
      await bootstrapWorkspace();
    } catch (err) {
      if (emailRevision.current !== revision) return;
      setRetryCode((n) => n + 1);
      showToast(err instanceof Error ? err.message : "验证码校验失败", "danger");
    } finally {
      setVerifyingCode(false);
    }
  };

  const nextOrigin = canonicalServerOrigin(originDraft);
  const sameServer = nextOrigin === canonicalServerOrigin(currentOrigin);
  const willCloseRoom = Boolean(hasDirectRoom && nextOrigin && !sameServer);
  const handleSaveOrigin = () => {
    if (!nextOrigin) {
      showToast("请输入 HTTPS 服务器根地址，不含账号、路径或参数", "warning");
      return;
    }
    if (sameServer) {
      setServerConfigOpen(false);
      return;
    }
    const res = nativeBridge.setApiOrigin(nextOrigin);
    if (!res.ok) {
      showToast(res.error || "服务地址无效", "warning");
      return;
    }
    if (nativeBridge.getSessionSnapshot().apiOrigin !== currentOrigin) {
      useWorkspaceStore.getState().resetForServerChange();
      clearChallenge();
      setEmailInput("");
      showToast("已切换服务器", "success");
    }
    setServerConfigOpen(false);
  };

  return (
    <div ref={entryScroll} className="dl-entry-scroll flex flex-col justify-between bg-[var(--dl-bg)] px-6 pt-4 pb-5 overflow-y-auto overscroll-contain">
      {/* Top Bar */}
      <div className="flex shrink-0 items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2 text-xs text-muted">
          <Server aria-hidden size={15} className="shrink-0" />
          <span className="truncate max-w-[200px]">
            {currentOrigin.replace(/^https?:\/\//, "")}
          </span>
        </div>
        <button
          type="button"
          onClick={() => {
            setOriginDraft(currentOrigin);
            setServerConfigOpen(true);
          }}
          aria-label="服务器设置"
          disabled={verifyingCode}
          className="min-h-11 shrink-0 px-3 py-1.5 rounded-full text-[12px] font-medium bg-[var(--dl-surface)] border border-[var(--dl-border)] text-[var(--dl-text-muted)] flex items-center gap-1.5 active:scale-95"
        >
          <span>服务器设置</span>
        </button>
      </div>

      {/* Brand Hero + Workspace Auth Card */}
      <div className="dl-entry-content my-auto py-6 flex flex-col items-center">
        <div className="dl-entry-brand flex flex-col items-center text-center">
          <BrandLogo size={68} withTile className="dl-entry-mark" />
          <div>
            <h1 className="mt-4 text-[26px] font-bold tracking-tight text-[var(--dl-text)]">
              DualLane
            </h1>
            <p className="mt-1 text-[13px] text-[var(--dl-text-muted)] max-w-[270px]">
              共享空间与一对一私密直连
            </p>
          </div>
        </div>

        {statusError && (
          <div role="alert" className="mt-4 w-full max-w-[360px] px-3.5 py-2.5 rounded-2xl bg-rose-500/10 border border-rose-500/25 text-rose-600 dark:text-rose-300 text-[12px]">
            {statusError}
          </div>
        )}

        {/* Primary Shared Workspace Card */}
        <div className="dl-entry-card mt-6 w-full max-w-[360px] rounded-[24px] bg-[var(--dl-surface)] border border-[var(--dl-border)] p-5 shadow-sm">
          <div className="mb-3.5">
            <div className="flex items-center justify-between gap-2">
              <div className="text-[15px] font-semibold text-[var(--dl-text)]">共享空间</div>
              <ShieldCheck aria-hidden size={20} className="text-[var(--dl-accent)] shrink-0" />
            </div>
            <div className="text-[12px] text-[var(--dl-text-muted)]">
              消息和文件保存在服务器，可跨设备查看。
            </div>
            {!snap.authenticated && !statusError && (
              <LoginNotice key={currentOrigin} origin={currentOrigin} pending={snap.loginNotice === true} />
            )}
          </div>

          {/* Auth Mode Switcher */}
          <div role="group" aria-label="登录方式" className="grid grid-cols-2 p-1 mb-3.5 rounded-xl bg-[var(--dl-card)] border border-[var(--dl-border)]/70">
            <button
              type="button"
              aria-pressed={loginMode === "github"}
              disabled={verifyingCode}
              onClick={() => { clearChallenge(); setLoginMode("github"); }}
              className={`min-h-11 rounded-lg text-[13px] font-semibold flex items-center justify-center gap-1.5 transition ${
                loginMode === "github"
                  ? "bg-[var(--dl-surface)] text-[var(--dl-text)] shadow-2xs"
                  : "text-[var(--dl-text-muted)]"
              }`}
            >
              <Github size={13.5} />
              <span>GitHub 登录</span>
            </button>
            <button
              type="button"
              aria-pressed={loginMode === "email"}
              disabled={verifyingCode}
              onClick={() => setLoginMode("email")}
              className={`min-h-11 rounded-lg text-[13px] font-semibold flex items-center justify-center gap-1.5 transition ${
                loginMode === "email"
                  ? "bg-[var(--dl-surface)] text-[var(--dl-text)] shadow-2xs"
                  : "text-[var(--dl-text-muted)]"
              }`}
            >
              <Mail size={13.5} />
              <span>邮箱验证码</span>
            </button>
          </div>

          {loginMode === "github" ? (
            <>
              {inviteOpen && (
                <div className="mb-3">
                  <label className="block text-[11px] font-medium text-[var(--dl-text-muted)] mb-1">
                    空间邀请码（首次加入空间时填写）
                  </label>
                  <div className="relative">
                    <KeyRound
                      size={15}
                      className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--dl-text-muted)]"
                    />
                    <input
                      type="text"
                      value={pendingInviteCode}
                      onChange={(e) => setPendingInviteCode(e.target.value)}
                      placeholder="输入邀请码（选填）"
                      className="w-full pl-9 pr-3 min-h-11 py-2.5 rounded-xl bg-[var(--dl-card)] border border-[var(--dl-border)] text-[14px] text-[var(--dl-text)] outline-none focus:border-[var(--dl-accent)]"
                    />
                  </div>
                </div>
              )}

              <button
                type="button"
                disabled={oauthBusy}
                aria-label="使用 GitHub 登录"
                onClick={handleStartLogin}
                className="w-full py-3 px-4 rounded-2xl bg-accent text-on-accent font-semibold text-[15px] flex items-center justify-center gap-2 shadow-sm active:scale-[0.99] transition disabled:opacity-60"
              >
                <Github size={18} />
                <span>{oauthBusy ? "正在打开 GitHub…" : "使用 GitHub 登录"}</span>
              </button>

              <div className="mt-1 flex items-center justify-between gap-2 text-xs">
                <span className="text-[var(--dl-text-muted)]">还没有账号？</span>
                <button
                  type="button"
                  onClick={() => setInviteOpen((v) => !v)}
                  aria-expanded={inviteOpen}
                  className="min-h-11 text-accent font-medium"
                >
                  {inviteOpen ? "收起邀请码" : "使用邀请码加入空间"}
                </button>
              </div>
            </>
          ) : (
            <div className="space-y-2.5">
              <div className="relative">
                <Mail
                  size={15}
                  className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--dl-text-muted)]"
                />
                <input
                  ref={emailField} type="email" autoComplete="email" enterKeyHint="next"
                  onKeyDown={(e) => {
                    if (e.key !== "Enter" || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                    e.preventDefault();
                    if (challengeId) codeField.current?.focus();
                    else void handleSendEmailCode();
                  }}
                  disabled={verifyingCode}
                  aria-label="登录邮箱"
                  value={emailInput}
                  onChange={(e) => {
                    clearChallenge();
                    setEmailInput(e.target.value);
                  }}
                  placeholder="输入登录邮箱"
                  className="w-full pl-9 pr-3 min-h-11 py-2.5 rounded-xl bg-[var(--dl-card)] border border-[var(--dl-border)] text-[14px] text-[var(--dl-text)] outline-none focus:border-[var(--dl-accent)]"
                />
              </div>

              <div className="flex gap-2">
                <input
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  disabled={verifyingCode}
                  ref={codeField} enterKeyHint="done" aria-label="邮箱验证码"
                  onKeyDown={(e) => {
                    if (e.key !== "Enter" || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                    e.preventDefault();
                    void handleVerifyEmailLogin();
                  }}
                  value={codeInput}
                  onChange={(e) => setCodeInput(e.target.value.replace(/\D/g, "").slice(0, 6))}
                  placeholder="6 位数字验证码"
                  className="flex-1 min-w-0 px-3.5 min-h-11 py-2.5 rounded-xl bg-[var(--dl-card)] border border-[var(--dl-border)] text-[14px] font-mono tracking-widest text-[var(--dl-text)] outline-none focus:border-[var(--dl-accent)]"
                />
                <button
                  type="button"
                  disabled={sendingCode || verifyingCode || cooldown > 0 || !emailInput.trim()}
                  onClick={() => void handleSendEmailCode()}
                  className="px-3.5 min-h-11 py-2.5 rounded-xl bg-[var(--dl-card)] border border-[var(--dl-border)] text-[12.5px] font-semibold text-[var(--dl-accent)] shrink-0 disabled:opacity-50"
                >
                  {sendingCode ? "发送中…" : cooldown > 0 ? `${cooldown} 秒后重发` : "获取验证码"}
                </button>
              </div>

              <button
                type="button"
                disabled={
                  verifyingCode || sendingCode || !emailInput.trim() || !challengeId || codeInput.trim().length !== 6
                }
                onClick={() => void handleVerifyEmailLogin()}
                className="w-full py-3 px-4 rounded-2xl bg-accent text-on-accent font-semibold text-[15px] flex items-center justify-center gap-2 shadow-sm active:scale-[0.99] transition disabled:opacity-50"
              >
                <span>{verifyingCode ? "正在校验…" : "验证并进入空间"}</span>
              </button>

              <div className="pt-0.5 text-center text-[11.5px] text-[var(--dl-text-muted)]">
                请用已绑定邮箱或 GitHub 已验证的主邮箱。首次加入可用 GitHub 登录。
              </div>
            </div>
          )}
        </div>

        {/* Secondary Zero-Login Private Direct P2P Card */}
        <button
          type="button"
          disabled={verifyingCode}
          onClick={() => {
            nativeBridge.haptic("light");
            clearChallenge();
            setEntryLane("direct_guest");
          }}
          className="dl-entry-direct mt-3.5 w-full max-w-[360px] rounded-[22px] bg-[var(--dl-surface)] border border-[var(--dl-border)] p-4 text-left flex items-center gap-3.5 active:scale-[0.99] transition"
        >
          <div className="w-10 h-10 rounded-2xl bg-direct-soft text-direct flex items-center justify-center shrink-0">
            <Lock size={19} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-[14px] font-semibold text-[var(--dl-text)]">{hasDirectRoom ? "继续私密直连" : "一对一直连"}</div>
            <div className="mt-0.5 text-xs leading-5 text-muted">
              免登录，端到端加密。离开房间后清空本机对话记录。
            </div>
          </div>
          <ArrowRight size={17} className="text-[var(--dl-text-muted)] shrink-0" />
        </button>
      </div>

      {/* Footer */}
      <div className="text-center text-[11px] text-[var(--dl-text-muted)]">
        DualLane Android v{snap.appVersion}
      </div>

      {/* Server Node Sheet */}
      <BottomSheet
        open={serverConfigOpen}
        onClose={() => setServerConfigOpen(false)}
        title="服务器设置"
        subtitle="仅连接你信任的 HTTPS 服务器。切换后需要重新登录。"
      >
        <div className="p-4 space-y-4">
          <div>
            <label htmlFor={serverFieldId} className="block text-[12px] font-medium text-[var(--dl-text-muted)] mb-1.5">
              服务器地址
            </label>
            <div className="relative">
              <input
                id={serverFieldId}
                ref={bindServerField}
                type="url"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                autoComplete="off"
                value={originDraft}
                onChange={(e) => setOriginDraft(e.target.value)}
                placeholder="https://duallane.tsio.top"
                className="w-full pl-3.5 pr-11 min-h-11 py-2.5 rounded-xl bg-[var(--dl-card)] border border-[var(--dl-border)] text-[14px] text-[var(--dl-text)] outline-none focus:border-[var(--dl-accent)]"
              />
              {originDraft && (
                <button
                  type="button"
                  aria-label="清空服务器地址"
                  className="absolute inset-y-0 right-0 grid size-11 place-items-center text-muted active:text-accent"
                  onClick={() => {
                    setOriginDraft("");
                    serverField.current?.focus();
                  }}
                >
                  <CircleX aria-hidden size={17} />
                </button>
              )}
            </div>
          </div>
          {willCloseRoom && (
            <p role="status" className="text-[13px] leading-relaxed text-danger">
              切换服务器会离开当前直连房间，清空此设备上的消息、草稿和未另存的文件。关闭此面板可保留房间。
            </p>
          )}
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setOriginDraft("https://duallane.tsio.top")}
              className="px-3 min-h-11 py-2 rounded-xl bg-[var(--dl-card)] text-[12px] text-[var(--dl-text-muted)]"
            >
              恢复默认
            </button>
            <button
              type="button"
              onClick={handleSaveOrigin}
              className={"ml-auto px-4 min-h-11 py-2 rounded-xl text-[13px] font-semibold flex items-center gap-1.5 " +
                (willCloseRoom ? "bg-danger text-white dark:text-bg" : "bg-accent text-on-accent")}
            >
              <Check size={15} />
              <span>{willCloseRoom ? "切换并清空直连" : "保存"}</span>
            </button>
          </div>
        </div>
      </BottomSheet>
    </div>
  );
}
