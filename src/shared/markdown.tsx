import React, { useState } from "react";
import { Check, Copy, ExternalLink, ShieldAlert } from "lucide-react";
import { BottomSheet } from "@/components/BottomSheet";
import { nativeBridge } from "@/native/bridge";
import { getBuiltInEmote, resolveAssetUrl } from "@/shared/emotes";
import { textBroadcasts, type ReceivedMention } from "@/shared/received-mentions";
import { useNavStore } from "@/store/nav-store";

export const WHITELISTED_EXTERNAL_DOMAINS: readonly string[] = [
  "duallane.tsio.top",
  "tsio.top",
  "github.com",
  "gist.github.com",
  "npmjs.com",
  "pkg.go.dev",
  "crates.io",
  "pypi.org",
  "developer.mozilla.org",
  "stackoverflow.com",
  "arxiv.org",
  "bilibili.com",
  "youtube.com",
  "youtu.be",
  "zhihu.com",
  "juejin.cn",
  "v2ex.com",
  "mp.weixin.qq.com",
  "wikipedia.org",
  "figma.com",
  "notion.site",
  "feishu.cn",
];

interface InlineOptions {
  tone: "own" | "peer";
  lane: "workspace" | "direct";
  mentions?: ReadonlyMap<number, ReceivedMention>;
  onMentionClick?: (userId: string, label: string) => void;
}

export function isWhitelistedDomain(hostname: string, extraAllowedHost?: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (!host) return false;
  if (extraAllowedHost) {
    const cleanExtra = extraAllowedHost.trim().toLowerCase().replace(/\.$/, "");
    if (cleanExtra && (host === cleanExtra || host.endsWith(`.${cleanExtra}`))) {
      return true;
    }
  }
  return WHITELISTED_EXTERNAL_DOMAINS.some(
    (domain) => host === domain || host.endsWith(`.${domain}`)
  );
}

export function normalizeSafeHref(
  rawHref: string,
  lane: "workspace" | "direct" = "workspace"
): { url: string; hostname: string } | null {
  const trimmed = rawHref.trim();
  if (!trimmed) return null;
  try {
    if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
      if (lane === "direct") return null;
      const origin = nativeBridge.getSessionSnapshot().apiOrigin.replace(/\/+$/, "");
      const parsed = new URL(`${origin}${trimmed}`);
      return { url: parsed.toString(), hostname: parsed.hostname };
    }
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    return { url: parsed.toString(), hostname: parsed.hostname };
  } catch {
    return null;
  }
}

export function handleChatLinkClick(
  rawHref: string,
  lane: "workspace" | "direct" = "workspace"
): void {
  const safe = normalizeSafeHref(rawHref, lane);
  if (!safe) return;

  if (lane === "direct") {
    // E2E Direct lane never performs any server probing or origin resolution
    if (isWhitelistedDomain(safe.hostname)) {
      nativeBridge.openExternalUrl(safe.url);
    } else {
      useNavStore.getState().setPendingExternalUrl(safe.url);
    }
    return;
  }

  let apiHost = "";
  try {
    apiHost = new URL(nativeBridge.getSessionSnapshot().apiOrigin).hostname;
  } catch {
    apiHost = "";
  }

  if (isWhitelistedDomain(safe.hostname, apiHost)) {
    nativeBridge.openExternalUrl(safe.url);
  } else {
    useNavStore.getState().setPendingExternalUrl(safe.url);
  }
}

export function stripAutoLinkTrailingPunctuation(rawUrl: string): {
  cleanUrl: string;
  trailing: string;
} {
  let end = rawUrl.length;
  const trailingPunctRe = /[.,;:!?，。；：！？、\]】"'”’>》]/u;

  while (end > 0) {
    const ch = rawUrl[end - 1];
    if (ch === ")" || ch === "）") {
      const openChar = ch === ")" ? "(" : "（";
      const slice = rawUrl.slice(0, end);
      let opens = 0;
      let closes = 0;
      for (const c of slice) {
        if (c === openChar) opens++;
        else if (c === ch) closes++;
      }
      if (closes > opens) {
        end--;
        continue;
      }
      break;
    }
    if (trailingPunctRe.test(ch)) {
      end--;
      continue;
    }
    break;
  }

  return {
    cleanUrl: rawUrl.slice(0, end),
    trailing: rawUrl.slice(end),
  };
}

function CodeFenceBlock({
  lang,
  code,
  tone,
}: {
  lang: string;
  code: string;
  tone: "own" | "peer";
}) {
  const [copied, setCopied] = useState(false);
  const showToast = useNavStore((s) => s.showToast);

  const handleCopy = (ev: React.MouseEvent) => {
    ev.stopPropagation();
    nativeBridge.copyText(code);
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(code).catch(() => {});
    }
    setCopied(true);
    showToast("代码已复制", "success");
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div
      onClick={(ev) => ev.stopPropagation()}
      className={`my-1.5 rounded-xl overflow-hidden border max-w-full ${
        tone === "own"
          ? "bg-[var(--dl-text)]/[0.08] border-current/20 text-inherit"
          : "bg-[var(--dl-card)] border-[var(--dl-border)] text-[var(--dl-text)]"
      }`}
    >
      <div
        className={`px-3 py-1.5 flex items-center justify-between text-[11px] border-b ${
          tone === "own"
            ? "bg-[var(--dl-text)]/[0.06] border-current/20 text-inherit"
            : "bg-[var(--dl-surface)]/75 border-[var(--dl-border)] text-[var(--dl-text-muted)]"
        }`}
      >
        <span className="font-mono uppercase tracking-wider truncate">
          {lang || "code"}
        </span>
        <button
          type="button"
          onClick={handleCopy}
          aria-label="复制代码"
          className={`px-2 py-0.5 rounded-md flex items-center gap-1 font-medium transition active:scale-95 ${
            tone === "own"
              ? "bg-[var(--dl-text)]/[0.08] text-inherit active:bg-[var(--dl-text)]/15"
              : "bg-[var(--dl-card)] text-[var(--dl-accent)] active:opacity-80"
          }`}
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
          <span>{copied ? "已复制" : "复制"}</span>
        </button>
      </div>
      <pre className="p-3 overflow-x-auto font-mono text-[12px] leading-[1.55] select-text">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function renderTextWithMentionsAndEmotes(
  text: string,
  keyPrefix: string,
  { tone, mentions, onMentionClick }: InlineOptions,
  sourceStart: number
): React.ReactNode[] {
  if (!text) return [];

  const out: React.ReactNode[] = [];
  let cursor = 0;
  let plainStart = 0;
  let keySeq = 0;

  while (cursor < text.length) {
    const ch = text[cursor];

    // Check [pack:id] inline emote
    if (ch === "[") {
      const rest = text.slice(cursor);
      const emMatch = rest.match(/^\[([a-z0-9_-]+:[a-z0-9_-]+)\]/i);
      if (emMatch) {
        const rawKey = emMatch[1];
        const item = getBuiltInEmote(rawKey) || getBuiltInEmote(rawKey.toLowerCase());
        if (item) {
          if (cursor > plainStart) {
            out.push(text.slice(plainStart, cursor));
          }
          if (item.kind === "image" && item.src) {
            out.push(
              <img
                key={`${keyPrefix}_em_${keySeq++}`}
                src={resolveAssetUrl(item.src)}
                alt={item.label}
                title={item.label}
                className="inline-block w-6 h-6 mx-0.5 align-[-5px] object-contain select-none"
              />
            );
          } else if (item.kind === "unicode" && item.value) {
            out.push(item.value);
          } else {
            out.push(emMatch[0]);
          }
          cursor += emMatch[0].length;
          plainStart = cursor;
          continue;
        }
      }
    }

    // Match the original block position. Identical labels may name different members.
    if (ch === "@" && mentions) {
      const target = mentions.get(sourceStart + cursor);
      if (target && text.startsWith(target.label, cursor + 1)) {
        if (cursor > plainStart) {
          out.push(text.slice(plainStart, cursor));
        }
        const isAll = target.userId === "all";
        const Mention = onMentionClick ? "button" : "span";
        out.push(
          <Mention
            key={`${keyPrefix}_mt_${keySeq++}`}
            type={onMentionClick ? "button" : undefined}
            data-mention-id={target.userId}
            onClick={(ev) => {
              if (!onMentionClick) return;
              ev.stopPropagation();
              onMentionClick(target.userId, target.label);
            }}
            className={`inline font-semibold px-1.5 py-0.5 rounded-md mx-0.5 break-all [overflow-wrap:anywhere] ${
              tone === "own"
                ? isAll
                  ? "bg-[var(--dl-text)]/[0.12] text-inherit ring-1 ring-current/40"
                  : "bg-[var(--dl-text)]/[0.09] text-inherit"
                : isAll
                ? "bg-amber-500/16 text-amber-700 dark:text-amber-300"
                : "bg-[var(--dl-accent-soft)] text-[var(--dl-accent)]"
            } ${onMentionClick ? "cursor-pointer active:opacity-75" : ""}`}
          >
            @{target.label}
          </Mention>
        );
        cursor += 1 + target.label.length;
        plainStart = cursor;
        continue;
      }
    }

    cursor++;
  }

  if (plainStart < text.length) {
    out.push(text.slice(plainStart));
  }

  return out;
}

function renderFormattedText(
  text: string,
  keyPrefix: string,
  options: InlineOptions,
  sourceStart: number
): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  const pattern = /(\*\*[^*\n]+?\*\*|~~[^~\n]+?~~|(?<![*\w])\*[^*\s\n][^*\n]*?\*(?![*\w]))/g;
  let lastIdx = 0;
  let m: RegExpExecArray | null;
  let seq = 0;

  while ((m = pattern.exec(text)) !== null) {
    if (m.index > lastIdx) {
      out.push(
        ...renderTextWithMentionsAndEmotes(
          text.slice(lastIdx, m.index),
          `${keyPrefix}_t_${seq++}`,
          options,
          sourceStart + lastIdx
        )
      );
    }
    const tok = m[0];
    if (tok.startsWith("**") && tok.endsWith("**")) {
      out.push(
        <strong key={`${keyPrefix}_b_${seq++}`} className="font-bold">
          {renderTextWithMentionsAndEmotes(
            tok.slice(2, -2),
            `${keyPrefix}_bi_${seq}`,
            options,
            sourceStart + m.index + 2
          )}
        </strong>
      );
    } else if (tok.startsWith("~~") && tok.endsWith("~~")) {
      out.push(
        <del key={`${keyPrefix}_s_${seq++}`} className="line-through">
          {renderTextWithMentionsAndEmotes(
            tok.slice(2, -2),
            `${keyPrefix}_si_${seq}`,
            options,
            sourceStart + m.index + 2
          )}
        </del>
      );
    } else if (tok.startsWith("*") && tok.endsWith("*")) {
      out.push(
        <em key={`${keyPrefix}_i_${seq++}`} className="italic">
          {renderTextWithMentionsAndEmotes(
            tok.slice(1, -1),
            `${keyPrefix}_ii_${seq}`,
            options,
            sourceStart + m.index + 1
          )}
        </em>
      );
    } else {
      out.push(tok);
    }
    lastIdx = m.index + tok.length;
  }

  if (lastIdx < text.length) {
    out.push(
      ...renderTextWithMentionsAndEmotes(
        text.slice(lastIdx),
        `${keyPrefix}_tail`,
        options,
        sourceStart + lastIdx
      )
    );
  }

  return out;
}

function renderInlineMarkdown(
  text: string,
  keyPrefix: string,
  options: InlineOptions,
  sourceStart: number
): React.ReactNode[] {
  const { tone, lane } = options;
  const out: React.ReactNode[] = [];
  // Priority 1: inline `code`, Markdown [label](url), or bare http(s):// auto-link
  const tokenRe =
    /(`[^`\n]+`|\[([^\]\n]+)\]\(((?:https?:\/\/|\/)(?:[^()\s]+|\([^()\s]*\))+)\)|https?:\/\/[^\s<>]+)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let seq = 0;

  const linkCls =
    tone === "own"
      ? "inline text-left font-medium text-inherit underline decoration-current underline-offset-2 break-all [overflow-wrap:anywhere] active:opacity-75"
      : "inline text-left font-medium text-[var(--dl-accent)] underline underline-offset-2 break-all [overflow-wrap:anywhere] active:opacity-75";

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      out.push(
        ...renderFormattedText(
          text.slice(lastIndex, match.index),
          `${keyPrefix}_f_${seq++}`,
          options,
          sourceStart + lastIndex
        )
      );
    }

    const full = match[0];
    if (full.startsWith("`") && full.endsWith("`")) {
      out.push(
        <code
          key={`${keyPrefix}_code_${seq++}`}
          className={`px-1.5 py-0.5 rounded-md font-mono text-[12.5px] break-all whitespace-pre-wrap [overflow-wrap:anywhere] ${
            tone === "own"
              ? "bg-[var(--dl-text)]/[0.08] text-inherit border border-current/20"
              : "bg-[var(--dl-card)] text-[var(--dl-text)] border border-[var(--dl-border)]"
          }`}
        >
          {full.slice(1, -1)}
        </code>
      );
    } else if (full.startsWith("[") && match[2] && match[3]) {
      const label = match[2];
      const href = match[3];
      const safe = normalizeSafeHref(href, lane);
      if (safe) {
        out.push(
          <button
            key={`${keyPrefix}_mdlink_${seq++}`}
            type="button"
            onClick={(ev) => {
              ev.stopPropagation();
              handleChatLinkClick(href, lane);
            }}
            className={linkCls}
          >
            {label}
          </button>
        );
      } else {
        out.push(full);
      }
    } else if (full.startsWith("http://") || full.startsWith("https://")) {
      const { cleanUrl, trailing } = stripAutoLinkTrailingPunctuation(full);
      const safe = normalizeSafeHref(cleanUrl, lane);
      if (safe) {
        out.push(
          <button
            key={`${keyPrefix}_autolink_${seq++}`}
            type="button"
            onClick={(ev) => {
              ev.stopPropagation();
              handleChatLinkClick(cleanUrl, lane);
            }}
            className={linkCls}
          >
            {cleanUrl}
          </button>
        );
        if (trailing) {
          out.push(trailing);
        }
      } else {
        out.push(full);
      }
    } else {
      out.push(full);
    }

    lastIndex = match.index + full.length;
  }

  if (lastIndex < text.length) {
    out.push(
      ...renderFormattedText(
        text.slice(lastIndex),
        `${keyPrefix}_end`,
        options,
        sourceStart + lastIndex
      )
    );
  }

  return out;
}

function splitTableCells(rowLine: string, rowStart = 0) {
  const trimmed = rowLine.trim();
  let offset = rowStart + rowLine.indexOf(trimmed) + Number(trimmed.startsWith("|"));
  return trimmed.replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => {
    const text = cell.trim();
    const start = offset + cell.indexOf(text);
    offset += cell.length + 1;
    return { text, start };
  });
}

function isGfmTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|") && !trimmed.includes("-")) return false;
  const cells = splitTableCells(trimmed);
  if (cells.length === 0) return false;
  return cells.every((c) => /^:?-{3,}:?$/.test(c.text));
}

export function ChatMarkdown({
  text,
  tone = "peer",
  lane = "workspace",
  mentions,
  onMentionClick,
  className = "",
}: {
  text: string;
  tone?: "own" | "peer";
  lane?: "workspace" | "direct";
  mentions?: ReceivedMention[];
  onMentionClick?: (userId: string, label: string) => void;
  className?: string;
}) {
  // Keep offsets in the original UTF-16 source, including CRLF, while rendering normalized lines.
  const starts: number[] = [];
  let offset = 0;
  const lines = text.split("\n").map((line, index, source) => {
    starts.push(offset);
    offset += line.length + 1;
    return index < source.length - 1 && line.endsWith("\r") ? line.slice(0, -1) : line;
  });
  const blocks: React.ReactNode[] = [];
  const targets = lane === "direct" ? [] : mentions ?? textBroadcasts(text);
  const inlineOpts: InlineOptions = {
    tone, lane, onMentionClick,
    mentions: targets.length ? new Map(targets.map((target) => [target.start, target])) : undefined,
  };
  // Headings, blockquotes and list items remove a prefix from the trimmed line.
  const renderBody = (body: string, key: string, line: number) =>
    renderInlineMarkdown(body, key, inlineOpts, starts[line] + lines[line].trimEnd().length - body.length);

  let i = 0;
  let blockKey = 0;

  while (i < lines.length) {
    const blockStart = i;
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    // 1. Fenced code block ```lang
    if (trimmed.startsWith("```")) {
      const lang = trimmed.slice(3).trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length && lines[i].trim().startsWith("```")) {
        i++;
      }
      blocks.push(
        <CodeFenceBlock
          key={`cf_${blockKey++}`}
          lang={lang}
          code={codeLines.join("\n")}
          tone={tone}
        />
      );
      continue;
    }

    // 2. Empty line spacer
    if (!trimmed) {
      i++;
      continue;
    }

    // 3. Horizontal rule
    if (/^(-{3,}|\*{3,})$/.test(trimmed)) {
      blocks.push(
        <hr
          key={`hr_${blockKey++}`}
          className={tone === "own" ? "border-current/30 my-1.5" : "border-[var(--dl-border)] my-1.5"}
        />
      );
      i++;
      continue;
    }

    // 4. GFM Table
    if (
      rawLine.includes("|") &&
      i + 1 < lines.length &&
      isGfmTableSeparator(lines[i + 1])
    ) {
      const headers = splitTableCells(rawLine, starts[i]);
      i += 2;
      const rows: ReturnType<typeof splitTableCells>[] = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        rows.push(splitTableCells(lines[i], starts[i]));
        i++;
      }
      const tblKey = blockKey++;
      blocks.push(
        <div
          key={`tbl_${tblKey}`}
          onClick={(ev) => ev.stopPropagation()}
          className={`my-1.5 max-w-full overflow-x-auto rounded-xl border ${
            tone === "own" ? "border-current/25 bg-[var(--dl-text)]/[0.08]" : "border-[var(--dl-border)] bg-[var(--dl-card)]/50"
          }`}
        >
          <table className="min-w-full text-[12.5px] border-collapse">
            <thead>
              <tr
                className={
                  tone === "own"
                    ? "bg-[var(--dl-text)]/[0.08] border-b border-current/20"
                    : "bg-[var(--dl-card)] border-b border-[var(--dl-border)]"
                }
              >
                {headers.map((h, hi) => (
                  <th key={hi} className="px-2.5 py-1.5 text-left font-semibold whitespace-nowrap">
                    {renderInlineMarkdown(h.text, `th_${tblKey}_${hi}`, inlineOpts, h.start)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, ri) => (
                <tr
                  key={ri}
                  className={
                    tone === "own"
                      ? "border-b last:border-b-0 border-current/15"
                      : "border-b last:border-b-0 border-[var(--dl-border)]/60"
                  }
                >
                  {headers.map((_, ci) => (
                    <td key={ci} className="px-2.5 py-1.5 align-top">
                      {row[ci] && renderInlineMarkdown(row[ci].text, `td_${tblKey}_${ri}_${ci}`, inlineOpts, row[ci].start)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      continue;
    }

    // 5. Heading #..######
    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const sizeCls =
        level === 1
          ? "text-[16.5px] font-bold"
          : level === 2
          ? "text-[15.5px] font-bold"
          : "text-[14.5px] font-semibold";
      const hKey = blockKey++;
      blocks.push(
        <div key={`h_${hKey}`} className={`${sizeCls} leading-snug pt-0.5`}>
          {renderBody(headingMatch[2], `h_${hKey}`, blockStart)}
        </div>
      );
      i++;
      continue;
    }

    // 6. Blockquote (> ...)
    if (/^>\s?/.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i++;
      }
      const qKey = blockKey++;
      blocks.push(
        <blockquote
          key={`q_${qKey}`}
          className={`my-1 pl-2.5 py-0.5 border-l-2 text-[13.5px] leading-[1.5] ${
            tone === "own"
              ? "border-current/60 text-inherit"
              : "border-[var(--dl-accent)] text-[var(--dl-text-muted)]"
          }`}
        >
          {quoteLines.map((ql, qi) => (
            <React.Fragment key={qi}>
              {qi > 0 && <br />}
              {renderBody(ql, `q_${qKey}_${qi}`, blockStart + qi)}
            </React.Fragment>
          ))}
        </blockquote>
      );
      continue;
    }

    // 7. Unordered list (- / * / •)
    if (/^(?:[-*•])\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^(?:[-*•])\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^(?:[-*•])\s+/, ""));
        i++;
      }
      const ulKey = blockKey++;
      blocks.push(
        <ul key={`ul_${ulKey}`} className="my-1 space-y-1">
          {items.map((it, idx) => (
            <li key={idx} className="flex items-start gap-2 leading-[1.48]">
              <span
                className={`mt-[7px] w-1.5 h-1.5 rounded-full shrink-0 ${
                  tone === "own" ? "bg-current" : "bg-[var(--dl-accent)]"
                }`}
              />
              <span className="min-w-0 flex-1">
                {renderBody(it, `ul_${ulKey}_${idx}`, blockStart + idx)}
              </span>
            </li>
          ))}
        </ul>
      );
      continue;
    }

    // 8. Ordered list (1. )
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: Array<{ num: string; body: string }> = [];
      while (i < lines.length) {
        const om = lines[i].trim().match(/^(\d+)\.\s+(.+)$/);
        if (!om) break;
        items.push({ num: om[1], body: om[2] });
        i++;
      }
      const olKey = blockKey++;
      blocks.push(
        <ol key={`ol_${olKey}`} className="my-1 space-y-1">
          {items.map((it, idx) => (
            <li key={idx} className="flex items-start gap-1.5 leading-[1.48]">
              <span
                className={`font-mono text-[13px] font-semibold shrink-0 ${
                  tone === "own" ? "text-inherit" : "text-[var(--dl-accent)]"
                }`}
              >
                {it.num}.
              </span>
              <span className="min-w-0 flex-1">
                {renderBody(it.body, `ol_${olKey}_${idx}`, blockStart + idx)}
              </span>
            </li>
          ))}
        </ol>
      );
      continue;
    }

    // 9. Standard paragraph (preserving soft line breaks \n until blank line or block starter)
    const paraLines: string[] = [rawLine];
    i++;
    while (i < lines.length) {
      const peek = lines[i];
      const peekTrim = peek.trim();
      if (
        !peekTrim ||
        peekTrim.startsWith("```") ||
        /^(-{3,}|\*{3,})$/.test(peekTrim) ||
        /^(#{1,6})\s+/.test(peekTrim) ||
        /^>\s?/.test(peekTrim) ||
        /^(?:[-*•])\s+/.test(peekTrim) ||
        /^\d+\.\s+/.test(peekTrim) ||
        (peek.includes("|") && i + 1 < lines.length && isGfmTableSeparator(lines[i + 1]))
      ) {
        break;
      }
      paraLines.push(peek);
      i++;
    }
    const pKey = blockKey++;
    blocks.push(
      <div
        key={`p_${pKey}`}
        className="leading-[1.55] whitespace-pre-wrap break-words [overflow-wrap:anywhere]"
      >
        {paraLines.map((pl, pi) => (
          <React.Fragment key={pi}>
            {pi > 0 && "\n"}
            {renderInlineMarkdown(pl, `p_${pKey}_${pi}`, inlineOpts, starts[blockStart + pi])}
          </React.Fragment>
        ))}
      </div>
    );
  }

  return (
    <div className={`space-y-1 max-w-full min-w-0 break-words [overflow-wrap:anywhere] ${className}`.trim()}>
      {blocks}
    </div>
  );
}

export function ExternalLinkGuardSheet() {
  const pendingUrl = useNavStore((s) => s.pendingExternalUrl);
  const setPendingUrl = useNavStore((s) => s.setPendingExternalUrl);
  const showToast = useNavStore((s) => s.showToast);

  let targetDomain = "";
  if (pendingUrl) {
    try {
      targetDomain = new URL(pendingUrl).hostname;
    } catch {
      targetDomain = pendingUrl;
    }
  }

  return (
    <BottomSheet
      open={Boolean(pendingUrl)}
      onClose={() => setPendingUrl(null)}
      title="即将前往外部网站"
      subtitle="请注意核实外部域名安全性，谨防钓鱼风险"
    >
      {pendingUrl && (
        <div className="p-4 space-y-4">
          <div className="p-3.5 rounded-2xl bg-amber-500/10 border border-amber-500/25 flex items-start gap-3">
            <ShieldAlert size={20} className="text-amber-500 shrink-0 mt-0.5" />
            <div className="min-w-0 flex-1 space-y-1">
              <div className="text-[12px] text-[var(--dl-text-muted)]">目标外部域名</div>
              <div
                data-testid="external-link-domain"
                className="text-[15px] font-bold font-mono text-amber-600 dark:text-amber-300 break-all"
              >
                {targetDomain}
              </div>
            </div>
          </div>

          <div className="p-3 rounded-xl bg-[var(--dl-card)] border border-[var(--dl-border)] font-mono text-[12px] text-[var(--dl-text-muted)] break-all max-h-28 overflow-y-auto">
            {pendingUrl}
          </div>

          <div className="grid grid-cols-2 gap-2.5 pt-1">
            <button
              type="button"
              onClick={() => {
                nativeBridge.copyText(pendingUrl);
                setPendingUrl(null);
                showToast("链接已复制", "success");
              }}
              className="py-3 rounded-2xl bg-[var(--dl-card)] text-[var(--dl-text)] font-semibold text-[14px] flex items-center justify-center gap-1.5 active:opacity-80"
            >
              <Copy size={16} />
              <span>复制链接</span>
            </button>
            <button
              type="button"
              onClick={() => {
                const url = pendingUrl;
                setPendingUrl(null);
                nativeBridge.openExternalUrl(url);
              }}
              className="py-3 rounded-2xl bg-[var(--dl-accent)] text-on-accent font-semibold text-[14px] flex items-center justify-center gap-1.5 active:opacity-90"
            >
              <ExternalLink size={16} />
              <span>继续访问</span>
            </button>
          </div>
        </div>
      )}
    </BottomSheet>
  );
}
