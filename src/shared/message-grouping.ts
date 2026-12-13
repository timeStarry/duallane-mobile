import type { V1Message } from "@/store/workspace-store";
import { isSameCalendarDay } from "./format";

type TimelineItem = Pick<V1Message,
  "id" | "senderId" | "kind" | "createdAt" | "hiddenByCurrentUser" | "recalledAt" | "replyToId" | "card" | "forwarded"
>;

// Work from unfiltered rows. Even an invisible message interrupts attribution.
export function timelineContinuations(
  rows: readonly TimelineItem[],
  gaps: ReadonlyMap<string, string>,
  unreadId?: string,
) {
  const continued = new Map<string, "same-minute" | "new-minute">();
  // A long sequence of short posts can otherwise fill a phone with no author in sight.
  const maxRun = 6;
  let runSize = 0;
  let previous: TimelineItem | undefined;
  for (const row of rows) {
    if (!row.senderId || row.kind === "system" || row.recalledAt || row.hiddenByCurrentUser ||
        row.replyToId || row.card || row.forwarded) {
      previous = undefined;
      continue;
    }
    if (previous && runSize < maxRun && row.id !== unreadId && !gaps.has(row.id) &&
        previous.senderId === row.senderId && (previous.kind ?? "user") === (row.kind ?? "user")) {
      const a = Date.parse(previous.createdAt);
      const b = Date.parse(row.createdAt);
      if (b >= a && b - a <= 5 * 60_000 && isSameCalendarDay(previous.createdAt, row.createdAt)) {
        continued.set(row.id, Math.floor(a / 60_000) === Math.floor(b / 60_000) ? "same-minute" : "new-minute");
      }
    }
    runSize = continued.has(row.id) ? runSize + 1 : 1;
    previous = row;
  }
  return continued;
}
