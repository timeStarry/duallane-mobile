import catalog from "../src/shared/emote-packs.json";
import type { BundledEmotePack } from "../src/shared/emotes";

interface CatalogPack {
  id: string;
  label: string;
  defaultEnabled?: boolean;
  items: readonly { id: string; label: string; kind: string; value?: string; src?: string; token?: string }[];
}

// Compact only paths that exactly match a known source. Never invent an asset
// for an incomplete catalog row or rewrite exceptions such as encoded names.
export function bundleEmotePack(pack: CatalogPack): BundledEmotePack {
  const kind = pack.id === "emoji" || pack.items[0]?.kind === "unicode" ? "unicode" : "image";
  const prefix = `/emotes/${pack.id}/`;
  let imageSuffix: string | undefined;
  const items = pack.items.map((item) => {
    const payload = item.kind === "unicode" ? item.value : item.src;
    if ((item.kind !== "image" && item.kind !== "unicode") || typeof payload !== "string" || !payload ||
        (item.kind === "image" && item.value !== undefined)) {
      throw new Error(`Missing or invalid emote payload in ${pack.id} / ${item.id}`);
    }
    const base = prefix + item.id;
    if (!imageSuffix && item.kind === "image" && payload.startsWith(base)) {
      const suffix = payload.slice(base.length);
      if (/^\.[a-z0-9]+$/i.test(suffix)) imageSuffix = suffix;
    }
    const entry: BundledEmotePack["items"][number] = [item.id, item.label];
    if (item.kind !== "image" || !imageSuffix || payload !== base + imageSuffix) entry[2] = payload;
    const fallback = item.kind === "unicode" ? payload : `[${pack.id}:${item.id}]`;
    if (item.token && item.token !== fallback) entry[3] = item.token;
    if (item.kind !== kind) entry[4] = item.kind;
    return entry;
  });
  return { id: pack.id, label: pack.label, defaultEnabled: pack.defaultEnabled ?? true, kind, imageSuffix, items };
}

export const emoteDefines = { __DUALLANE_EMOTE_PACKS__: JSON.stringify(catalog.map(bundleEmotePack)) };
