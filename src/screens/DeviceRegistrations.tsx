import { useEffect, useRef, useState } from "react";
import { ApiClientError, mobileApi } from "@/shared/api";
import type { UserDeviceSummary as Device } from "@/shared/card-kit";

type Removal = { id: string; phase: "confirm" | "pending" | "failed" };

function describeDevice(device: Device) {
  const name = device.deviceName.trim() || "未命名设备";
  const platform = device.platform === "android" ? "Android"
    : device.platform === "ios" ? "iOS"
    : device.platform === "web" ? "网页端" : "其他设备";
  const activity = Date.parse(device.lastActiveAt);
  const lastSeen = Number.isFinite(activity)
    ? "最近活跃 " + new Date(activity).toLocaleString("zh-CN", { dateStyle: "short", timeStyle: "short", hour12: false })
    : "暂无活跃时间";
  return { name, version: device.appVersion ? platform + " v" + device.appVersion : platform, lastSeen };
}

export function DeviceRegistrations() {
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [removal, setRemoval] = useState<Removal | null>(null);
  const [notice, setNotice] = useState("");
  const trigger = useRef<HTMLButtonElement | null>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const feedback = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    let active = true;
    void Promise.resolve().then(async () => {
      if (!active) return;
      try {
        const result = await mobileApi.listDevices();
        if (!active) return;
        const list: Device[] = result.devices;
        // Reject ambiguous rows before binding a destructive action to an identifier.
        if (!Array.isArray(list) || list.some((entry) =>
          !entry || typeof entry.id !== "string" || !entry.id.trim() || typeof entry.deviceName !== "string"
        ) || new Set(list.map((entry) => entry.id)).size !== list.length) {
          throw new Error("Invalid device list");
        }
        setDevices(list.filter((device) => !device.revokedAt));
      } catch {
        if (active) setFailed(true);
      }
    });
    return () => { active = false; };
  }, [attempt]);

  useEffect(() => {
    if (removal?.phase === "confirm") cancel.current?.focus();
    if (!removal && !notice) trigger.current?.focus();
    if (removal?.phase === "failed" || notice) feedback.current?.focus();
  }, [removal, notice]);

  async function remove(device: Device) {
    if (removal?.id !== device.id || removal.phase === "pending" || device.current !== false) return;
    setRemoval({ id: device.id, phase: "pending" });
    try {
      const result = await mobileApi.revokeDevice(device.id);
      if (result.revoked !== true) throw new Error("Unconfirmed device removal");
      setNotice("已移除设备登记。");
    } catch (error) {
      if (!(error instanceof ApiClientError && error.status === 404 && error.code === "v1.not_found")) {
        setRemoval({ id: device.id, phase: "failed" });
        return;
      }
      setNotice("这条登记已不存在。");
    }
    setDevices((current) => current?.filter((entry) => entry.id !== device.id) ?? null);
    setRemoval(null);
  }

  const pending = removal?.phase === "pending";
  return (
    <div className="p-4">
      <p className="text-[13px] leading-5 text-muted">
        这里只列出已登记的设备。移除登记不会让该设备退出登录。
      </p>
      {notice && <p tabIndex={-1} ref={feedback} role="status" className="mt-3 text-sm text-text">{notice}</p>}
      {failed ? (
        <div className="flex flex-wrap items-center justify-between gap-2 py-4">
          <p className="text-sm text-danger" role="alert">设备登记加载失败。</p>
          <button
            type="button"
            className="min-h-11 rounded-xl border border-line bg-surface px-3 text-[13px] font-medium text-text focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50"
            onClick={() => { setFailed(false); setAttempt((value) => value + 1); }}
          >
            重新加载
          </button>
        </div>
      ) : !devices || !devices.length ? (
        <p role="status" className="py-8 text-center text-sm text-muted">
          {devices ? "暂无已登记的设备" : "正在加载设备登记…"}
        </p>
      ) : (
        <ul className="mt-2 divide-y divide-line">
          {devices.map((device) => {
            const { name, version, lastSeen } = describeDevice(device);
            const confirming = removal?.id === device.id;
            return (
              <li className="py-3" key={device.id}>
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
                    <p className="text-sm font-semibold text-text">{name}</p>
                    <p className="text-xs leading-5 text-muted">{version} · {lastSeen}</p>
                  </div>
                  {device.current ? (
                    <span className="shrink-0 text-[13px] font-medium text-accent">本机</span>
                  ) : device.current === false ? (
                    <div hidden={confirming} className="shrink-0">
                      <button
                        type="button"
                        className="min-h-11 shrink-0 rounded-xl px-2 text-[13px] font-medium text-danger active:bg-danger-soft focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50"
                        disabled={Boolean(removal)}
                        aria-label={"移除「" + name + "」的登记"}
                        onClick={(event) => {
                          trigger.current = event.currentTarget;
                          setNotice("");
                          setRemoval({ id: device.id, phase: "confirm" });
                        }}
                      >
                        移除登记
                      </button>
                    </div>
                  ) : null}
                </div>
                {confirming && (
                  <div role="group" aria-label="确认移除设备登记" className="mt-3 space-y-2 rounded-xl bg-soft p-3">
                    <p className="text-sm text-text [overflow-wrap:anywhere]">确定移除「{name}」的登记吗？</p>
                    {removal.phase === "failed" && (
                      <p role="alert" ref={feedback} tabIndex={-1} className="text-[13px] text-danger">未能移除登记，请重试。</p>
                    )}
                    <div className="flex flex-wrap justify-end gap-2">
                      <button
                        ref={cancel}
                        type="button"
                        className="min-h-11 rounded-xl border border-line bg-surface px-3 text-[13px] font-medium text-text focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50"
                        disabled={pending}
                        onClick={() => setRemoval(null)}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        className="min-h-11 rounded-xl bg-danger-soft px-3 text-[13px] font-semibold text-danger focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50"
                        disabled={pending}
                        aria-busy={pending}
                        onClick={() => void remove(device)}
                      >
                        {pending ? "正在移除…" : "确认移除"}
                      </button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
