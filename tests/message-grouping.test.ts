import { describe, expect, it } from "vitest";
import { timelineContinuations } from "@/shared/message-grouping";

const row = (id: string, min: number, seconds = 0) => ({
  id, senderId: "one", createdAt: new Date(2026, 10, 18, 9, min, seconds).toISOString(),
});

describe("timeline continuity", () => {
  it("keeps the first time of every new minute and each side of a break independent", () => {
    const rows = [row("a", 0), row("b", 0, 55), row("c", 1), row("d", 1, 2),
      row("e", 1, 3), row("f", 1, 4), row("g", 6, 4), row("h", 11, 5)];
    expect([...timelineContinuations(rows, new Map([["d", "c"]]), "f")]).toEqual([
      ["b", "same-minute"], ["c", "new-minute"], ["e", "same-minute"], ["g", "new-minute"],
    ]);
  });

  it("restores author context in a wall of short messages without merging across dividers", () => {
    const rows = Array.from({ length: 15 }, (_, i) => row(String(i), 1, i));
    const continued = timelineContinuations(rows, new Map(), "8");
    expect(rows.filter((item) => !continued.has(item.id)).map((item) => item.id)).toEqual(["0", "6", "8", "14"]);
    expect(continued.get("9")).toBe("same-minute");
  });

  it("never bridges a hidden row, unavailable quote, identity boundary or reversed clock", () => {
    for (const patch of [
      { hiddenByCurrentUser: true }, { recalledAt: "later" }, { replyToId: "not-loaded" },
      { kind: "system" as const }, { kind: "bot" as const }, { forwarded: true },
      { senderId: "namesake" }, { createdAt: "invalid" },
    ]) {
      const rows = [row("a", 0), { ...row("b", 1), ...patch }, row("c", 2)];
      expect(timelineContinuations(rows, new Map()).size).toBe(0);
    }
    expect(timelineContinuations([row("late", 1), row("early", 0)], new Map()).size).toBe(0);
    expect(timelineContinuations([row("yesterday", -541), row("today", -540)], new Map()).size).toBe(0);
  });
});
