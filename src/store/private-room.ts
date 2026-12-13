import { nativeBridge } from "@/native/bridge";
import { beginMobileWrite } from "@/shared/activity";
import {
  buildP2PShareUrl,
  connectP2PRoomTransport,
  createRemoteP2PRoom,
  createSafeP2PBlobUrl,
  deriveAesKey,
  generateRoomKeyString,
  P2P_MAX_FILE_BYTES,
  type P2PChatMessage,
  type P2PRoomSession,
  type P2PRoomTransport,
} from "@/shared/p2p-crypto";
import { useNavStore } from "./nav-store";

export interface PrivateRoomState {
  p2pEpoch: number;
  p2pRoom: P2PRoomSession | null;
  p2pMessages: P2PChatMessage[];
  p2pDraft: string;
  getP2PReadingOffset: (scope: number) => number | null;
  setP2PReadingOffset: (scope: number, top: number | null) => void;
  createP2PRoom: () => Promise<string>;
  joinP2PRoom: (roomId: string, keyStr: string) => Promise<void>;
  leaveP2PRoom: () => void;
  setP2PDraft: (text: string) => void;
  sendP2PMessage: (text: string, replyToId?: string) => Promise<void>;
  pickP2PFile: (mode: "image" | "file") => Promise<void>;
  sendP2PPickedFile: (id: string, fileName: string, mimeType: string, caption?: string) => Promise<void>;
}

const guest = "直连访客";

// Restrict this slice to the private room. It has no Workspace profile, API,
// drafts or persistence, even when its host is already signed in.
export function createPrivateRoom(
  set: (patch: Partial<PrivateRoomState>) => void,
  get: () => PrivateRoomState
): PrivateRoomState {
  let transport: P2PRoomTransport | null = null;
  let epoch = 0;
  let opening = 0;
  let peerEpoch = 0;
  let draftRevision = 0;
  // Null follows the latest message. Zero means the reader scrolled to the top.
  // Keep scroll events local to this room, outside persisted state and subscriptions.
  let readingOffset: number | null = null;

  const leaveP2PRoom = () => {
    opening++;
    epoch++;
    peerEpoch++;
    readingOffset = null;
    const previous = transport;
    transport = null;
    previous?.close();
    const nav = useNavStore.getState();
    if (nav.pendingDirectInvite) nav.setPendingDirectInvite(null);
    if (nav.directPanel) nav.setDirectPanel(null);
    for (const { attachment } of get().p2pMessages) {
      if (!attachment) continue;
      if (nav.lightboxMedia?.src === attachment.blobUrl) nav.setLightboxMedia(null);
      URL.revokeObjectURL(attachment.blobUrl);
    }
    set({ p2pEpoch: epoch, p2pRoom: null, p2pMessages: [], p2pDraft: "" });
  };

  const connected = () => transport && transport.isOpen() && get().p2pRoom?.status === "peer_connected"
    ? transport
    : null;

  const updateDelivery = (id: string, status: "delivered" | "sent" | "failed") => {
    const messages = get().p2pMessages;
    const index = messages.findIndex((m) => m.isOwn && m.id === id);
    if (index < 0 || messages[index].deliveryStatus === "delivered") return;
    const next = messages.slice();
    next[index] = { ...messages[index], deliveryStatus: status };
    set({ p2pMessages: next });
  };

  const connect = (
    roomId: string, shareUrl: string, { key, fingerprint }: Awaited<ReturnType<typeof deriveAesKey>>, scope: number,
  ) => {
    if (epoch !== scope) return;
    set({
      p2pRoom: {
        roomId,
        keyFingerprint: fingerprint,
        connectedPeers: 1,
        remotePeerCount: 0,
        status: "connecting",
        shareUrl,
      },
    });
    const receive = (message: P2PChatMessage) => {
      const messages = get().p2pMessages;
      if (epoch !== scope || messages.some((m) => m.id === message.id)) {
        if (message.attachment) URL.revokeObjectURL(message.attachment.blobUrl);
        return;
      }
      nativeBridge.haptic("light");
      set({ p2pMessages: [...messages, message] });
    };
    const socket = connectP2PRoomTransport(roomId, key, {
      onPeerChanged: () => { if (epoch === scope) peerEpoch++; },
      onPresenceChange: (update) => {
        const room = get().p2pRoom;
        if (epoch !== scope || !room) return;
        if (room.status === "peer_connected" && update.status !== room.status) peerEpoch++;
        set({ p2pRoom: { ...room, ...update, errorMessage: update.errorMessage } });
      },
      onIncomingChat: (msg) => receive({
        id: msg.id, senderName: msg.author, isOwn: false, text: msg.body, replyToId: msg.replyToId,
        createdAt: msg.at, deliveryStatus: "delivered", reactions: {},
      }),
      onIncomingFile: (file) => receive({
        id: file.id, senderName: file.author, isOwn: false, text: file.caption, attachment: file.attachment,
        createdAt: file.at, deliveryStatus: "delivered", reactions: {},
      }),
      onDeliveryAck: (id) => {
        if (epoch === scope) updateDelivery(id, "delivered");
      },
      onKeyMismatch: () => {
        const room = get().p2pRoom;
        if (epoch === scope && room) set({ p2pRoom: { ...room, keyMismatchWarning: true } });
      },
    });
    if (epoch === scope) transport = socket;
    else socket.close();
  };

  const openRoom = async (invite?: { roomId: string; keyStr: string }) => {
    const request = ++opening;
    const finish = beginMobileWrite();
    try {
      const roomId = invite?.roomId ?? (await createRemoteP2PRoom()).roomId;
      if (request !== opening) return "";
      if (!/^[A-Za-z0-9_-]+$/.test(roomId)) throw new Error("房间地址无效");
      const keyStr = invite?.keyStr ?? await generateRoomKeyString();
      if (request !== opening) return "";
      const shareUrl = buildP2PShareUrl(roomId, keyStr);
      if (get().p2pRoom?.shareUrl === shareUrl) return shareUrl;
      // Keep the current transport, previews and draft through validation.
      const derived = await deriveAesKey(keyStr);
      if (request !== opening) return "";
      leaveP2PRoom();
      const scope = epoch;
      connect(roomId, shareUrl, derived, scope);
      return epoch === scope ? shareUrl : "";
    } finally {
      finish();
    }
  };

  return {
    p2pEpoch: 0,
    p2pRoom: null,
    p2pMessages: [],
    p2pDraft: "",
    leaveP2PRoom,
    getP2PReadingOffset: (scope) => scope === epoch ? readingOffset : null,
    setP2PReadingOffset: (scope, top) => {
      if (scope === epoch) readingOffset = top;
    },

    createP2PRoom: () => openRoom(),

    joinP2PRoom: async (roomId, keyStr) => {
      await openRoom({ roomId, keyStr });
    },

    setP2PDraft: (p2pDraft) => {
      draftRevision++;
      set({ p2pDraft });
    },

    sendP2PMessage: async (text, replyToId) => {
      const body = text.trim();
      const socket = connected();
      if (!body || !socket) return;
      const scope = epoch;
      const id = `p2p_${crypto.randomUUID()}`;
      const at = new Date().toISOString();
      const draft = get().p2pDraft;
      const consume = draft === text;
      const revision = ++draftRevision;
      readingOffset = null;
      set({
        p2pMessages: [...get().p2pMessages, {
          id, senderName: guest, isOwn: true, text: body, replyToId, createdAt: at,
          deliveryStatus: "sending", reactions: {},
        }],
        p2pDraft: consume ? "" : draft,
      });
      const sent = await socket.sendChat({ id, author: guest, body, at, replyToId }).catch(() => false);
      if (epoch !== scope) return;
      updateDelivery(id, sent ? "sent" : "failed");
      if (!sent && consume && revision === draftRevision &&
          get().p2pMessages.some((m) => m.id === id && m.deliveryStatus === "failed")) {
        set({ p2pDraft: draft });
      }
    },

    pickP2PFile: async (mode) => {
      const socket = connected();
      if (!socket) return;
      const peer = peerEpoch;
      const files = await nativeBridge.pickMedia(mode, false);
      try {
        const file = files[0];
        if (!file || peer !== peerEpoch || socket !== connected()) return;
        if (file.size > P2P_MAX_FILE_BYTES) {
          useNavStore.getState().showToast("直连单个文件不能超过 8 MiB", "warning");
          return;
        }
        await get().sendP2PPickedFile(file.id, file.name, file.mimeType);
      } finally {
        for (const file of files) nativeBridge.releasePickedFile(file);
      }
    },

    sendP2PPickedFile: async (pickedFileId, fileName, mimeType, caption) => {
      const socket = connected();
      if (!socket) return;
      const peer = peerEpoch;
      const bytes = await nativeBridge.readPickedFileBytes(pickedFileId);
      if (peer !== peerEpoch || socket !== connected()) return;
      if (bytes.byteLength > P2P_MAX_FILE_BYTES) {
        useNavStore.getState().showToast("直连单个文件不能超过 8 MiB", "warning");
        return;
      }
      const id = `p2pf_${crypto.randomUUID()}`;
      const at = new Date().toISOString();
      const blobUrl = createSafeP2PBlobUrl(bytes, mimeType);
      readingOffset = null;
      set({
        p2pMessages: [...get().p2pMessages, {
          id, senderName: guest, isOwn: true, text: caption || "", createdAt: at,
          deliveryStatus: "sending", reactions: {},
          attachment: { fileName, mimeType, byteSize: bytes.byteLength, blobUrl },
        }],
      });
      const sent = await socket.sendFile({ id, author: guest, fileName, mimeType, bytes, caption, at }).catch(() => false);
      if (socket === transport) updateDelivery(id, sent ? "sent" : "failed");
    },
  };
}
