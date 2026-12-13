import { afterEach, describe, expect, it, vi } from "vitest";
import { nativeBridge } from "@/native/bridge";
import { isMobileWritePending } from "@/shared/activity";

const install = (save?: (id: string, attachment: string, name: string) => void) => {
  window.DualLaneNative = {
    getBootstrapInfo: () => JSON.stringify({ authenticated: true, versionCode: 10100, apiOrigin: "https://local.invalid" }),
    saveWorkspaceAttachment: save,
  } as unknown as NonNullable<typeof window.DualLaneNative>;
};

describe("authenticated Workspace attachment export", () => {
  afterEach(() => {
    delete window.DualLaneNative;
    vi.restoreAllMocks();
    expect(isMobileWritePending()).toBe(false);
  });

  it("calls the native host with an attachment id and a suggested file name only", async () => {
    const choose = vi.fn((id: string) => {
      expect(isMobileWritePending()).toBe(true);
      window.__duallaneResolveCall!(id, true, JSON.stringify({ saved: true }));
    });
    install(choose);
    const external = vi.spyOn(nativeBridge, "openExternalUrl");
    expect(await nativeBridge.saveWorkspaceAttachment("att_1-a", "../附件\u202e.pdf")).toBe(true);
    expect(choose).toHaveBeenCalledExactlyOnceWith(expect.any(String), "att_1-a", "附件.pdf");
    expect(external).not.toHaveBeenCalled();
  });

  it("separates cancellation, permission errors, and missing host support", async () => {
    const external = vi.spyOn(nativeBridge, "openExternalUrl");
    install((id) => window.__duallaneResolveCall!(id, true, JSON.stringify({ saved: false })));
    expect(await nativeBridge.saveWorkspaceAttachment("a", "file")).toBe(false);
    install((id) => window.__duallaneResolveCall!(id, false, "没有下载权限"));
    await expect(nativeBridge.saveWorkspaceAttachment("a", "file")).rejects.toThrow("没有下载权限");
    install();
    await expect(nativeBridge.saveWorkspaceAttachment("a", "file")).rejects.toThrow(/更新.*安装包/);
    expect(external).not.toHaveBeenCalled();
  });

  it("never accepts an arbitrary URL, path, query or encoded traversal", async () => {
    const choose = vi.fn();
    install(choose);
    for (const bad of ["", "..", "/file", "a\\b", "a#b", "a?b", "x%2fy", "https://invalid.test", "a\n"]) {
      await expect(nativeBridge.saveWorkspaceAttachment(bad, "file")).rejects.toThrow(/附件/);
    }
    expect(choose).not.toHaveBeenCalled();
  });

  it("uses a same-origin URL in browser debug mode", async () => {
    const clicked: HTMLAnchorElement[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { clicked.push(this); });
    expect(await nativeBridge.saveWorkspaceAttachment("att-1", "文档.txt")).toBe(true);
    const link = clicked[0];
    expect(link.origin).toBe(window.location.origin);
    expect(link.pathname).toBe("/api/workspace/files/att-1/download");
    expect(link.download).toBe("文档.txt");
  });
});
