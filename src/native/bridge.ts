import { isPreviewableImageMimeType } from "@/shared/workspace-image";
import { beginMobileWrite } from "@/shared/activity";
import { isNativeBusinessPath, nativeUpgradeRequired, NATIVE_POLICY_REFRESH, NATIVE_UPGRADE_CODE, NATIVE_VERSION_HEADER, readNativeUpgradePolicy, recordNativeUpgradeResponse } from "@/shared/native-upgrade";

export interface NativeHttpResponse {
  status: number;
  ok: boolean;
  bodyText: string;
  headers?: Record<string, string>;
}

export interface PickedNativeFile {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  previewDataUrl?: string;
}

export interface NativeSessionSnapshot {
  authenticated: boolean;
  loginNotice?: boolean;
  cacheSessionId?: string;
  apiOrigin: string;
  appVersion: string;
  nativeVersion?: string;
  versionCode: number;
  otaActive?: boolean;
  otaBundleId?: string;
  platform: string;
  systemTheme?: "light" | "dark";
}

export interface NativeUpdateProgressEvent {
  kind: "ota" | "apk";
  phase: "downloading" | "verifying" | "ready";
  percent: number;
  downloadedBytes: number;
  totalBytes: number;
}

export interface BackgroundPushStatus {
  keepAliveEnabled: boolean;
  notificationsGranted: boolean;
  notificationSettingsOnly?: boolean;
  ignoringBatteryOptimizations: boolean;
}

export interface NotificationContextPayload {
  cacheSessionId?: string;
  currentUserId: string;
  currentUserDisplayName: string;
  muteMap: Record<string, "all" | "mentions" | "muted">;
  memberNames: Record<string, string>;
  convTitles?: Record<string, string>;
  convKinds?: Record<string, string>;
}

interface RawAndroidBridge {
  getBootstrapInfo(): string;
  acknowledgeLoginNotice?(expectedOrigin: string): void;
  setApiOrigin(origin: string): string;
  startGitHubOAuth(inviteCode: string): void;
  loginWithEmailCode(callId: string, email: string, challengeId: string, code: string): void;
  logout(): void;
  httpRequest(callId: string, method: string, path: string, headersJson: string, bodyText: string): void;
  pickMedia(callId: string, mode: "image" | "file", multiple: boolean): void;
  uploadConversationFile(callId: string, conversationId: string, pickedFileId: string): void;
  uploadTextAttachment?(
    callId: string,
    conversationId: string,
    fileName: string,
    content: string
  ): void;
  uploadCustomEmote(callId: string, pickedFileId: string, collectionId: string, addToLibrary: boolean): void;
  uploadBinaryAvatar(callId: string, targetPath: string, pickedFileId: string): void;
  readPickedFileBase64(callId: string, pickedFileId: string): void;
  releasePickedFile?(pickedFileId: string): void;
  saveWorkspaceAttachment?(callId: string, attachmentId: string, fileName: string): void;
  choosePrivateFileDestination?(callId: string, fileName: string): void;
  finishPrivateFileExport?(callId: string, handle: string, base64: string | null): void;
  wsConnect(socketId: string, path: string, authenticated: boolean): void;
  wsSend(socketId: string, data: string): void;
  wsClose(socketId: string): void;
  syncNotificationContext?(json: string): void;
  clearConversationNotification?(conversationId: string): void;
  getBackgroundPushStatus?(): string;
  setKeepAliveEnabled?(enabled: boolean): string;
  requestIgnoreBatteryOptimizations?(): void;
  requestNotificationPermission?(): void;
  haptic(kind: "light" | "medium" | "heavy" | "selection"): void;
  shareText(title: string, text: string): void;
  dismissTextSelection?(): void;
  copyText(text: string): void;
  openExternalUrl(url: string): void;
  syncSystemBars(mode: "light" | "dark", bgHex: string): void;
  setCanGoBack(canGoBack: boolean): void;
  prefetchMedia?(urlsJson: string): void;
  markBundleHealthy?(): void;
  downloadAndStageOta?(
    callId: string,
    url: string,
    sha256: string,
    version: string,
    bundleId: string,
    minNativeVersionCode: number
  ): void;
  applyStagedOta?(): void;
  rollbackOta?(): void;
  downloadAndInstallApk?(callId: string, url: string, sha256: string, version: string): void;
  installPendingApk?(callId: string): void;
}

declare global {
  interface Window {
    DualLaneNative?: RawAndroidBridge;
    __duallaneResolveCall?: (callId: string, ok: boolean, payloadJson: string) => void;
    __duallaneOnWsEvent?: (socketId: string, eventType: "open" | "message" | "close" | "error" | "session.expired", payload: string) => void;
    __duallaneOnOAuthResult?: (ok: boolean, errorMsg: string) => void;
    __duallaneOnDeepLink?: (url: string) => void;
    __duallaneOnBackPressed?: () => void;
    __duallaneSetInsets?: (safeTop: number, safeBottom: number, imeHeight: number) => void;
    __duallaneOnSystemTheme?: (mode: string) => void;
    __duallaneOnUpdateProgress?: (payloadJson: string) => void;
    __duallaneOnAppResumed?: () => void;
  }
}

type PendingCall = {
  resolve: (val: unknown) => void;
  reject: (err: Error) => void;
};

const pendingCalls = new Map<string, PendingCall>();

type WsListener = {
  onOpen?: () => void;
  onMessage?: (data: string) => void;
  onClose?: () => void;
  onError?: (err: string) => void;
};

const wsListeners = new Map<string, WsListener>();
const browserSockets = new Map<string, WebSocket>();
const browserPickedFiles = new Map<string, File>();

let oauthListeners: Array<(res: { ok: boolean; error?: string }) => void> = [];
const sessionExpiredListeners = new Set<(session: NativeSessionSnapshot) => void>();
let initialLink: { url: string; origin: string; login?: string } | undefined;
let deepLinkListeners: Array<(url: string) => void> = [];
let systemThemeListeners: Array<(mode: "light" | "dark") => void> = [];
let updateProgressListeners: Array<(ev: NativeUpdateProgressEvent) => void> = [];
let appResumeListeners: Array<() => void> = [];
let backPressHandler: (() => boolean) | null = null;

function ensureGlobalCallbacks() {
  if (typeof window === "undefined") return;

  if (!window.__duallaneResolveCall) {
    window.__duallaneResolveCall = (callId, ok, payloadJson) => {
      const entry = pendingCalls.get(callId);
      if (!entry) return;
      pendingCalls.delete(callId);
      if (!ok) {
        entry.reject(new Error(payloadJson || "Native call failed"));
        return;
      }
      try {
        entry.resolve(payloadJson ? JSON.parse(payloadJson) : {});
      } catch {
        entry.resolve(payloadJson);
      }
    };
  }

  if (!window.__duallaneOnWsEvent) {
    window.__duallaneOnWsEvent = (socketId, eventType, payload) => {
      if (eventType === "session.expired") {
        try {
          const { apiOrigin, cacheSessionId } = JSON.parse(payload);
          if (typeof apiOrigin !== "string" || typeof cacheSessionId !== "string" || !cacheSessionId) return;
          const current = nativeBridge.getSessionSnapshot();
          checkNativeSessionAfterFailure({ ...current, apiOrigin, cacheSessionId }, current);
        } catch {
          // A malformed notification is not proof of expiry.
        }
        return;
      }
      const listener = wsListeners.get(socketId);
      if (!listener) return;
      if (eventType === "open") listener.onOpen?.();
      else if (eventType === "message") listener.onMessage?.(payload);
      else if (eventType === "close") {
        wsListeners.delete(socketId);
        listener.onClose?.();
      } else if (eventType === "error") {
        if (payload === NATIVE_UPGRADE_CODE) window.dispatchEvent(new CustomEvent(NATIVE_POLICY_REFRESH));
        listener.onError?.(payload);
      }
    };
  }

  if (!window.__duallaneOnOAuthResult) {
    window.__duallaneOnOAuthResult = (ok, errorMsg) => {
      for (const cb of oauthListeners) {
        cb({ ok, error: errorMsg || undefined });
      }
    };
  }

  if (!window.__duallaneOnDeepLink) {
    window.__duallaneOnDeepLink = (url) => {
      if (!deepLinkListeners.length) {
        // onPageFinished may run before React has installed its listener.
        const session = nativeBridge.getSessionSnapshot();
        initialLink = { url, origin: session.apiOrigin, login: session.cacheSessionId };
        return;
      }
      for (const cb of deepLinkListeners) {
        cb(url);
      }
    };
  }

  if (!window.__duallaneOnBackPressed) {
    window.__duallaneOnBackPressed = () => {
      backPressHandler?.();
    };
  }

  if (!window.__duallaneSetInsets) {
    window.__duallaneSetInsets = (safeTop, safeBottom, imeHeight) => {
      const root = document.documentElement;
      root.style.setProperty("--safe-top", `${Math.max(0, safeTop)}px`);
      root.style.setProperty("--safe-bottom", `${Math.max(0, safeBottom)}px`);
      root.style.setProperty("--ime-height", `${Math.max(0, imeHeight)}px`);
    };
  }

  if (!window.__duallaneOnSystemTheme) {
    window.__duallaneOnSystemTheme = (rawMode) => {
      const mode: "light" | "dark" = rawMode === "dark" ? "dark" : "light";
      for (const cb of systemThemeListeners) {
        cb(mode);
      }
    };
  }

  if (!window.__duallaneOnUpdateProgress) {
    window.__duallaneOnUpdateProgress = (payloadJson) => {
      try {
        const parsed = JSON.parse(payloadJson) as NativeUpdateProgressEvent;
        for (const cb of updateProgressListeners) {
          cb(parsed);
        }
      } catch {
        // ignore malformed progress event
      }
    };
  }

  if (!window.__duallaneOnAppResumed) {
    window.__duallaneOnAppResumed = () => {
      for (const cb of appResumeListeners) {
        cb();
      }
    };
  }
}

ensureGlobalCallbacks();

function nextCallId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
}

function checkNativeSessionAfterFailure(before: NativeSessionSnapshot, current = nativeBridge.getSessionSnapshot()): void {
  // A business denial or a network failure alone never signs anyone out.
  // A failed bridge read has versionCode 0 and is not proof of expiry.
  if (current.authenticated || current.apiOrigin !== before.apiOrigin || !current.versionCode) return;
  for (const listener of sessionExpiredListeners) listener(before);
}

async function invokeNativeWrite<T>(fn: (callId: string) => void): Promise<T> {
  const snapshot = nativeBridge.getSessionSnapshot();
  if (nativeUpgradeRequired(snapshot.versionCode, readNativeUpgradePolicy(snapshot.apiOrigin))) {
    throw new Error("请安装新版 DualLane 后继续使用");
  }
  const release = beginMobileWrite();
  try {
    return await invokeNativeAsync<T>(fn);
  } catch (error) {
    checkNativeSessionAfterFailure(snapshot);
    throw error;
  } finally {
    release();
  }
}

function invokeNativeAsync<T>(fn: (callId: string) => void): Promise<T> {
  ensureGlobalCallbacks();
  const callId = nextCallId("nc");
  return new Promise<T>((resolve, reject) => {
    pendingCalls.set(callId, {
      resolve: resolve as (val: unknown) => void,
      reject,
    });
    try {
      fn(callId);
    } catch (err) {
      pendingCalls.delete(callId);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

function suggestedFileName(raw: string, fallback: string): string {
  return (raw.split(/[/\\]/).pop() || "")
    .replace(/[\p{Cc}\p{Cf}]/gu, "").replace(/^[. ]+|[. ]+$/g, "").slice(0, 120) || fallback;
}

const DEFAULT_ORIGIN = "https://duallane.tsio.top";
const BROWSER_ORIGIN_KEY = "duallane:mobile:api-origin";
const BROWSER_KEEPALIVE_KEY = "duallane:mobile:keepalive-enabled";

export function canonicalServerOrigin(raw: string): string | null {
  try {
    const address = new URL(raw.trim());
    if (address.username || address.password || address.search || address.hash || address.pathname.replace(/\/+$/, "")) return null;
    const local = ["127.0.0.1", "localhost", "10.0.2.2"].includes(address.hostname);
    if (address.protocol !== "https:" && !(local && address.protocol === "http:")) return null;
    return address.origin;
  } catch {
    return null;
  }
}

export const nativeBridge = {
  isNativeAndroid(): boolean {
    return typeof window !== "undefined" && Boolean(window.DualLaneNative);
  },

  getSessionSnapshot(): NativeSessionSnapshot {
    if (this.isNativeAndroid() && window.DualLaneNative) {
      try {
        const raw = JSON.parse(window.DualLaneNative.getBootstrapInfo()) as Partial<NativeSessionSnapshot>;
        return {
          authenticated: Boolean(raw.authenticated),
          ...(raw.authenticated === false && raw.loginNotice === true && { loginNotice: true }),
          cacheSessionId: typeof raw.cacheSessionId === "string" ? raw.cacheSessionId.trim() || undefined : undefined,
          apiOrigin: raw.apiOrigin || DEFAULT_ORIGIN,
          appVersion: raw.appVersion || "未知",
          nativeVersion: raw.nativeVersion || (!raw.otaActive ? raw.appVersion : "") || "未知",
          versionCode: Number.isSafeInteger(raw.versionCode) && Number(raw.versionCode) > 0 ? Number(raw.versionCode) : 0,
          otaActive: Boolean(raw.otaActive),
          otaBundleId: raw.otaBundleId ? String(raw.otaBundleId) : undefined,
          platform: raw.platform || "android",
          systemTheme:
            raw.systemTheme === "dark" || raw.systemTheme === "light"
              ? raw.systemTheme
              : undefined,
        };
      } catch {
        // Fallback below
      }
    }
    const storedOrigin =
      typeof window !== "undefined" ? window.localStorage.getItem(BROWSER_ORIGIN_KEY) : null;
    return {
      authenticated: false,
      apiOrigin: storedOrigin || DEFAULT_ORIGIN,
      appVersion: this.isNativeAndroid() ? "未知" : "1.2.0",
      nativeVersion: this.isNativeAndroid() ? "未知" : "1.2.0",
      versionCode: this.isNativeAndroid() ? 0 : 10200,
      otaActive: false,
      platform: this.isNativeAndroid() ? "android" : "web",
    };
  },

  acknowledgeLoginNotice(expectedOrigin: string): void {
    if (typeof window === "undefined") return;
    try {
      window.DualLaneNative?.acknowledgeLoginNotice?.(expectedOrigin);
    } catch {
      // A host without a working acknowledgement must still allow sign-in.
    }
  },

  setApiOrigin(origin: string): { ok: boolean; apiOrigin?: string; error?: string } {
    const trimmed = canonicalServerOrigin(origin);
    if (!trimmed) return { ok: false, error: "请输入 HTTPS 服务器根地址，不含账号、路径或参数" };
    if (this.isNativeAndroid() && window.DualLaneNative) {
      try {
        const res = JSON.parse(window.DualLaneNative.setApiOrigin(trimmed)) as {
          ok: boolean;
          apiOrigin?: string;
          error?: string;
        };
        return res;
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "设置失败" };
      }
    }
    if (typeof window !== "undefined") {
      window.localStorage.setItem(BROWSER_ORIGIN_KEY, trimmed);
    }
    return { ok: true, apiOrigin: trimmed };
  },

  startGitHubOAuth(inviteCode = ""): void {
    const cleanInvite = inviteCode.trim();
    if (this.isNativeAndroid() && window.DualLaneNative) {
      window.DualLaneNative.startGitHubOAuth(cleanInvite);
      return;
    }
    const base = this.getSessionSnapshot().apiOrigin;
    const qs = cleanInvite ? `?invite=${encodeURIComponent(cleanInvite)}` : "";
    window.location.assign(`${base}/api/auth/github/start${qs}`);
  },

  async loginWithEmailCode(
    email: string,
    challengeId: string,
    code: string
  ): Promise<{ ok: boolean }> {
    if (this.isNativeAndroid() && window.DualLaneNative) {
      return invokeNativeAsync<{ ok: boolean }>((callId) => {
        window.DualLaneNative!.loginWithEmailCode(
          callId,
          email.trim(),
          challengeId.trim(),
          code.trim()
        );
      });
    }
    const res = await this.request("POST", "/api/v1/auth/email/verify", {
      body: JSON.stringify({
        email: email.trim(),
        challengeId: challengeId.trim(),
        code: code.trim(),
        client: "web",
      }),
    });
    if (!res.ok) {
      let msg = `验证码登录失败 (${res.status})`;
      try {
        const parsed = JSON.parse(res.bodyText || "{}") as {
          error?: { message?: string };
          message?: string;
        };
        msg = parsed.error?.message || parsed.message || msg;
      } catch {
        // keep fallback
      }
      throw new Error(msg);
    }
    return { ok: true };
  },

  logout(): void {
    if (this.isNativeAndroid() && window.DualLaneNative) {
      window.DualLaneNative.logout();
      return;
    }
    const base = this.getSessionSnapshot().apiOrigin;
    void fetch(`${base}/api/auth/logout`, { method: "POST", credentials: "include" }).catch(() => {});
  },

  async request(
    method: string,
    path: string,
    options?: { headers?: Record<string, string>; body?: string }
  ): Promise<NativeHttpResponse> {
    const headers = { ...options?.headers };
    const bodyText = options?.body || "";
    if (this.isNativeAndroid() && window.DualLaneNative) {
      const snapshot = this.getSessionSnapshot();
      if (path.startsWith("/api/")) {
        for (const key of Object.keys(headers)) {
          if (key.toLowerCase() === NATIVE_VERSION_HEADER.toLowerCase()) delete headers[key];
        }
        headers[NATIVE_VERSION_HEADER] = String(snapshot.versionCode);
      }
      const policy = readNativeUpgradePolicy(snapshot.apiOrigin);
      if (isNativeBusinessPath(path) && nativeUpgradeRequired(snapshot.versionCode, policy)) {
        return { status: 426, ok: false, bodyText: JSON.stringify({ error: { code: NATIVE_UPGRADE_CODE, message: "请安装新版 DualLane 后继续使用", ...policy } }) };
      }
      let response: NativeHttpResponse;
      try {
        response = await invokeNativeAsync<NativeHttpResponse>((callId) => {
          window.DualLaneNative!.httpRequest(callId, method.toUpperCase(), path, JSON.stringify(headers), bodyText);
        });
      } catch (error) {
        if (isNativeBusinessPath(path)) checkNativeSessionAfterFailure(snapshot);
        throw error;
      }
      if (response.status === 401 && isNativeBusinessPath(path)) checkNativeSessionAfterFailure(snapshot);
      if (path.startsWith("/api/") && response.status === 426) recordNativeUpgradeResponse(snapshot.apiOrigin, response.bodyText);
      return response;
    }
    const origin = path.startsWith("http") ? "" : this.getSessionSnapshot().apiOrigin;
    const res = await fetch(`${origin}${path}`, {
      method: method.toUpperCase(),
      credentials: "include",
      headers: {
        ...(bodyText && !headers["Content-Type"] ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      body: bodyText ? bodyText : undefined,
    });
    const text = await res.text();
    return {
      status: res.status,
      ok: res.ok,
      bodyText: text,
    };
  },

  async pickMedia(mode: "image" | "file", multiple = false): Promise<PickedNativeFile[]> {
    if (this.isNativeAndroid() && window.DualLaneNative) {
      const res = await invokeNativeAsync<{ files?: PickedNativeFile[] }>((callId) => {
        window.DualLaneNative!.pickMedia(callId, mode, multiple);
      });
      return Array.isArray(res.files) ? res.files : [];
    }
    return new Promise<PickedNativeFile[]>((resolve) => {
      const input = document.createElement("input");
      input.type = "file";
      input.multiple = multiple;
      if (mode === "image") input.accept = "image/*";
      input.onchange = () => {
        const list = Array.from(input.files || []);
        const picked: PickedNativeFile[] = list.map((f) => {
          const id = nextCallId("bf");
          browserPickedFiles.set(id, f);
          return {
            id,
            name: f.name,
            mimeType: f.type || "application/octet-stream",
            size: f.size,
            previewDataUrl: isPreviewableImageMimeType(f.type) ? URL.createObjectURL(f) : undefined,
          };
        });
        resolve(picked);
      };
      input.oncancel = () => resolve([]);
      input.click();
    });
  },

  async uploadConversationFile(
    conversationId: string,
    pickedFileId: string
  ): Promise<{
    id: string;
    fileName: string;
    mimeType: string;
    byteSize: number;
    url: string;
    downloadUrl: string;
    usedToday?: number;
  }> {
    if (this.isNativeAndroid() && window.DualLaneNative) {
      return invokeNativeWrite((callId) => {
        window.DualLaneNative!.uploadConversationFile(callId, conversationId, pickedFileId);
      });
    }
    const file = browserPickedFiles.get(pickedFileId);
    if (!file) throw new Error("未找到待上传文件");
    const reserveRes = await this.request("POST", "/api/workspace/files/uploads/reserve", {
      body: JSON.stringify({
        fileName: file.name,
        mimeType: file.type || "application/octet-stream",
        byteSize: file.size,
        visibility: "conversation",
        conversationId,
      }),
    });
    const reserved = JSON.parse(reserveRes.bodyText || "{}") as {
      upload?: { id: string };
      attachment?: { id: string; fileName: string; mimeType: string; byteSize: number };
    };
    if (!reserveRes.ok || !reserved.upload?.id) {
      throw new Error("文件上传配额不足或初始化失败");
    }
    const origin = this.getSessionSnapshot().apiOrigin;
    const raw = await file.arrayBuffer();
    const putRes = await fetch(
      `${origin}/api/workspace/files/uploads/${encodeURIComponent(reserved.upload.id)}/content`,
      {
        method: "PUT",
        credentials: "include",
        headers: { "Content-Type": "application/octet-stream" },
        body: raw,
      }
    );
    const done = (await putRes.json()) as {
      usedToday?: number;
      attachment?: { id: string; fileName: string; mimeType: string; byteSize: number };
    };
    const att = done.attachment || reserved.attachment!;
    const downloadUrl = `/api/workspace/files/${encodeURIComponent(att.id)}/download`;
    const previewUrl = isPreviewableImageMimeType(att.mimeType)
      ? `/api/workspace/files/${encodeURIComponent(att.id)}/preview`
      : downloadUrl;
    return {
      id: att.id,
      fileName: att.fileName,
      mimeType: att.mimeType,
      byteSize: att.byteSize,
      url: previewUrl,
      downloadUrl,
      usedToday: done.usedToday,
    };
  },

  async uploadTextAttachment(
    conversationId: string,
    fileName: string,
    content: string
  ): Promise<{
    id: string;
    fileName: string;
    mimeType: string;
    byteSize: number;
    url: string;
    downloadUrl: string;
    usedToday?: number;
  }> {
    const cleanName = fileName.trim() || "pasted.txt";
    if (this.isNativeAndroid() && window.DualLaneNative?.uploadTextAttachment) {
      return invokeNativeWrite((callId) => {
        window.DualLaneNative!.uploadTextAttachment!(callId, conversationId, cleanName, content);
      });
    }
    const byteSize = new TextEncoder().encode(content).byteLength;
    const mimeType = "text/plain; charset=utf-8";
    const reserveRes = await this.request("POST", "/api/workspace/files/uploads/reserve", {
      body: JSON.stringify({
        fileName: cleanName,
        mimeType,
        byteSize,
        visibility: "conversation",
        conversationId,
      }),
    });
    const reserved = JSON.parse(reserveRes.bodyText || "{}") as {
      upload?: { id: string };
      attachment?: { id: string; fileName: string; mimeType: string; byteSize: number };
      error?: { message?: string };
      message?: string;
    };
    if (!reserveRes.ok || !reserved.upload?.id) {
      throw new Error(
        reserved.error?.message || reserved.message || "长文本附件上传配额不足或初始化失败"
      );
    }
    const putRes = await this.request(
      "PUT",
      `/api/workspace/files/uploads/${encodeURIComponent(reserved.upload.id)}/content`,
      {
        headers: { "Content-Type": "application/octet-stream" },
        body: content,
      }
    );
    if (!putRes.ok) {
      throw new Error("长文本附件上传失败");
    }
    const done = JSON.parse(putRes.bodyText || "{}") as {
      usedToday?: number;
      attachment?: { id: string; fileName: string; mimeType: string; byteSize: number };
    };
    const att = done.attachment || reserved.attachment;
    if (!att?.id) {
      throw new Error("长文本附件上传未返回附件标识");
    }
    const downloadUrl = `/api/workspace/files/${encodeURIComponent(att.id)}/download`;
    return {
      id: att.id,
      fileName: att.fileName || cleanName,
      mimeType: att.mimeType || mimeType,
      byteSize: att.byteSize || byteSize,
      url: downloadUrl,
      downloadUrl,
      usedToday: done.usedToday,
    };
  },

  async uploadCustomEmote(
    pickedFileId: string,
    collectionId = "",
    addToLibrary = true
  ): Promise<{ emote: Record<string, unknown> }> {
    if (this.isNativeAndroid() && window.DualLaneNative) {
      return invokeNativeWrite((callId) => {
        window.DualLaneNative!.uploadCustomEmote(callId, pickedFileId, collectionId, addToLibrary);
      });
    }
    const file = browserPickedFiles.get(pickedFileId);
    if (!file) throw new Error("未找到贴纸图片");
    const params = new URLSearchParams();
    if (collectionId) {
      params.set("collectionId", collectionId);
      if (!addToLibrary) params.set("addToLibrary", "false");
    }
    const qs = params.toString();
    const origin = this.getSessionSnapshot().apiOrigin;
    const res = await fetch(`${origin}/api/workspace/me/emotes${qs ? `?${qs}` : ""}`, {
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": file.type || "image/png",
        "X-DualLane-File-Name": encodeURIComponent(file.name),
      },
      body: await file.arrayBuffer(),
    });
    if (!res.ok) throw new Error("贴纸上传失败");
    return (await res.json()) as { emote: Record<string, unknown> };
  },

  async uploadBinaryAvatar(targetPath: string, pickedFileId: string): Promise<Record<string, unknown>> {
    if (this.isNativeAndroid() && window.DualLaneNative) {
      return invokeNativeWrite((callId) => {
        window.DualLaneNative!.uploadBinaryAvatar(callId, targetPath, pickedFileId);
      });
    }
    const file = browserPickedFiles.get(pickedFileId);
    if (!file) throw new Error("未找到头像文件");
    const origin = this.getSessionSnapshot().apiOrigin;
    const res = await fetch(`${origin}${targetPath}`, {
      method: "PUT",
      credentials: "include",
      headers: { "Content-Type": file.type || "image/png" },
      body: await file.arrayBuffer(),
    });
    if (!res.ok) throw new Error("头像上传失败");
    return (await res.json()) as Record<string, unknown>;
  },

  releasePickedFile(file: PickedNativeFile): void {
    browserPickedFiles.delete(file.id);
    if (file.previewDataUrl?.startsWith("blob:")) URL.revokeObjectURL(file.previewDataUrl);
    window.DualLaneNative?.releasePickedFile?.(file.id);
  },

  async saveWorkspaceAttachment(attachmentId: string, fileName: string): Promise<boolean> {
    if (!attachmentId || /[^A-Za-z0-9_-]/.test(attachmentId)) throw new Error("附件标识无效，请重新打开消息");
    const name = suggestedFileName(fileName, "共享空间附件");
    const android = window.DualLaneNative;
    if (!android) {
      const link = document.createElement("a");
      link.href = "/api/workspace/files/" + attachmentId + "/download";
      link.download = name;
      link.referrerPolicy = "no-referrer";
      link.click();
      return true;
    }
    if (!android.saveWorkspaceAttachment) throw new Error("请更新 Android 安装包以保存共享空间附件");
    const result = await invokeNativeWrite<{ saved: boolean }>((callId) => {
      android.saveWorkspaceAttachment!(callId, attachmentId, name);
    });
    if (typeof result.saved !== "boolean") throw new Error("文件保存状态未知，请检查所选位置");
    return result.saved;
  },

  canSavePrivateFile(): boolean {
    const android = window.DualLaneNative;
    return !android || Boolean(android.choosePrivateFileDestination && android.finishPrivateFileExport);
  },

  async savePrivateFile(blobUrl: string, fileName: string, isCurrent: () => boolean): Promise<boolean> {
    if (!blobUrl.startsWith("blob:") || !isCurrent()) return false;
    if (!this.canSavePrivateFile()) throw new Error("请更新安装包以保存直连文件");
    const name = suggestedFileName(fileName, "直连文件");
    const android = window.DualLaneNative;
    if (!android) {
      const link = document.createElement("a");
      link.href = blobUrl;
      link.download = name;
      link.click();
      return true;
    }

    const release = beginMobileWrite();
    try {
      const { handle } = await invokeNativeAsync<{ handle: string }>((id) => {
        android.choosePrivateFileDestination!(id, name);
      });
      if (!handle) return false;
      let base64: string | null = null;
      try {
        // Load only this room's in-memory Blob, after the destination is chosen.
        if (isCurrent()) {
          const blob = await (await fetch(blobUrl)).blob();
          if (blob.size > 8 * 1024 * 1024) throw new Error("文件大小超过直连限制");
          base64 = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result).split(",")[1]);
            reader.onerror = () => reject(new Error("无法读取直连文件"));
            reader.readAsDataURL(blob);
          });
        }
      } finally {
        // Consume the native handle even if the room changed or reading failed.
        const data = isCurrent() ? base64 : null;
        await invokeNativeAsync((id) => android.finishPrivateFileExport!(id, handle, data));
      }
      return base64 !== null && isCurrent();
    } finally {
      release();
    }
  },

  async readPickedFileBytes(pickedFileId: string): Promise<Uint8Array> {
    if (this.isNativeAndroid() && window.DualLaneNative) {
      const res = await invokeNativeAsync<{ base64: string }>((callId) => {
        window.DualLaneNative!.readPickedFileBase64(callId, pickedFileId);
      });
      const bin = atob(res.base64 || "");
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    const file = browserPickedFiles.get(pickedFileId);
    if (!file) throw new Error("未找到文件");
    return new Uint8Array(await file.arrayBuffer());
  },

  connectSocket(
    path: string,
    authenticated: boolean,
    listener: WsListener
  ): { send: (data: string) => void; close: () => void } {
    const snapshot = this.getSessionSnapshot();
    if (this.isNativeAndroid() && isNativeBusinessPath(path) && nativeUpgradeRequired(snapshot.versionCode, readNativeUpgradePolicy(snapshot.apiOrigin))) {
      queueMicrotask(() => listener.onError?.(NATIVE_UPGRADE_CODE));
      return { send: () => {}, close: () => {} };
    }
    if (authenticated && this.isNativeAndroid() && isNativeBusinessPath(path) &&
        !snapshot.authenticated && snapshot.versionCode > 0) {
      // A native refresh can finish after the old socket has already closed.
      // Do not open another socket or race the caller assigning its handle.
      queueMicrotask(() => {
        checkNativeSessionAfterFailure(snapshot);
        listener.onClose?.();
      });
      return { send: () => {}, close: () => {} };
    }
    ensureGlobalCallbacks();
    const socketId = nextCallId("ws");
    wsListeners.set(socketId, listener);

    if (this.isNativeAndroid() && window.DualLaneNative) {
      window.DualLaneNative.wsConnect(socketId, path, authenticated);
      return {
        send: (data: string) => {
          window.DualLaneNative?.wsSend(socketId, data);
        },
        close: () => {
          wsListeners.delete(socketId);
          window.DualLaneNative?.wsClose(socketId);
        },
      };
    }

    const origin = this.getSessionSnapshot().apiOrigin;
    const wsUrl = origin.replace(/^http/, "ws") + path;
    const ws = new WebSocket(wsUrl);
    browserSockets.set(socketId, ws);
    ws.onopen = () => wsListeners.get(socketId)?.onOpen?.();
    ws.onmessage = (ev) => {
      if (typeof ev.data === "string") wsListeners.get(socketId)?.onMessage?.(ev.data);
    };
    ws.onerror = () => wsListeners.get(socketId)?.onError?.("socket_error");
    ws.onclose = () => {
      browserSockets.delete(socketId);
      const l = wsListeners.get(socketId);
      wsListeners.delete(socketId);
      l?.onClose?.();
    };
    return {
      send: (data: string) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(data);
      },
      close: () => {
        wsListeners.delete(socketId);
        browserSockets.delete(socketId);
        try {
          ws.close(1000, "closed");
        } catch {
          // ignore
        }
      },
    };
  },

  haptic(kind: "light" | "medium" | "heavy" | "selection" = "selection"): void {
    if (this.isNativeAndroid() && window.DualLaneNative) {
      window.DualLaneNative.haptic(kind);
    } else if (typeof navigator !== "undefined" && "vibrate" in navigator) {
      navigator.vibrate(kind === "heavy" ? 18 : 8);
    }
  },

  shareText(title: string, text: string): void {
    if (this.isNativeAndroid() && window.DualLaneNative) {
      window.DualLaneNative.shareText(title, text);
      return;
    }
    if (typeof navigator !== "undefined" && navigator.share) {
      void navigator.share({ title, text }).catch(() => {});
    } else {
      this.copyText(text);
    }
  },

  dismissTextSelection(): void {
    if (this.isNativeAndroid()) window.DualLaneNative?.dismissTextSelection?.();
  },

  copyText(text: string): void {
    if (this.isNativeAndroid() && window.DualLaneNative) {
      window.DualLaneNative.copyText(text);
      return;
    }
    void navigator.clipboard?.writeText(text).catch(() => {});
  },

  openExternalUrl(url: string): void {
    if (this.isNativeAndroid() && window.DualLaneNative) {
      window.DualLaneNative.openExternalUrl(url);
      return;
    }
    window.open(url, "_blank", "noopener,noreferrer");
  },

  syncSystemBars(mode: "light" | "dark", bgHex: string): void {
    if (this.isNativeAndroid() && window.DualLaneNative) {
      window.DualLaneNative.syncSystemBars(mode, bgHex);
    }
  },

  setCanGoBack(canGoBack: boolean): void {
    if (this.isNativeAndroid() && window.DualLaneNative) {
      window.DualLaneNative.setCanGoBack(canGoBack);
    }
  },

  syncNotificationContext(payload: NotificationContextPayload): void {
    if (!this.isNativeAndroid() || !window.DualLaneNative?.syncNotificationContext) return;
    try {
      window.DualLaneNative.syncNotificationContext(JSON.stringify(payload));
    } catch {
      // non-fatal
    }
  },

  clearConversationNotification(conversationId: string): void {
    if (!this.isNativeAndroid() || !window.DualLaneNative?.clearConversationNotification) return;
    try {
      window.DualLaneNative.clearConversationNotification(conversationId);
    } catch {
      // non-fatal
    }
  },

  getBackgroundPushStatus(): BackgroundPushStatus {
    if (this.isNativeAndroid() && window.DualLaneNative?.getBackgroundPushStatus) {
      try {
        const parsed = JSON.parse(
          window.DualLaneNative.getBackgroundPushStatus()
        ) as Partial<BackgroundPushStatus>;
        return {
          keepAliveEnabled: parsed.keepAliveEnabled !== false,
          notificationsGranted: Boolean(parsed.notificationsGranted),
          notificationSettingsOnly: Boolean(parsed.notificationSettingsOnly),
          ignoringBatteryOptimizations: Boolean(parsed.ignoringBatteryOptimizations),
        };
      } catch {
        // fallback below
      }
    }
    const stored =
      typeof window !== "undefined" ? window.localStorage.getItem(BROWSER_KEEPALIVE_KEY) : null;
    const browserNotifGranted =
      typeof Notification !== "undefined" && Notification.permission === "granted";
    return {
      keepAliveEnabled: stored !== "false",
      notificationsGranted: browserNotifGranted,
      ignoringBatteryOptimizations: !this.isNativeAndroid(),
    };
  },

  setKeepAliveEnabled(enabled: boolean): BackgroundPushStatus {
    if (this.isNativeAndroid() && window.DualLaneNative?.setKeepAliveEnabled) {
      try {
        const parsed = JSON.parse(
          window.DualLaneNative.setKeepAliveEnabled(enabled)
        ) as Partial<BackgroundPushStatus>;
        return {
          keepAliveEnabled: parsed.keepAliveEnabled ?? enabled,
          notificationsGranted: Boolean(parsed.notificationsGranted),
          notificationSettingsOnly: Boolean(parsed.notificationSettingsOnly),
          ignoringBatteryOptimizations: Boolean(parsed.ignoringBatteryOptimizations),
        };
      } catch {
        // fallback below
      }
    }
    if (typeof window !== "undefined") {
      window.localStorage.setItem(BROWSER_KEEPALIVE_KEY, enabled ? "true" : "false");
    }
    return {
      ...this.getBackgroundPushStatus(),
      keepAliveEnabled: enabled,
    };
  },

  requestIgnoreBatteryOptimizations(): void {
    if (this.isNativeAndroid() && window.DualLaneNative?.requestIgnoreBatteryOptimizations) {
      window.DualLaneNative.requestIgnoreBatteryOptimizations();
    }
  },

  async requestNotificationPermission(): Promise<void> {
    if (this.isNativeAndroid() && window.DualLaneNative?.requestNotificationPermission) {
      window.DualLaneNative.requestNotificationPermission();
      return;
    }
    if (typeof Notification !== "undefined" && Notification.requestPermission) {
      await Notification.requestPermission();
    }
  },

  onAppResumed(cb: () => void): () => void {
    ensureGlobalCallbacks();
    appResumeListeners.push(cb);
    return () => {
      appResumeListeners = appResumeListeners.filter((x) => x !== cb);
    };
  },

  prefetchMedia(urls: string[]): void {
    if (!this.isNativeAndroid() || !window.DualLaneNative?.prefetchMedia) return;
    const deduped = Array.from(new Set(urls.map((u) => u.trim()).filter(Boolean))).slice(0, 48);
    if (deduped.length === 0) return;
    try {
      window.DualLaneNative.prefetchMedia(JSON.stringify(deduped));
    } catch {
      // non-fatal
    }
  },

  markBundleHealthy(): void {
    if (!this.isNativeAndroid() || !window.DualLaneNative?.markBundleHealthy) return;
    try {
      window.DualLaneNative.markBundleHealthy();
    } catch {
      // non-fatal
    }
  },

  downloadAndStageOta(input: {
    url: string;
    sha256: string;
    version: string;
    bundleId: string;
    minNativeVersionCode: number;
  }): Promise<{ ok: boolean; version: string; bundleId: string }> {
    if (!this.isNativeAndroid() || !window.DualLaneNative?.downloadAndStageOta) {
      return Promise.reject(new Error("当前环境不支持原生热更新"));
    }
    return invokeNativeAsync((callId) => {
      window.DualLaneNative!.downloadAndStageOta!(
        callId,
        input.url,
        input.sha256,
        input.version,
        input.bundleId,
        input.minNativeVersionCode
      );
    });
  },

  applyStagedOta(): void {
    if (this.isNativeAndroid() && window.DualLaneNative?.applyStagedOta) {
      window.DualLaneNative.applyStagedOta();
    } else if (typeof window !== "undefined") {
      window.location.reload();
    }
  },

  rollbackOta(): void {
    if (this.isNativeAndroid() && window.DualLaneNative?.rollbackOta) {
      window.DualLaneNative.rollbackOta();
    }
  },

  downloadAndInstallApk(input: {
    url: string;
    sha256?: string;
    version: string;
  }): Promise<{ ok: boolean; status: string }> {
    if (!this.isNativeAndroid() || !window.DualLaneNative?.downloadAndInstallApk) {
      this.openExternalUrl(input.url);
      return Promise.resolve({ ok: true, status: "external" });
    }
    return invokeNativeAsync((callId) => {
      window.DualLaneNative!.downloadAndInstallApk!(
        callId,
        input.url,
        input.sha256 || "",
        input.version
      );
    });
  },

  installPendingApk(): Promise<{ ok: boolean; status: string }> {
    if (!this.isNativeAndroid() || !window.DualLaneNative?.installPendingApk) {
      return Promise.reject(new Error("未找到待安装文件"));
    }
    return invokeNativeAsync((callId) => {
      window.DualLaneNative!.installPendingApk!(callId);
    });
  },

  onUpdateProgress(cb: (ev: NativeUpdateProgressEvent) => void): () => void {
    ensureGlobalCallbacks();
    updateProgressListeners.push(cb);
    return () => {
      updateProgressListeners = updateProgressListeners.filter((x) => x !== cb);
    };
  },

  onSystemThemeChange(cb: (mode: "light" | "dark") => void): () => void {
    ensureGlobalCallbacks();
    systemThemeListeners.push(cb);
    return () => {
      systemThemeListeners = systemThemeListeners.filter((x) => x !== cb);
    };
  },

  onOAuthResult(cb: (res: { ok: boolean; error?: string }) => void): () => void {
    oauthListeners.push(cb);
    return () => {
      oauthListeners = oauthListeners.filter((x) => x !== cb);
    };
  },

  onSessionExpired(cb: (before: NativeSessionSnapshot) => void): () => void {
    sessionExpiredListeners.add(cb);
    return () => { sessionExpiredListeners.delete(cb); };
  },

  onDeepLink(cb: (url: string) => void): () => void {
    deepLinkListeners.push(cb);
    const pending = initialLink;
    initialLink = undefined;
    if (pending) {
      const session = this.getSessionSnapshot();
      if (session.apiOrigin === pending.origin && session.cacheSessionId === pending.login) cb(pending.url);
    }
    return () => {
      deepLinkListeners = deepLinkListeners.filter((x) => x !== cb);
    };
  },

  setBackPressHandler(handler: (() => boolean) | null): void {
    backPressHandler = handler;
  },
};
