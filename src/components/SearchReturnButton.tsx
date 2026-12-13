import { ArrowLeft, X } from "lucide-react";
import { useNavStore } from "@/store/nav-store";
import { clearSearchReturn, reopenSearch, useSearchReturn } from "@/store/search-return";

export function SearchReturnButton({ thread = false }: { thread?: boolean }) {
  const saved = useSearchReturn();
  const inThread = useNavStore((s) => Boolean(s.threadRootId));
  if (!saved || saved.returning || inThread !== thread) return null;
  return (
    <div className="flex min-w-0 shrink-0 items-center gap-1 border-b border-line bg-surface px-2">
      <button type="button" onClick={reopenSearch} aria-label="返回搜索结果"
        className="flex h-11 items-center gap-2 rounded-xl active:bg-soft min-w-0 flex-1 justify-start px-2 text-[13px] font-medium text-accent">
        <ArrowLeft size={16} className="shrink-0" aria-hidden="true" />
        <span className="shrink-0">返回搜索结果</span>
        <span className="min-w-0 truncate text-xs font-normal text-muted">{saved.query}</span>
      </button>
      <button type="button" className="dl-search-tool text-muted" aria-label="关闭搜索返回栏" onClick={clearSearchReturn}>
        <X size={16} aria-hidden="true" />
      </button>
    </div>
  );
}
