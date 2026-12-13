package com.timestarry.duallane

/** One Workspace socket. The visible WebView owns retries until native keep-alive takes over. */
internal class WorkspaceReconnectPolicy {
    private var attempt = 0

    // Recheck at dial time too. A scheduled retry can race a resume, sign-out or subscriber change.
    fun mayDial(
        foreground: Boolean,
        keepAlive: Boolean,
        requester: String?,
        subscriber: String?,
    ): Boolean = if (foreground) {
        requester != null && requester == subscriber
    } else {
        requester == null && keepAlive
    }

    fun backgroundDelayMs(foreground: Boolean, keepAlive: Boolean, immediate: Boolean): Long? {
        if (!mayDial(foreground, keepAlive, requester = null, subscriber = null)) return null
        if (immediate) {
            reset()
            return 0L
        }
        val delay = BACKOFF_MS[attempt]
        attempt = (attempt + 1).coerceAtMost(BACKOFF_MS.lastIndex)
        return delay
    }

    fun reset() {
        attempt = 0
    }

    private companion object {
        val BACKOFF_MS = longArrayOf(1500L, 3000L, 6000L, 15000L, 30000L)
    }
}
