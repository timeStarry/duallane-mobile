import { nativeBridge } from "@/native/bridge";
import { useNavStore } from "@/store/nav-store";
import { useWorkspaceStore } from "@/store/workspace-store";

export function locateWorkspaceSource(conversationId: string, messageId: string, threadRootId?: string) {
  const workspace = useWorkspaceStore.getState();
  const nav = useNavStore.getState();
  if (!workspace.conversations[conversationId]) return;
  nav.setSearchOpen(false);
  workspace.jumpToMessage(conversationId, threadRootId || messageId);
  if (threadRootId) nav.setThreadRootId(threadRootId, messageId);
}

export async function saveWorkspaceFile(attachmentId: string, fileName: string) {
  const epoch = useWorkspaceStore.getState().sessionEpoch;
  try {
    const saved = await nativeBridge.saveWorkspaceAttachment(attachmentId, fileName);
    if (saved && epoch === useWorkspaceStore.getState().sessionEpoch && nativeBridge.isNativeAndroid()) {
      useNavStore.getState().showToast("文件已保存", "success");
    }
  } catch (error) {
    if (epoch !== useWorkspaceStore.getState().sessionEpoch) return;
    useNavStore.getState().showToast(error instanceof Error ? error.message : "文件保存失败，请重试", "danger");
  }
}
