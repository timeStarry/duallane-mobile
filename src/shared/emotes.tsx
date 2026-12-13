import React from "react";
import { nativeBridge } from "@/native/bridge";
import type { CustomEmoteDTO } from "@/shared/api";

export interface EmoteItem {
  id: string;
  label: string;
  kind: "unicode" | "image";
  token: string;
  value?: string;
  src?: string;
  packId: string;
  packLabel: string;
}

export interface EmotePack {
  id: string;
  label: string;
  kind: "unicode" | "image";
  defaultEnabled: boolean;
  items: EmoteItem[];
}

export interface BundledEmotePack extends Omit<EmotePack, "items"> {
  imageSuffix?: string;
  items: [id: string, label: string, payload?: string | null, token?: string | null, kind?: EmoteItem["kind"]][];
}

declare const __DUALLANE_EMOTE_PACKS__: BundledEmotePack[];

export function resolveAssetUrl(pathOrUrl: string | undefined): string {
  if (!pathOrUrl) return "";
  if (
    pathOrUrl.startsWith("http://") ||
    pathOrUrl.startsWith("https://") ||
    pathOrUrl.startsWith("blob:") ||
    pathOrUrl.startsWith("data:")
  ) {
    return pathOrUrl;
  }
  const normalized = pathOrUrl.startsWith("/") ? pathOrUrl : `/${pathOrUrl}`;
  if (
    nativeBridge.isNativeAndroid() &&
    (normalized.startsWith("/api/") ||
      normalized.startsWith("/emotes/") ||
      normalized === "/assets/beacon-avatar.png" ||
      normalized === "/assets/echo-avatar.svg")
  ) {
    // Native OkHttp shouldInterceptRequest proxies with auth & persistent MediaDiskCache!
    return normalized;
  }
  const origin = nativeBridge.getSessionSnapshot().apiOrigin.replace(/\/+$/, "");
  return `${origin}${normalized}`;
}

export function expandEmotePack(pack: BundledEmotePack): EmotePack {
  const prefix = `/emotes/${pack.id}/`;
  const items = pack.items.map(([id, label, payload, token, kind = pack.kind]) => {
    if (payload == null && kind === "image" && pack.imageSuffix) payload = prefix + id + pack.imageSuffix;
    if (!payload) throw new Error(`Missing emote payload in ${pack.id} / ${id}`);
    return {
      id, label, kind,
      value: kind === "unicode" ? payload : undefined,
      src: kind === "image" ? payload : undefined,
      packId: pack.id,
      packLabel: pack.label,
      token: token ?? (kind === "unicode" ? payload : `[${pack.id}:${id}]`),
    };
  });
  return { id: pack.id, label: pack.label, defaultEnabled: pack.defaultEnabled, kind: pack.kind, items };
}

export const emotePacks = __DUALLANE_EMOTE_PACKS__.map(expandEmotePack);

export const visibleEmotePacks: EmotePack[] = emotePacks.filter((p) => p.id !== "feishu");

const emoteByKey = new Map<string, EmoteItem>();
const unicodeToKey = new Map<string, string>();

for (const pack of emotePacks) {
  for (const item of pack.items) {
    const key = `${pack.id}:${item.id}`;
    emoteByKey.set(key, item);
    if (pack.id === "emoji" && item.kind === "unicode" && item.value) {
      unicodeToKey.set(item.value, key);
    }
  }
}

export function getBuiltInEmote(key: string): EmoteItem | undefined {
  return emoteByKey.get(key);
}

export function resolveLibraryStickerSrc(emote: Pick<CustomEmoteDTO, "id" | "src" | "emoteKey">): string {
  const builtInSrc = emote.emoteKey ? getBuiltInEmote(emote.emoteKey)?.src : undefined;
  return resolveAssetUrl(
    emote.src || builtInSrc || `/api/workspace/emotes/${encodeURIComponent(emote.id)}/content`
  );
}

export function normalizeReactionEmoteKey(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return "";
  if (trimmed.includes(":")) return trimmed;
  return unicodeToKey.get(trimmed) || trimmed;
}

const TOKEN_PATTERN = /\[([a-z0-9_-]+:[a-z0-9_-]+)\]/gi;
const PACK_SHARE_PATTERN = /\[duallane-pack:([a-zA-Z0-9_-]+)\]/g;

export function extractPackShareIdFromText(text: string): string | null {
  const m = text.match(/\[duallane-pack:([a-zA-Z0-9_-]+)\]/);
  return m ? m[1] : null;
}

export function isSingleBuiltInSticker(text: string): EmoteItem | null {
  const trimmed = text.trim();
  const m = trimmed.match(/^\[([a-z0-9_-]+:[a-z0-9_-]+)\]$/i);
  if (!m) return null;
  const item = emoteByKey.get(m[1].toLowerCase()) || emoteByKey.get(m[1]);
  if (item && item.kind === "image" && item.src) return item;
  return null;
}

export function formatConversationPreviewText(text: string | undefined): string {
  if (!text) return "暂无消息";
  const cleaned = text
    .replace(/@__duallane_[a-zA-Z0-9_-]+/g, "@机器人")
    .replace(PACK_SHARE_PATTERN, "[表情包分享]")
    .replace(TOKEN_PATTERN, (_full, rawKey: string) => {
      const found = emoteByKey.get(rawKey) || emoteByKey.get(rawKey.toLowerCase());
      if (!found) return "[表情]";
      return found.kind === "unicode" && found.value ? found.value : `[${found.label}]`;
    });
  return cleaned.trim() || "暂无消息";
}

export function ReactionGlyph({
  emoteKey,
  customSrcMap,
}: {
  emoteKey: string;
  customSrcMap?: Record<string, string>;
}) {
  if (emoteKey.startsWith("custom:")) {
    const id = emoteKey.slice("custom:".length);
    const src = customSrcMap?.[id] || `/api/workspace/emotes/${encodeURIComponent(id)}/content`;
    return (
      <img
        src={resolveAssetUrl(src)}
        alt="贴纸"
        className="w-4 h-4 object-contain inline-block"
      />
    );
  }
  const item = emoteByKey.get(emoteKey);
  if (item) {
    if (item.kind === "unicode" && item.value) {
      return <span className="text-[13px] leading-none">{item.value}</span>;
    }
    if (item.src) {
      return (
        <img
          src={resolveAssetUrl(item.src)}
          alt={item.label}
          className="w-4 h-4 object-contain inline-block"
        />
      );
    }
  }
  return <span className="text-[13px] leading-none">{emoteKey}</span>;
}

export function renderRichTextTokens(
  text: string,
  keyPrefix = "rt"
): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  let lastIndex = 0;
  const regex = new RegExp(TOKEN_PATTERN.source, "gi");
  let match: RegExpExecArray | null;
  let idx = 0;
  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      out.push(text.slice(lastIndex, match.index));
    }
    const rawKey = match[1];
    const item = emoteByKey.get(rawKey) || emoteByKey.get(rawKey.toLowerCase());
    if (item && item.kind === "image" && item.src) {
      out.push(
        <img
          key={`${keyPrefix}_em_${idx++}`}
          src={resolveAssetUrl(item.src)}
          alt={item.label}
          title={item.label}
          className="inline-block w-6 h-6 mx-0.5 align-[-5px] object-contain select-none"
        />
      );
    } else if (item && item.kind === "unicode" && item.value) {
      out.push(item.value);
    } else {
      out.push(match[0]);
    }
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) {
    out.push(text.slice(lastIndex));
  }
  return out;
}
