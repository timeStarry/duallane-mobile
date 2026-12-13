import { StrictMode } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nativeBridge } from "@/native/bridge";
import { EntryScreen } from "@/screens/EntryScreen";
import { useNavStore } from "@/store/nav-store";
import { useWorkspaceStore } from "@/store/workspace-store";

const origin = "https://workspace.example.test";
const notice = "登录已失效，请重新登录。";

function installBridge(pending: unknown, authenticated = false) {
  let apiOrigin = origin;
  const acknowledgeLoginNotice = vi.fn((expectedOrigin: string) => {
    if (apiOrigin === expectedOrigin) pending = false;
  });
  Object.defineProperty(window, "DualLaneNative", { configurable: true, value: {
    getBootstrapInfo: () => JSON.stringify({ apiOrigin, authenticated, loginNotice: pending }),
    acknowledgeLoginNotice,
    setCanGoBack: vi.fn(),
    setApiOrigin: (next: string) => {
      apiOrigin = next;
      pending = false;
      return JSON.stringify({ ok: true, apiOrigin });
    },
  } });
  return acknowledgeLoginNotice;
}

describe("Android sign-in notices", () => {
  beforeEach(() => {
    useNavStore.setState(useNavStore.getInitialState());
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState());
  });

  afterEach(() => {
    cleanup();
    delete window.DualLaneNative;
    vi.restoreAllMocks();
  });

  it("acknowledges a cold-start rejection only after the sign-in page appears", async () => {
    const acknowledge = installBridge(true);
    nativeBridge.getSessionSnapshot();
    await useWorkspaceStore.getState().bootstrapWorkspace();
    expect(acknowledge).not.toHaveBeenCalled();
    const page = render(<StrictMode><EntryScreen /></StrictMode>);
    expect(screen.getByRole("status")).toHaveTextContent(notice);
    expect(acknowledge).toHaveBeenCalledOnce();
    expect(acknowledge).toHaveBeenCalledWith(origin);
    fireEvent.click(screen.getByRole("button", { name: "邮箱验证码" }));
    expect(screen.getAllByText(notice)).toHaveLength(1);
    page.unmount();
    render(<EntryScreen />);
    expect(screen.queryByText(notice)).toBeNull();
  });

  it("does not carry a previous server's notice into a new login", () => {
    installBridge(true);
    render(<EntryScreen />);
    expect(screen.getByText(notice)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "服务器设置" }));
    fireEvent.change(screen.getByLabelText("服务器地址"), { target: { value: "https://other.example.test" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(screen.queryByText(notice)).toBeNull();
  });

  it("leaves an ordinary connection failure unchanged on an older host", () => {
    Object.defineProperty(window, "DualLaneNative", { configurable: true, value: {
      getBootstrapInfo: () => JSON.stringify({ apiOrigin: origin, authenticated: false }),
    } });
    useWorkspaceStore.setState({ statusError: "网络暂不可用" });
    render(<EntryScreen />);
    expect(screen.getByRole("alert")).toHaveTextContent("网络暂不可用");
    expect(screen.queryByText(notice)).toBeNull();
  });

  it.each([
    { pending: undefined, authenticated: false },
    { pending: false, authenticated: false },
    { pending: "true", authenticated: false },
    { pending: true, authenticated: true },
  ])("ignores a missing or inapplicable notice ($pending, $authenticated)", ({ pending, authenticated }) => {
    const acknowledge = installBridge(pending, authenticated);
    render(<EntryScreen />);
    expect(screen.queryByText(notice)).toBeNull();
    expect(acknowledge).not.toHaveBeenCalled();
  });
});
