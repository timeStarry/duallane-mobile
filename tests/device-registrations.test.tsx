import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeviceRegistrations } from "@/screens/DeviceRegistrations";
import { ApiClientError, mobileApi } from "@/shared/api";

const phone = {
  id: "device-1", platform: "android", deviceName: "工作手机", appVersion: "1.1.0",
  current: false, lastActiveAt: "2026-12-01T08:00:00Z", createdAt: "2026-12-01T08:00:00Z",
};
const removeLabel = "移除「工作手机」的登记";
const open = () => render(<StrictMode><DeviceRegistrations /></StrictMode>);

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("registered devices", () => {
  it("keeps temporary list failures distinct from a loaded empty list and retries once", async () => {
    const list = vi.spyOn(mobileApi, "listDevices")
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue({ devices: [] });
    open();
    expect(screen.getByRole("status")).toHaveTextContent("正在加载");
    expect(await screen.findByRole("alert")).toHaveTextContent("加载失败");
    expect(screen.queryByText("暂无已登记的设备")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
    expect(await screen.findByText("暂无已登记的设备")).toBeVisible();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("does not misrepresent registrations as live sessions or show a removal action for this device", async () => {
    const revoked = { ...phone, id: "device-3", deviceName: "旧手机", revokedAt: "2026-12-02T07:30:00Z" };
    vi.spyOn(mobileApi, "listDevices").mockResolvedValue({ devices: [
      { ...phone, current: true },
      // Older Android summaries have a creation date and can omit version and current-device metadata.
      {
        id: "device-2", platform: "web", deviceName: "未知",
        lastActiveAt: phone.lastActiveAt, createdAt: phone.createdAt,
      },
      revoked,
    ] });
    open();
    expect(await screen.findByText("本机")).toBeVisible();
    expect(screen.getByText(/移除登记不会让该设备退出登录/)).toBeVisible();
    expect(screen.getByText(/Android v1[.]1[.]0/)).toBeVisible();
    expect(screen.getByText(/网页端 · 最近活跃/)).toBeVisible();
    expect(screen.queryByText("旧手机")).toBeNull();
    expect(screen.queryByRole("button", { name: /移除/ })).toBeNull();
  });

  it("refuses ambiguous duplicate registration ids", async () => {
    vi.spyOn(mobileApi, "listDevices").mockResolvedValue({ devices: [
      phone, { ...phone, deviceName: "不同设备" },
    ] });
    open();
    expect(await screen.findByRole("alert")).toHaveTextContent("加载失败");
    expect(screen.queryByRole("button", { name: /移除/ })).toBeNull();
  });

  it("requires confirmation, restores focus on cancel and keeps a failed removal retryable", async () => {
    vi.spyOn(mobileApi, "listDevices").mockResolvedValue({ devices: [phone] });
    const revoke = vi.spyOn(mobileApi, "revokeDevice")
      .mockRejectedValueOnce(new ApiClientError("network.error", "断开", 0))
      .mockResolvedValueOnce({ revoked: false })
      .mockResolvedValue({ revoked: true });
    open();
    const remove = await screen.findByRole("button", { name: removeLabel });
    fireEvent.click(remove);
    const cancel = screen.getByRole("button", { name: "取消" });
    expect(cancel).toHaveFocus();
    fireEvent.click(cancel);
    expect(remove).toHaveFocus();
    expect(revoke).not.toHaveBeenCalled();
    fireEvent.click(remove);
    const confirm = screen.getByRole("button", { name: "确认移除" });
    for (let i = 0; i < 2; i++) {
      fireEvent.click(confirm);
      expect(confirm).toBeDisabled();
      expect(await screen.findByRole("alert")).toHaveTextContent("请重试");
      expect(screen.getByText(phone.deviceName)).toBeVisible();
    }
    fireEvent.click(confirm);
    expect(await screen.findByText("已移除设备登记。")).toBeVisible();
    expect(screen.queryByText(phone.deviceName)).toBeNull();
    expect(revoke).toHaveBeenCalledTimes(3);
    expect(revoke).toHaveBeenLastCalledWith(phone.id);
  });

  it("acknowledges a registration already revoked elsewhere only for the domain not-found response", async () => {
    vi.spyOn(mobileApi, "listDevices").mockResolvedValue({ devices: [phone] });
    vi.spyOn(mobileApi, "revokeDevice")
      .mockRejectedValueOnce(new ApiClientError("route.missing", "未实现", 404))
      .mockRejectedValueOnce(new ApiClientError("v1.not_found", "目标不存在", 404));
    open();
    fireEvent.click(await screen.findByRole("button", { name: removeLabel }));
    fireEvent.click(screen.getByRole("button", { name: "确认移除" }));
    expect(await screen.findByRole("alert")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "确认移除" }));
    expect(await screen.findByText("这条登记已不存在。")).toBeVisible();
    expect(screen.queryByText(phone.deviceName)).toBeNull();
  });

  it("ignores the previous account after the panel is reopened", async () => {
    let finish!: (value: { devices: (typeof phone)[] }) => void;
    const old = new Promise<{ devices: (typeof phone)[] }>((resolve) => { finish = resolve; });
    vi.spyOn(mobileApi, "listDevices").mockReturnValueOnce(old).mockResolvedValue({ devices: [] });
    const panel = open();
    await act(async () => { await Promise.resolve(); });
    panel.unmount();
    open();
    expect(await screen.findByText("暂无已登记的设备")).toBeVisible();
    await act(async () => { finish({ devices: [phone] }); await old; });
    expect(screen.queryByText(phone.deviceName)).toBeNull();
  });
});
