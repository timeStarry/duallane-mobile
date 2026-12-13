import { useCallback, useEffect, useState } from "react";

// A paused WebView may miss every interval while the user opens their mailbox.
export function useResendCountdown() {
  const [clock, setClock] = useState({ until: 0, left: 0 });
  const { until } = clock;
  const start = useCallback((seconds: number) => {
    setClock({ until: seconds > 0 ? Date.now() + seconds * 1000 : 0, left: Math.ceil(seconds) });
  }, []);

  useEffect(() => {
    if (!until) return;
    const update = () => {
      const left = Math.max(0, Math.ceil((until - Date.now()) / 1000));
      setClock((state) => state.until !== until || state.left === left ? state : { until: left ? until : 0, left });
    };
    const timer = window.setInterval(update, 1000);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, [until]);

  return [clock.left, start] as const;
}
