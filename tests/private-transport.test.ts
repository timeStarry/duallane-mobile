import { afterEach, describe, expect, it, vi } from "vitest";
import { nativeBridge } from "@/native/bridge";
import {
  connectP2PRoomTransport, deriveAesKey, encryptP2PBytes, generateRoomKeyString,
  parseP2PInviteInput, P2P_FILE_CHUNK_BYTES, toBase64Url,
} from "@/shared/p2p-crypto";

async function connected() {
  const { key } = await deriveAesKey(await generateRoomKeyString());
  const send = vi.fn();
  const socket = vi.spyOn(nativeBridge, "connectSocket").mockReturnValue({ send, close: vi.fn() });
  const callbacks = {
    onPresenceChange: vi.fn(), onIncomingChat: vi.fn(), onIncomingFile: vi.fn(),
    onDeliveryAck: vi.fn(), onKeyMismatch: vi.fn(), onPeerChanged: vi.fn(),
  };
  const transport = connectP2PRoomTransport("test-room", key, callbacks);
  const listener = socket.mock.calls[0][2];
  const peers = (id: string) => listener.onMessage?.(JSON.stringify({
    type: "system", event: "joined", peerId: "self", peers: [{ id: "self" }, { id }],
  }));
  const secure = async (content: Record<string, unknown>) => {
    const envelope = await encryptP2PBytes(key, JSON.stringify(content));
    listener.onMessage?.(JSON.stringify({ type: "secure", v: 1, channel: "ws-chat", ...envelope }));
  };
  listener.onOpen?.();
  peers("initial");
  return { transport, send, callbacks, peers, secure };
}

describe("private WS envelope lifecycle", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it("accepts the room secret exclusively from the fragment", () => {
    expect(parseP2PInviteInput("/direct/x?k=example")).toBeNull();
    expect(parseP2PInviteInput("/direct/x#k=example")?.roomId).toBe("x");
  });

  it("stops an in-flight file when another peer takes the same room slot", async () => {
    const { transport, send, peers, callbacks } = await connected();
    send.mockImplementationOnce(() => peers("replacement"));
    const sent = await transport.sendFile({
      id: "out", author: "直连访客", fileName: "私人文件.txt", mimeType: "text/plain",
      bytes: new Uint8Array(P2P_FILE_CHUNK_BYTES + 7), at: new Date().toISOString(),
    });
    expect(sent).toBe(false);
    expect(callbacks.onPeerChanged).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][0]).not.toContain("私人文件");
    transport.close();
  });

  it("accepts a valid transfer but rejects invalid chunk lengths and duplicate indexes", async () => {
    const create = vi.fn(() => "blob:test");
    vi.stubGlobal("URL", class extends URL { static createObjectURL = create; });
    const { transport, callbacks, secure } = await connected();
    for (const id of ["short", "complete"]) {
      await secure({
        kind: "file-start", id, author: "对方", fileName: "附件", mimeType: "text/html",
        byteSize: 2, totalChunks: 1, at: new Date().toISOString(),
      });
      const data = toBase64Url(new Uint8Array(id === "short" ? 1 : 2));
      await secure({ kind: "file-chunk", id, index: 0, data });
      await secure({ kind: "file-chunk", id, index: 0, data });
      await secure({ kind: "file-end", id });
    }
    await secure({ kind: "chat-ack", messageId: "flush" });
    await vi.waitFor(() => expect(callbacks.onDeliveryAck).toHaveBeenCalledWith("flush"));
    expect(callbacks.onIncomingFile).toHaveBeenCalledOnce();
    expect(callbacks.onIncomingFile.mock.calls[0][0].id).toBe("complete");
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ type: "application/octet-stream", size: 2 }));
    transport.close();
  });
});
