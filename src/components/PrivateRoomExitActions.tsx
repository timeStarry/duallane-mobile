type PrivateRoomExitActionsProps = {
  confirmLabel: string;
  cancelLabel?: string;
  onCancel: () => void;
  onConfirm: () => void;
};

export function PrivateRoomExitActions({
  confirmLabel, cancelLabel = "取消", onCancel, onConfirm,
}: PrivateRoomExitActionsProps) {
  return (
    <div className="space-y-4 p-4">
      <p className="text-sm leading-relaxed text-muted">
        此设备上的消息、草稿和未另存的文件将被清空，无法恢复。对方设备上的记录不受影响。
      </p>
      <div className="flex gap-2">
        <button type="button" className="min-h-11 flex-1 rounded-xl bg-soft px-2 text-sm font-medium" onClick={onCancel}>
          {cancelLabel}
        </button>
        <button type="button" className="min-h-11 flex-1 rounded-xl bg-danger px-2 text-sm font-semibold text-white dark:text-bg"
          onClick={onConfirm}>
          {confirmLabel}
        </button>
      </div>
    </div>
  );
}
