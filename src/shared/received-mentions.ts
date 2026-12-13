export interface ReceivedMention {
  userId: string;
  label: string;
  start: number;
}

// Only group broadcasts have a text spelling. Member labels are never identifiers.
export const broadcastMention = /(?:^|\s)@(all|所有人)(?=$|[\s,.!?，。！？])/i;

export function textBroadcasts(text: string, offset = 0): ReceivedMention[] {
  if (!text.includes("@")) return [];
  return Array.from(text.matchAll(new RegExp(broadcastMention.source, "gi")), (match) => ({
    start: offset + match.index + match[0].indexOf("@"),
    userId: "all",
    label: match[1],
  }));
}
