import { useEffect, useRef, useState, type ReactNode } from "react";
import { BatteryCharging, Bell, Mail, Radio, type LucideIcon } from "lucide-react";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import { nativeBridge, type BackgroundPushStatus } from "@/native/bridge";
import { maskedRecipient, mobileApi } from "@/shared/api";
import { useNavStore } from "@/store/nav-store";
import { useWorkspaceStore } from "@/store/workspace-store";

const action = "min-h-11 min-w-11 shrink-0 rounded-xl px-2 text-[13px] font-semibold text-accent active:bg-accent-soft";
const enabled = "shrink-0 text-[13px] font-medium text-[var(--dl-success)]";

function Setting({
  icon: Icon, label, detail, children,
}: {
  icon: LucideIcon;
  label: string;
  detail: string;
  children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 items-center gap-3 py-3.5">
      <Icon aria-hidden="true" size={18} className="shrink-0 text-muted" />
      <div className="min-w-0 flex-1">
        <div className="text-[15px] font-medium text-text">{label}</div>
        <div className="mt-1 text-[13px] leading-relaxed text-muted [overflow-wrap:anywhere]">{detail}</div>
      </div>
      {children}
    </div>
  );
}

function OfflineEmail({ email, onBind }: { email: string; onBind: () => void }) {
  const [attempt, setAttempt] = useState(0);
  const [settings, setSettings] = useState<Awaited<ReturnType<typeof mobileApi.getMyNotificationSettings>>>();
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const mounted = useRef(false);
  const showToast = useNavStore((s) => s.showToast);

  useEffect(() => {
    let disposed = false;
    mounted.current = true;
    void mobileApi.getMyNotificationSettings().then(
      (result) => { if (!disposed) setSettings(result); },
      () => { if (!disposed) setFailed(true); },
    );
    return () => { disposed = true; mounted.current = false; };
  }, [attempt]);

  async function toggle(next: boolean, key: string) {
    if (!settings || saving) return;
    setSaving(true);
    try {
      const saved = await mobileApi.updateMyNotificationSettings(next, key);
      if (!mounted.current) return;
      setSettings({ ...settings, ...saved });
    } catch {
      if (mounted.current) showToast("未能保存离线邮件设置，请重试", "danger");
    } finally {
      if (mounted.current) setSaving(false);
    }
  }

  if (!settings) return (
    <Setting icon={Mail} label="离线邮件提醒" detail={failed ? "未能读取邮件设置" : "离线时接收未读提醒"}>
      {failed ? <button type="button" className={action}
        onClick={() => { setFailed(false); setAttempt((i) => i + 1); }}>重试</button>
        : <span role="status" className="shrink-0 text-xs text-muted">读取中…</span>}
    </Setting>
  );

  const address = settings.recipient === undefined && email ? maskedRecipient(email) : settings.recipient;
  if (!address) return (
    <Setting icon={Mail} label="离线邮件提醒" detail="绑定并验证收件邮箱后可用">
      <button type="button" className={action} onClick={onBind}>绑定邮箱</button>
    </Setting>
  );
  const modes = [
    { key: "immediateEnabled", label: "即时提醒", detail: "离线时尽快提醒仍未读的消息" },
    { key: "digestEnabled", label: "未读摘要", detail: "定期合并未读消息，在线时也可能收到" },
  ] as const;
  const inactive = settings.mailAvailable === false;
  const needsMode = settings.offlineEmailEnabled && modes.every(({ key }) => settings[key] === false);
  const detail = inactive ? "邮件服务暂不可用，仍可修改偏好" : needsMode ? "请选择提醒方式" : "收件邮箱";
  return (
    <div aria-busy={saving}>
      <Setting icon={Mail} label="离线邮件提醒" detail={detail + " · " + address}>
        <ToggleSwitch checked={settings.offlineEmailEnabled}
          disabled={saving}
          onChange={(next) => void toggle(next, settings.fieldKey)} ariaLabel="离线邮件提醒" />
      </Setting>
      {modes.map(({ key, label, detail: description }) =>
        typeof settings[key] === "boolean" && (
          <div key={key} className="ml-[30px] flex items-center justify-between gap-3 border-t border-line py-3">
            <div className="min-w-0">
              <div className="text-[14px] font-medium text-text">{label}</div>
              <div className="mt-1 text-[13px] leading-relaxed text-muted">{description}</div>
            </div>
            <ToggleSwitch checked={settings[key]} disabled={saving || !settings.offlineEmailEnabled}
              ariaLabel={label} onChange={(next) => void toggle(next, key)} />
          </div>
        )
      )}
    </div>
  );
}

export function NotificationPreferences({
  status, onStatus, onBindEmail,
}: {
  status: BackgroundPushStatus;
  onStatus: (value: BackgroundPushStatus) => void;
  onBindEmail: () => void;
}) {
  const email = useWorkspaceStore((s) => s.boundEmail);
  const epoch = useWorkspaceStore((s) => s.sessionEpoch);
  const showToast = useNavStore((s) => s.showToast);
  const [requesting, setRequesting] = useState(false);

  const requestNotifications = async () => {
    if (requesting) return;
    setRequesting(true);
    try {
      await nativeBridge.requestNotificationPermission();
      onStatus(nativeBridge.getBackgroundPushStatus());
    } catch {
      showToast("未能打开通知设置，请重试", "danger");
    } finally {
      setRequesting(false);
    }
  };

  return (
    <div className="divide-y divide-line px-4 pb-2">
      <Setting icon={Bell} label="系统通知"
        detail={status.notificationsGranted ? "按各会话的提醒方式接收通知" :
          status.notificationSettingsOnly ? "可在系统设置中允许本应用发送通知" : "允许后可在后台收到新消息提醒"}>
        {status.notificationsGranted ? <span className={enabled}>已开启</span> : (
          <button type="button" disabled={requesting} className={action} onClick={() => void requestNotifications()}>
            {status.notificationSettingsOnly ? "去设置" : "开启通知"}
          </button>
        )}
      </Setting>
      <Setting icon={Radio} label="后台常驻连接" detail="网络和省电设置可能延迟提醒">
        <ToggleSwitch checked={status.keepAliveEnabled} ariaLabel="后台常驻连接" onChange={(next) => {
          const updated = nativeBridge.setKeepAliveEnabled(next);
          onStatus(updated);
          if (updated.keepAliveEnabled !== next) showToast("后台连接设置未生效，请重试", "warning");
        }} />
      </Setting>
      {nativeBridge.isNativeAndroid() && (
        <Setting icon={BatteryCharging} label="后台耗电限制"
          detail={status.ignoringBatteryOptimizations ? "系统已允许更长时间的后台运行" : "锁屏后提醒延迟时，可放宽限制"}>
          {status.ignoringBatteryOptimizations ? <span className={enabled}>已放宽</span> :
            <button type="button" className={action} onClick={() => nativeBridge.requestIgnoreBatteryOptimizations()}>调整限制</button>}
        </Setting>
      )}
      <OfflineEmail key={`${epoch}:${email}`} email={email} onBind={onBindEmail} />
    </div>
  );
}
