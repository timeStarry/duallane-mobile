import { nativeBridge } from "@/native/bridge";
import { NATIVE_UPGRADE_CODE } from "@/shared/native-upgrade";

export type WorkspaceConnection = "connected" | "reconnecting" | "offline";

interface RealtimeCallbacks {
  authenticated: () => boolean;
  status: (value: WorkspaceConnection) => void;
  applyEvent: (event: Record<string, unknown>) => void;
  snapshotRequired: () => void;
}

// WebView and native notifications share one transport. While visible, this
// subscriber owns deadlines and retries, and keeps its own delivered cursor.
export function createWorkspaceRealtime(callbacks: RealtimeCallbacks) {
  let socket: ReturnType<typeof nativeBridge.connectSocket> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cursor = 0;
  let retries = 0;

  function clearTimer() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  }

  function disconnect() {
    clearTimer();
    const previous = socket;
    socket = undefined;
    previous?.close();
  }

  function stop() {
    disconnect();
    cursor = 0;
    retries = 0;
  }

  function retry(upgradeRequired = false) {
    disconnect();
    if (!callbacks.authenticated()) return;
    if (upgradeRequired || retries >= 4) {
      callbacks.status("offline");
      return;
    }
    callbacks.status("reconnecting");
    timer = setTimeout(open, 1600 * 2 ** retries);
    retries += 1;
  }

  function connected() {
    clearTimer();
    retries = 0;
    callbacks.status("connected");
  }

  function open() {
    clearTimer();
    if (!callbacks.authenticated()) return;
    try {
      const handle = nativeBridge.connectSocket("/ws/workspace", true, {
        onOpen: () => {
          if (socket !== handle) return;
          clearTimer();
          timer = setTimeout(() => {
            if (socket === handle) retry();
          }, 3800);
          handle.send(JSON.stringify({ type: "hello", version: 1, lastSeq: cursor }));
        },
        onMessage: (text) => {
          if (socket !== handle) return;
          let frame: Record<string, unknown>;
          try {
            frame = JSON.parse(text) as Record<string, unknown>;
          } catch {
            return;
          }
          if (!frame) return;
          if (frame.type === "ready") {
            // A replay head is not proof that every intervening event arrived.
            if (frame.replayCount === 0 && typeof frame.currentSeq === "number") {
              cursor = Math.max(cursor, frame.currentSeq);
            }
            connected();
          } else if (frame.type === "sync.required") {
            stop();
            callbacks.snapshotRequired();
          } else if (frame.type === "event" && frame.event && typeof frame.event === "object") {
            const event = frame.event as Record<string, unknown>;
            const seq = Number(event.seq || 0);
            if (seq > 0 && seq <= cursor) return;
            connected();
            callbacks.applyEvent(event);
            if (socket === handle && seq > cursor) cursor = seq;
          }
        },
        onError: (code) => {
          if (socket === handle) retry(code === NATIVE_UPGRADE_CODE);
        },
        onClose: () => {
          if (socket === handle) retry();
        },
      });
      socket = handle;
      // A failed native dial may never reach onOpen or emit a terminal frame.
      timer = setTimeout(() => {
        if (socket === handle) retry();
      }, 12_000);
    } catch {
      retry();
    }
  }

  return {
    get deliveredSeq() { return cursor; },
    start(head: number) {
      disconnect();
      retries = 0;
      cursor = Math.max(cursor, Math.trunc(head || 0));
      callbacks.status("reconnecting");
      open();
    },
    stop,
  };
}
