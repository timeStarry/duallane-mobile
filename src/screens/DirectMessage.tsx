import { memo, useState } from "react";
import { CircleAlert, Check, CheckCheck, Clock, Download, FileText } from "lucide-react";
import { nativeBridge } from "@/native/bridge";
import { isSingleBuiltInSticker, resolveAssetUrl } from "@/shared/emotes";
import { formatBytes, formatMessageClock } from "@/shared/format";
import { ChatMarkdown } from "@/shared/markdown";
import { safeInlineImageMime, type P2PChatMessage, type P2PDeliveryStatus } from "@/shared/p2p-crypto";
import { useNavStore } from "@/store/nav-store";
import { useWorkspaceStore } from "@/store/workspace-store";

function Delivery({ status }: { status: P2PDeliveryStatus }) {
  if (status === "delivered") return <CheckCheck aria-label="已送达" className="text-direct" size={15} />;
  if (status === "sent") return <Check aria-label="已发送" size={14} />;
  if (status === "failed") return (
    <span className="inline-flex items-center gap-1 text-danger" role="status"><CircleAlert size={14} />发送失败</span>
  );
  return <Clock aria-label="发送中" size={13} />;
}

export const DirectMessage = memo(function DirectMessage({ message, highlighted, roomEpoch }: {
  message: P2PChatMessage;
  highlighted: boolean;
  roomEpoch: number;
}) {
  const { attachment, isOwn, text } = message;
  const [saving, setSaving] = useState(false);
  const sticker = !attachment ? isSingleBuiltInSticker(text) : null;
  const image = attachment && safeInlineImageMime(attachment.mimeType);
  const save = async () => {
    if (!attachment || saving) return;
    const isCurrent = () => roomEpoch === useWorkspaceStore.getState().p2pEpoch;
    setSaving(true);
    try {
      const saved = await nativeBridge.savePrivateFile(attachment.blobUrl, attachment.fileName, isCurrent);
      if (saved && isCurrent() && nativeBridge.isNativeAndroid()) {
        useNavStore.getState().showToast("已另存到所选位置", "success");
      }
    } catch {
      if (isCurrent()) useNavStore.getState().showToast("文件保存失败，请重新选择位置", "warning");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div tabIndex={-1} data-message-id={message.id} aria-current={highlighted || undefined}
      className={"flex flex-col gap-1 rounded-xl outline-none " + (isOwn ? "items-end" : "items-start") +
        (highlighted ? " bg-direct-soft ring-2 ring-direct" : "")}>
      {sticker ? (
        <img src={resolveAssetUrl(sticker.src)} alt={sticker.label} className="size-28 object-contain" />
      ) : (
        <div className={"min-w-0 max-w-[82%] overflow-hidden rounded-[18px] text-[15px] [overflow-wrap:anywhere] " +
          (isOwn ? "rounded-br-md bg-direct text-on-direct" : "rounded-bl-md border border-line bg-surface text-text")}>
          {attachment && (image ? (
            <button type="button" className="block w-full" aria-label={"预览 " + attachment.fileName}
              onClick={() => useNavStore.getState().setLightboxMedia({ src: attachment.blobUrl, title: attachment.fileName })}>
              <img src={attachment.blobUrl} alt={attachment.fileName} className="max-h-64 max-w-full object-contain" />
            </button>
          ) : (
            <div className="flex min-w-0 max-w-full items-center gap-2 px-3 py-2.5">
              <FileText className="shrink-0" size={21} />
              <div className="min-w-0">
                <div className="line-clamp-2 text-sm font-medium" dir="auto">{attachment.fileName}</div>
                <div className="text-xs tabular-nums">{formatBytes(attachment.byteSize)}</div>
              </div>
            </div>
          ))}
          {text && <div className="px-3.5 py-2"><ChatMarkdown text={text} tone={isOwn ? "own" : "peer"} lane="direct" /></div>}
        </div>
      )}
      <div className="flex items-center gap-1.5 text-xs text-muted">
        <time dateTime={message.createdAt}>{formatMessageClock(message.createdAt)}</time>
        {isOwn && <Delivery status={message.deliveryStatus} />}
        {attachment && !isOwn && (nativeBridge.canSavePrivateFile() ? (
          <button type="button" aria-label={"另存为 " + attachment.fileName} disabled={saving}
            className="inline-flex min-h-11 items-center gap-1 rounded-lg px-2 font-medium text-direct active:bg-direct-soft"
            onClick={() => void save()}>
            <Download size={15} />{saving ? "保存中…" : "另存为"}
          </button>
        ) : <span>更新安装包后可另存文件</span>)}
      </div>
    </div>
  );
});
