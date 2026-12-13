import type { NativeSessionSnapshot } from "@/native/bridge";

type CacheKind = "shell" | "messages" | "drafts" | "msg-collapse-overrides";

export function workspaceCacheOwner(snapshot: NativeSessionSnapshot, userId: string): string {
  return JSON.stringify([snapshot.apiOrigin, snapshot.cacheSessionId || "", userId]);
}

function storageKey(kind: CacheKind): string {
  return `duallane:mobile:${kind}:v2`;
}

// A device can switch servers and accounts without changing WebView origin.
// Unscoped v1 data cannot prove ownership and must never be adopted on login.
export function readWorkspaceCache(kind: CacheKind, owner: string): unknown {
  if (!owner) return null;
  try {
    const record = JSON.parse(window.localStorage.getItem(storageKey(kind)) || "null");
    return record?.owner === owner ? record.value : null;
  } catch {
    return null;
  }
}

export function readVerifiedShell(snapshot: NativeSessionSnapshot): unknown {
  if (!snapshot.authenticated || !snapshot.cacheSessionId) return null;
  try {
    const record = JSON.parse(window.localStorage.getItem(storageKey("shell")) || "null");
    const userId = record?.value?.currentUser?.id;
    return typeof userId === "string" && userId && record.owner === workspaceCacheOwner(snapshot, userId)
      ? record.value
      : null;
  } catch {
    return null;
  }
}

export function writeWorkspaceCache(kind: CacheKind, owner: string, value: unknown): void {
  if (!owner) return;
  try {
    window.localStorage.setItem(storageKey(kind), JSON.stringify({ owner, value }));
  } catch {
    // A private window or storage quota must not interrupt an in-memory session.
  }
}

export function clearWorkspaceCache(): void {
  const kinds: CacheKind[] = ["shell", "messages", "drafts", "msg-collapse-overrides"];
  try {
    for (const kind of kinds) {
      window.localStorage.removeItem(storageKey(kind));
      window.localStorage.removeItem(`duallane:mobile:${kind}:v1`);
    }
    window.localStorage.removeItem("duallane:v1:emote-tab-order");
    window.localStorage.removeItem("duallane:mobile:recent-emojis:v1");
  } catch {
    // Losing access to browser storage cannot block logout.
  }
}
