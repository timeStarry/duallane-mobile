// Match the Workspace file preview endpoint. Private-room blobs use their own MIME policy.
const previewable = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/bmp"]);

export function isPreviewableImageMimeType(mimeType: string) {
  return previewable.has(mimeType.trim().toLowerCase());
}

export function isStickerImageMimeType(mimeType: string) {
  return isPreviewableImageMimeType(mimeType) && mimeType.trim().toLowerCase() !== "image/avif";
}

export function canPreviewWorkspaceImage(mimeType: string, url: string) {
  // A download route can consume quota. Only a user-initiated save should open it.
  return isPreviewableImageMimeType(mimeType) && !!url.trim() && !/\/download\/?(?:$|[?#])/i.test(url.trim());
}

export function isPendingMediaMessage(message: { id: string; status?: string }) {
  return message.status === "sending" || message.status === "failed" || message.id.startsWith("opt_");
}
