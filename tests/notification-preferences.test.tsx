import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { NotificationPreferences } from "@/screens/NotificationPreferences";
import { nativeBridge, type BackgroundPushStatus } from "@/native/bridge";
import { mobileApi, type MyNotificationSettingsDTO } from "@/shared/api";
import { useNavStore } from "@/store/nav-store";
import { useWorkspaceStore } from "@/store/workspace-store";

const initial = { notificationsGranted: false, keepAliveEnabled: true, ignoringBatteryOptimizations: false };
function Panel({ onBindEmail = vi.fn() }: { onBindEmail?: () => void }) {
  const [status, setStatus] = useState<BackgroundPushStatus>(initial);
  return <NotificationPreferences status={status} onStatus={setStatus} onBindEmail={onBindEmail} />;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
});

describe("notification preferences", () => {
  it("never prompts on mount and does not redirect on dismissal or enable another channel", async () => {
    vi.spyOn(nativeBridge, "isNativeAndroid").mockReturnValue(true);
    const request = vi.spyOn(nativeBridge, "requestNotificationPermission").mockResolvedValue(undefined);
    vi.spyOn(nativeBridge, "getBackgroundPushStatus")
      .mockReturnValueOnce({ ...initial, notificationSettingsOnly: true })
      .mockReturnValue({ ...initial, notificationsGranted: true });
    const battery = vi.spyOn(nativeBridge, "requestIgnoreBatteryOptimizations").mockImplementation(() => {});
    const keepAlive = vi.spyOn(nativeBridge, "setKeepAliveEnabled");
    const email = vi.spyOn(mobileApi, "getMyNotificationSettings")
      .mockResolvedValue({ offlineEmailEnabled: false, fieldKey: "enabled" });
    const bind = vi.fn();
    render(<Panel onBindEmail={bind} />);
    expect(request).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "开启通知" }));
    const settings = await screen.findByRole("button", { name: "去设置" });
    expect(request).toHaveBeenCalledTimes(1);
    fireEvent.click(settings);
    expect(await screen.findByText("已开启")).toBeInTheDocument();
    expect(request).toHaveBeenCalledTimes(2);
    expect(keepAlive).not.toHaveBeenCalled();
    expect(battery).not.toHaveBeenCalled();
    expect(email).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "绑定邮箱" }));
    expect(bind).toHaveBeenCalledTimes(1);
  });

  it("keeps a failed read distinct from off and preserves the last confirmed choice on write failure", async () => {
    useWorkspaceStore.setState({ boundEmail: "team@example.test" });
    const get = vi.spyOn(mobileApi, "getMyNotificationSettings")
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue({ offlineEmailEnabled: true, fieldKey: "emailEnabled" });
    const save = vi.spyOn(mobileApi, "updateMyNotificationSettings").mockRejectedValue(new Error("offline"));
    render(<Panel />);
    const retry = await screen.findByRole("button", { name: "重试" });
    expect(screen.queryByRole("switch", { name: "离线邮件提醒" })).toBeNull();
    fireEvent.click(retry);
    const toggle = await screen.findByRole("switch", { name: "离线邮件提醒" });
    expect(get).toHaveBeenCalledTimes(2);
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    expect(save).toHaveBeenCalledWith(false, "emailEnabled");
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(toggle).toBeChecked();
  });

  it("uses the verified notification address independently of login and sends one changed setting", async () => {
    const preferences = {
      enabled: true, immediateEnabled: false, digestEnabled: true, mailAvailable: true,
      email: "private@example.test", maskedEmail: "p***@example.test", emailVerified: true,
    };
    const response = (notifications: object) => ({ ok: true, status: 200, bodyText: JSON.stringify({ notifications }) });
    const request = vi.spyOn(nativeBridge, "request")
      .mockResolvedValueOnce(response(preferences))
      .mockResolvedValueOnce(response({ ...preferences, immediateEnabled: true }));
    const view = render(<Panel />);
    const instant = await screen.findByRole("switch", { name: "即时提醒" });
    expect(view.container).toHaveTextContent("p***@example.test");
    expect(view.container).not.toHaveTextContent("private@example.test");
    expect(screen.queryByText("绑定邮箱")).toBeNull();
    fireEvent.click(instant);
    await waitFor(() => expect(instant).toBeChecked());
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1]).toMatchObject(["PATCH", "/api/workspace/me/notifications", {
      body: JSON.stringify({ immediateEnabled: true }),
    }]);
    expect(screen.getByRole("switch", { name: "未读摘要" })).toBeChecked();
  });

  it("keeps confirmed delivery modes visible and in place when mail is off or unavailable", async () => {
    const prefs = {
      offlineEmailEnabled: true, fieldKey: "enabled", immediateEnabled: false, digestEnabled: true,
      mailAvailable: false, recipient: "p***@example.test",
    };
    vi.spyOn(mobileApi, "getMyNotificationSettings").mockResolvedValue(prefs);
    const save = vi.spyOn(mobileApi, "updateMyNotificationSettings")
      .mockResolvedValueOnce({ ...prefs, offlineEmailEnabled: false })
      .mockResolvedValueOnce(prefs);
    render(<Panel />);
    const master = await screen.findByRole("switch", { name: "离线邮件提醒" });
    const instant = screen.getByRole("switch", { name: "即时提醒" });
    const digest = screen.getByRole("switch", { name: "未读摘要" });
    expect(screen.getByText(/在线时也可能收到/)).toBeInTheDocument();
    expect(instant).toBeEnabled();
    fireEvent.click(master);
    await waitFor(() => expect(master).not.toBeChecked());
    expect(master).toBeEnabled();
    expect(screen.getByRole("switch", { name: "未读摘要" })).toBe(digest);
    expect(digest).toBeChecked();
    expect(digest).toBeDisabled();
    expect(instant).toBeDisabled();
    fireEvent.click(master);
    await waitFor(() => expect(digest).toBeEnabled());
    expect(instant).not.toBeChecked();
    expect(digest).toBeChecked();
    expect(save.mock.calls).toEqual([[false, "enabled"], [true, "enabled"]]);
  });

  it("never assumes that a missing or unconfirmed setting means success", async () => {
    const request = vi.spyOn(nativeBridge, "request");
    const ok = (value: object) => ({ ok: true, status: 200, bodyText: JSON.stringify(value) });
    request.mockResolvedValueOnce(ok({ notifications: {} }))
      .mockResolvedValueOnce(ok({ notifications: { enabled: true, email: "offline@example.test",
        maskedEmail: "o***@example.test", emailVerified: true, mailAvailable: false } }))
      .mockResolvedValueOnce(ok({ ok: true }));
    render(<Panel />);
    const retry = await screen.findByRole("button", { name: "重试" });
    fireEvent.click(retry);
    const toggle = await screen.findByRole("switch", { name: "离线邮件提醒" });
    expect(toggle).toBeEnabled();
    expect(screen.getByText(/邮件服务暂不可用/)).toBeInTheDocument();
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(toggle).toBeChecked();
    expect(request).toHaveBeenCalledTimes(3);
    expect(useNavStore.getState().toast).toMatchObject({ tone: "danger" });
  });

  it("does not advertise an unverified or cleared address as a usable destination", async () => {
    useWorkspaceStore.setState({ boundEmail: "old@example.test" });
    vi.spyOn(nativeBridge, "request").mockResolvedValue({
      ok: true, status: 200, bodyText: JSON.stringify({ notifications: {
        enabled: false, email: null, maskedEmail: null, emailVerified: false, mailAvailable: true,
      } }),
    });
    const view = render(<Panel />);
    expect(await screen.findByRole("button", { name: "绑定邮箱" })).toBeInTheDocument();
    expect(view.container).not.toHaveTextContent("old@example.test");
    expect(screen.queryByRole("switch", { name: "离线邮件提醒" })).toBeNull();
  });

  it("ignores an old account's slow response", async () => {
    let complete!: (value: MyNotificationSettingsDTO) => void;
    vi.spyOn(mobileApi, "getMyNotificationSettings")
      .mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }))
      .mockResolvedValue({ offlineEmailEnabled: false, fieldKey: "offlineEmailEnabled" });
    useWorkspaceStore.setState({ boundEmail: "user@example.test", sessionEpoch: 1 });
    render(<Panel />);
    expect(screen.getByRole("status")).toHaveTextContent("读取中");
    act(() => { useWorkspaceStore.setState({ sessionEpoch: 2 }); });
    const toggle = await screen.findByRole("switch", { name: "离线邮件提醒" });
    await act(async () => complete({ offlineEmailEnabled: true, fieldKey: "offlineEmailEnabled" }));
    expect(toggle).not.toBeChecked();
  });
});
