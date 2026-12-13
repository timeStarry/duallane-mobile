import { afterEach, describe, expect, it, vi } from "vitest";
import { nativeBridge } from "@/native/bridge";
import { isMobileWritePending } from "@/shared/activity";

const installBridge = (handle: string, onChoose?: () => void) => {
  const choose = vi.fn((id: string) => {
    onChoose?.();
    window.__duallaneResolveCall!(id, true, JSON.stringify({ handle }));
  });
  const finish = vi.fn((id: string, _handle: string, data: string | null) => {
    window.__duallaneResolveCall!(id, true, JSON.stringify({ saved: data !== null }));
  });
  window.DualLaneNative = {
    choosePrivateFileDestination: choose,
    finishPrivateFileExport: finish,
  } as unknown as NonNullable<typeof window.DualLaneNative>;
  return { choose, finish };
};

describe("local private file export", () => {
  afterEach(() => {
    delete window.DualLaneNative;
    vi.unstubAllGlobals();
    expect(isMobileWritePending()).toBe(false);
  });

  it("only reads a Blob after an explicit choice and consumes its handle once", async () => {
    const { choose, finish } = installBridge("chosen");
    const read = vi.fn().mockResolvedValue({ blob: () => new Blob([new Uint8Array([1, 2, 3])]) });
    vi.stubGlobal("fetch", read);
    expect(await nativeBridge.savePrivateFile("blob:local", "../file\u202e.txt", () => true)).toBe(true);
    expect(choose).toHaveBeenCalledWith(expect.any(String), "file.txt");
    expect(read).toHaveBeenCalledWith("blob:local");
    expect(finish).toHaveBeenCalledExactlyOnceWith(expect.any(String), "chosen", "AQID");
  });

  it("never fetches a remote URL, a cancelled destination or a file from a previous room", async () => {
    const read = vi.fn();
    vi.stubGlobal("fetch", read);
    const cancelled = installBridge("");
    expect(await nativeBridge.savePrivateFile("https://invalid.test/file", "file", () => true)).toBe(false);
    expect(cancelled.choose).not.toHaveBeenCalled();
    expect(await nativeBridge.savePrivateFile("blob:local", "file", () => true)).toBe(false);
    expect(cancelled.finish).not.toHaveBeenCalled();
    let current = true;
    const stale = installBridge("stale", () => { current = false; });
    expect(await nativeBridge.savePrivateFile("blob:local", "file", () => current)).toBe(false);
    expect(stale.finish).toHaveBeenCalledExactlyOnceWith(expect.any(String), "stale", null);
    expect(read).not.toHaveBeenCalled();
  });

  it("explains that an older native shell needs an update", async () => {
    window.DualLaneNative = {} as NonNullable<typeof window.DualLaneNative>;
    expect(nativeBridge.canSavePrivateFile()).toBe(false);
    await expect(nativeBridge.savePrivateFile("blob:local", "file", () => true)).rejects.toThrow(/更新安装包/);
  });
});
