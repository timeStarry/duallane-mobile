import { describe, expect, it } from "vitest";
import catalog from "@/shared/emote-packs.json";
import { emotePacks, expandEmotePack, getBuiltInEmote, visibleEmotePacks } from "@/shared/emotes";
import { bundleEmotePack } from "../scripts/emote-catalog";

describe("bundled picker catalog", () => {
  it("omits only exact default paths and round-trips overrides through the JSON literal", () => {
    const items = [
      { id: "a", label: "甲", kind: "image", src: "/emotes/demo/a.png" },
      { id: "b", label: "乙", kind: "image", src: "/emotes/demo/b.png", token: "[自定义]" },
      { id: "c", label: "丙", kind: "image", src: "/emotes/demo/different.png" },
      { id: "d", label: "丁", kind: "image", src: "/emotes/demo/d.gif" },
      { id: "e", label: "戊", kind: "image", src: "/emotes/demo/e.png?size=2" },
      { id: "hello", label: "问候", kind: "unicode", value: "👋", token: "[问候]" },
    ];
    const packed = JSON.parse(JSON.stringify(bundleEmotePack({ id: "demo", label: "演示", items })));
    expect(packed.items[0]).toEqual(["a", "甲"]);
    expect(packed.items[1]).toEqual(["b", "乙", null, "[自定义]"]);
    expect(expandEmotePack(packed)).toStrictEqual({
      id: "demo", label: "演示", kind: "image", defaultEnabled: true,
      items: items.map((item) => ({
        id: item.id, label: item.label, kind: item.kind, src: item.src, value: item.value,
        packId: "demo", packLabel: "演示", token: item.token ?? item.value ?? `[demo:${item.id}]`,
      })),
    });
  });

  it.each([
    { kind: "image" }, { kind: "image", src: "" }, { kind: "image", value: "❤️" },
    { kind: "image", value: "❤️", src: "/emotes/demo/b.png" },
    { kind: "unicode", src: "/emotes/demo/b.png" }, { kind: "unicode", value: "" },
    { kind: "unknown", src: "/emotes/demo/b.png" },
  ])("rejects invalid source data before deriving any path (%o)", (bad) => {
    expect(() => bundleEmotePack({ id: "demo", label: "演示", items: [
      { id: "a", label: "甲", kind: "image", src: "/emotes/demo/a.png" },
      { id: "b", label: "乙", ...bad },
    ] })).toThrow("Missing or invalid emote payload in demo / b");
  });

  it("keeps an explicit image in a Unicode pack without requiring a token override", () => {
    const packed = bundleEmotePack({
      id: "emoji", label: "混合", defaultEnabled: false,
      items: [{ id: "image", label: "图", kind: "image", src: "/emotes/emoji/image.webp" }],
    });
    const decoded = expandEmotePack(JSON.parse(JSON.stringify(packed)));
    expect(decoded).toMatchObject({
      kind: "unicode", defaultEnabled: false,
      items: [{ kind: "image", src: "/emotes/emoji/image.webp", token: "[emoji:image]" }],
    });
  });

  it("does not reconstruct absent image paths without a suffix or synthesize missing Unicode values", () => {
    const image = { id: "demo", label: "演示", defaultEnabled: true, kind: "image" } as const;
    expect(() => expandEmotePack({ ...image, items: [["a", "甲"]] })).toThrow("Missing emote payload");
    expect(() => expandEmotePack({ ...image, imageSuffix: ".png", items: [["b", "乙", null, null, "unicode"]] }))
      .toThrow("Missing emote payload");
  });

  it("preserves pack order, visibility and all public display and send fields", () => {
    expect(emotePacks.map((pack) => pack.id)).toEqual(catalog.map((pack) => pack.id));
    expect(visibleEmotePacks.map((pack) => pack.id)).toEqual(
      catalog.map((pack) => pack.id).filter((id) => id !== "feishu"),
    );
    for (const [index, original] of catalog.entries()) {
      const pack = emotePacks[index];
      expect(pack.defaultEnabled).toBe(original.defaultEnabled ?? true);
      expect(pack.label).toBe(original.label);
      expect(pack.items).toHaveLength(original.items.length);
      for (const [position, item] of original.items.entries()) {
        const key = `${original.id}:${item.id}`;
        const value = "value" in item ? item.value : undefined;
        const src = "src" in item ? item.src : undefined;
        const expected = {
          id: item.id, label: item.label, kind: item.kind, src, value,
          packId: original.id, packLabel: original.label,
          token: ("token" in item && item.token) || value || `[${key}]`,
        };
        expect(pack.items[position], key).toStrictEqual(expected);
        expect(getBuiltInEmote(key), key).toEqual(expected);
      }
    }
  });
});
