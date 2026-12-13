import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nativeBridge, type NativeHttpResponse } from "@/native/bridge";
import { mobileApi } from "@/shared/api";
import { MeTab } from "@/screens/MeTab";
import { useNavStore } from "@/store/nav-store";
import { useWorkspaceStore } from "@/store/workspace-store";

const a = "first@example.test";
const b = "second@example.test";
const challenge = {
  challengeId: "first", maskedEmail: "f***@example.test",
  expiresAt: "2099-12-31T12:00:00Z", resendAfterSeconds: 83,
};
const response = (data: object, status = 200) => ({
  ok: status === 200, status, bodyText: JSON.stringify(data),
});
function deferred() {
  let finish!: (value: NativeHttpResponse) => void;
  const promise = new Promise<NativeHttpResponse>((resolve) => { finish = resolve; });
  return { promise, resolve: (data: object, status = 200) => act(async () => finish(response(data, status))) };
}
function open(email = "", fromNotification = false) {
  const request = vi.spyOn(nativeBridge, "request").mockRejectedValue(new Error("unexpected request"));
  useWorkspaceStore.setState({
    authStatus: "authenticated", sessionEpoch: 7, boundEmail: email,
    currentUser: { id: "first", displayName: "小禾", role: "member" },
  });
  useNavStore.setState({ activeTab: "me" });
  render(<StrictMode><MeTab /></StrictMode>);
  if (fromNotification) {
    vi.spyOn(mobileApi, "getMyNotificationSettings").mockResolvedValue({
      offlineEmailEnabled: false, fieldKey: "enabled", recipient: null,
    });
    fireEvent.click(screen.getByText("消息通知与后台连接"));
  } else fireEvent.click(screen.getByText("登录邮箱"));
  return request;
}
const sheet = () => within(screen.getByRole("dialog", { hidden: true }));
const address = () => sheet().getByPlaceholderText("name@example.com");
const code = () => sheet().getByPlaceholderText("6 位数字验证码");
const setAddress = (value: string) => fireEvent.change(address(), { target: { value } });
const typeCode = () => fireEvent.change(code(), { target: { value: "123456" } });
const send = () => fireEvent.click(sheet().getByText("获取验证码"));
const bind = () => fireEvent.click(sheet().getByText("确认绑定"));
const back = () => act(() => { expect(useNavStore.getState().popBack()).toBe(true); });

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  useNavStore.setState(useNavStore.getInitialState(), true);
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
});

describe("login email settings", () => {
  it("does not install a late challenge or a cooldown on another address opened from notifications", async () => {
    const old = deferred();
    const request = open("", true).mockReturnValueOnce(old.promise);
    fireEvent.click(await screen.findByText("绑定邮箱"));
    setAddress(a);
    send();
    setAddress(b);
    await old.resolve(challenge);
    typeCode();
    expect(sheet().getByText("确认绑定")).toBeDisabled();
    expect(sheet().getByText("获取验证码")).toBeEnabled();
    expect(useNavStore.getState().toast).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("keeps the newer send pending after an older request fails and uses the Go response fields", async () => {
    const old = deferred();
    const current = deferred();
    const verify = deferred();
    const request = open().mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise)
      .mockReturnValueOnce(verify.promise);
    setAddress(a);
    send();
    setAddress("Second@example.test");
    send();
    await old.resolve({ error: { code: "v1.invalid_input", message: "旧请求" } }, 400);
    const sending = sheet().getByRole("button", { name: "发送中…" });
    expect(sending).toBeDisabled();
    fireEvent.click(sending);
    expect(sheet().getByText("确认绑定")).toBeDisabled();
    expect(sheet().queryByRole("alert")).toBeNull();
    expect(useNavStore.getState().toast).toBeNull();
    expect(request).toHaveBeenCalledTimes(2);
    await current.resolve({ ...challenge, challengeId: "second", maskedEmail: "s***@example.test" });
    expect(sheet().getByText(/8[0-3] 秒/)).toBeDisabled();
    typeCode();
    bind();
    expect(address()).toBeDisabled();
    expect(code()).toBeDisabled();
    fireEvent.click(sheet().getByText("校验中…"));
    expect(request).toHaveBeenCalledTimes(3);
    expect(request).toHaveBeenLastCalledWith("POST", "/api/v1/account/email/verify", expect.objectContaining({
      body: JSON.stringify({ challengeId: "second", code: "123456" }),
    }));
    await verify.resolve({ boundEmail: b, maskedEmail: "s***@example.test" });
    expect(useWorkspaceStore.getState().boundEmail).toBe(b);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("clears a previous code and timer on change, including switching back to the original value", async () => {
    const pending = deferred();
    open().mockReturnValueOnce(pending.promise);
    setAddress(a);
    send();
    await pending.resolve(challenge);
    typeCode();
    expect(sheet().getByText("确认绑定")).toBeEnabled();
    setAddress(b);
    setAddress(a);
    expect(code()).toHaveValue("");
    expect(sheet().getByText("获取验证码")).toBeEnabled();
    expect(sheet().getByText("确认绑定")).toBeDisabled();
  });

  it("forgets a pending send on system back and reopening the sheet, even for the same address", async () => {
    const old = deferred();
    open().mockReturnValueOnce(old.promise);
    setAddress(a);
    send();
    back();
    fireEvent.click(screen.getByText("登录邮箱"));
    expect(address()).toHaveValue("");
    setAddress(a);
    await old.resolve(challenge);
    typeCode();
    expect(sheet().getByText("确认绑定")).toBeDisabled();
    expect(sheet().getByText("获取验证码")).toBeEnabled();
    expect(useNavStore.getState().toast).toBeNull();
  });

  it("keeps the previous binding if a change is cancelled and ignores the in-flight code", async () => {
    const old = deferred();
    open(a).mockReturnValueOnce(old.promise);
    fireEvent.click(sheet().getByText("更换邮箱"));
    setAddress(b);
    send();
    fireEvent.click(sheet().getByText("取消"));
    await old.resolve(challenge);
    expect(sheet().getByText(a)).toBeVisible();
    expect(useNavStore.getState().toast).toBeNull();
    fireEvent.click(sheet().getByText("更换邮箱"));
    expect(address()).toHaveValue("");
    setAddress(b);
    expect(sheet().getByText("获取验证码")).toBeEnabled();
  });

  it("reconciles a confirmed write for the same login without closing a later settings sheet", async () => {
    const first = deferred();
    const verify = deferred();
    open().mockReturnValueOnce(first.promise).mockReturnValueOnce(verify.promise);
    setAddress(a);
    send();
    await first.resolve({ ...challenge, cooldownSec: 40, resendAfterSeconds: undefined });
    typeCode();
    bind();
    back();
    fireEvent.click(screen.getByText("聊天阅读与自动折叠"));
    await verify.resolve({ bound: true, email: a });
    expect(useWorkspaceStore.getState().boundEmail).toBe(a);
    expect(screen.getByRole("dialog", { name: "聊天阅读与自动折叠" })).toBeVisible();
  });

  it("cannot bind a later login even when the same user signs back in", async () => {
    const first = deferred();
    const verify = deferred();
    open().mockReturnValueOnce(first.promise).mockReturnValueOnce(verify.promise);
    setAddress(a);
    send();
    await first.resolve(challenge);
    typeCode();
    bind();
    act(() => { useWorkspaceStore.setState({ sessionEpoch: 8, boundEmail: b }); });
    await verify.resolve({ boundEmail: a });
    expect(useWorkspaceStore.getState().boundEmail).toBe(b);
    expect(sheet().getByText(b)).toBeVisible();
    expect(useNavStore.getState().toast).toBeNull();
  });

  it("requires explicit removal, restores focus on cancel and retries only after an unconfirmed response", async () => {
    const first = deferred();
    const second = deferred();
    const request = open(a).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const remove = () => fireEvent.click(sheet().getByText("解绑邮箱"));
    remove();
    const cancel = sheet().getByRole("button", { name: "取消" });
    expect(cancel).toHaveFocus();
    fireEvent.click(cancel);
    expect(sheet().getByText("解绑邮箱")).toHaveFocus();
    expect(request).not.toHaveBeenCalled();
    remove();
    fireEvent.click(sheet().getByText("确认解绑"));
    const pending = sheet().getByText("解绑中…");
    expect(pending).toBeDisabled();
    fireEvent.click(pending);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("DELETE", "/api/v1/account/email", expect.anything());
    await first.resolve({ ok: false });
    expect(sheet().getByRole("alert")).toHaveTextContent("未能解绑");
    expect(useWorkspaceStore.getState().boundEmail).toBe(a);
    fireEvent.click(sheet().getByText("确认解绑"));
    back();
    fireEvent.click(screen.getByText("登录邮箱"));
    expect(sheet().getByText("更换邮箱")).toBeDisabled();
    await second.resolve({ ok: true });
    expect(useWorkspaceStore.getState().boundEmail).toBe("");
    expect(address()).toHaveValue("");
    expect(useNavStore.getState().toast).toBeNull();
  });

  it("drops a late account removal when another member signs in", async () => {
    const pending = deferred();
    open(a).mockReturnValueOnce(pending.promise);
    fireEvent.click(sheet().getByText("解绑邮箱"));
    fireEvent.click(sheet().getByText("确认解绑"));
    act(() => {
      useWorkspaceStore.setState({
        currentUser: { id: "second", displayName: "小夏", role: "member" },
        sessionEpoch: 8, boundEmail: b,
      });
    });
    await pending.resolve({ ok: true });
    expect(useWorkspaceStore.getState().boundEmail).toBe(b);
    expect(sheet().getByText(b)).toBeVisible();
    expect(useNavStore.getState().toast).toBeNull();
  });

  it("returns focus and selection to a rejected code without marking a network error as invalid input", async () => {
    const first = deferred(), rejected = deferred(), retry = deferred();
    open().mockReturnValueOnce(first.promise).mockReturnValueOnce(rejected.promise).mockReturnValueOnce(retry.promise);
    setAddress(a);
    send();
    await first.resolve(challenge);
    typeCode();
    const digits = code() as HTMLInputElement;
    sheet().getByText("确认绑定").focus();
    bind();
    await rejected.resolve({ error: { code: "v1.challenge_invalid", message: "验证码错误或已过期" } }, 400);
    expect(digits).toHaveFocus();
    expect(digits).toHaveAttribute("aria-invalid", "true");
    expect(digits).toHaveAccessibleDescription("验证码错误或已过期");
    expect([digits.selectionStart, digits.selectionEnd]).toEqual([0, 6]);
    fireEvent.change(digits, { target: { value: "654 321" } });
    expect(digits).toHaveValue("654321");
    expect(digits).not.toHaveAttribute("aria-invalid", "true");
    bind();
    await retry.resolve({ error: { code: "server.unavailable" } }, 503);
    expect(digits).toHaveValue("654321");
    expect(digits).not.toHaveAttribute("aria-invalid", "true");
  });

  it("supports labelled fields and keyboard submission, preserves input on failed verification and honors resend time", async () => {
    vi.useFakeTimers();
    const first = deferred();
    const verify = deferred();
    const retry = deferred();
    const request = open().mockReturnValueOnce(first.promise).mockReturnValueOnce(verify.promise)
      .mockReturnValueOnce(retry.promise);
    const email = sheet().getByRole("textbox", { name: "邮箱地址" });
    const digits = sheet().getByRole("textbox", { name: "邮箱验证码" });
    expect(email).toHaveAttribute("autocomplete", "email");
    expect(digits).toHaveAttribute("autocomplete", "one-time-code");
    expect(digits).not.toHaveAttribute("maxlength");
    setAddress(b);
    fireEvent.keyDown(email, { key: "Enter", isComposing: true });
    expect(request).not.toHaveBeenCalled();
    fireEvent.keyDown(email, { key: "Enter" });
    await first.resolve({ ...challenge, cooldownSec: 45, resendAfterSeconds: undefined });
    expect(digits).toHaveFocus();
    fireEvent.change(digits, { target: { value: "12-3456" } });
    expect(digits).toHaveValue("123456");
    fireEvent.submit(digits.closest("form")!);
    await verify.resolve({ bound: false });
    expect(sheet().getByRole("alert")).toHaveTextContent("未能确认绑定");
    expect(useWorkspaceStore.getState().boundEmail).toBe("");
    expect(email).toHaveValue(b);
    expect(digits).toHaveValue("123456");
    act(() => { vi.advanceTimersByTime(44_000); });
    expect(sheet().getByText("1 秒后重发")).toBeDisabled();
    act(() => { vi.advanceTimersByTime(1_000); });
    send();
    await retry.resolve({ ...challenge, challengeId: "replacement" });
    expect(digits).toHaveValue("");
    expect(sheet().getByText("确认绑定")).toBeDisabled();
    expect(sheet().queryByRole("alert")).toBeNull();
  });

  it("does not show sent or start a timer without a challenge, and lets the server limit retries", async () => {
    const first = deferred();
    const retry = deferred();
    const request = open().mockReturnValueOnce(first.promise).mockReturnValueOnce(retry.promise);
    setAddress("broken");
    send();
    expect(sheet().getByRole("alert")).toHaveTextContent("有效的邮箱地址");
    expect(request).not.toHaveBeenCalled();
    setAddress(a);
    send();
    await first.resolve({});
    expect(sheet().getByRole("alert")).toHaveTextContent("未能获取验证码");
    expect(sheet().getByText("确认绑定")).toBeDisabled();
    send();
    await retry.resolve({ error: { code: "v1.rate_limited", message: "请等待 60 秒后再重新获取验证码" } }, 429);
    expect(sheet().getByRole("alert")).toHaveTextContent("请等待 60 秒");
    expect(sheet().getByText("确认绑定")).toBeDisabled();
    expect(request).toHaveBeenCalledTimes(2);
  });
});
