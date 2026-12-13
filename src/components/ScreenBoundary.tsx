import React from "react";
import { useNavStore } from "@/store/nav-store";

// Every split is part of the same local APK/OTA bundle. A broken asset must
// leave a way back without reloading an active private room or losing drafts.
export class ScreenBoundary extends React.Component<React.PropsWithChildren<{ visible?: boolean }>, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (this.state.failed) {
      if (this.props.visible === false) return null;
      return (
        <div role="alert" className="fixed inset-0 z-50 flex flex-col items-center justify-center gap-3 bg-bg p-6 text-center text-sm text-text">
          暂时无法打开这个页面
          <button type="button" className="min-h-11 rounded-xl bg-accent px-5 font-semibold text-on-accent"
            onClick={() => useNavStore.getState().popBack()}>返回</button>
        </div>
      );
    }
    return (
      <React.Suspense fallback={this.props.visible !== false &&
        <div role="status" className="absolute inset-0 z-40 grid place-items-center bg-bg text-sm text-muted">正在打开…</div>
      }>
        {this.props.children}
      </React.Suspense>
    );
  }
}
