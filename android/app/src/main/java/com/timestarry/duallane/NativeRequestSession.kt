package com.timestarry.duallane

/** No credentials. Capture this before dispatching a request to another thread. */
data class NativeRequestSession(val origin: String, val sessionId: String?, val generation: Long) {
    fun canUploadSelection(selectedBy: NativeRequestSession): Boolean =
        !sessionId.isNullOrEmpty() && this == selectedBy

    fun matchesPendingLogin(savedState: String?, returnedState: String): Boolean =
        sessionId == null && !savedState.isNullOrBlank() && savedState == returnedState

    fun mediaCacheKey(path: String, needsAuth: Boolean): String? {
        if (!needsAuth) return "origin:$origin$path"
        val owner = sessionId ?: return null
        return "session:$owner:$origin$path"
    }
}

interface SessionCredentials {
    fun captureSession(): NativeRequestSession
    fun getAccessToken(): String?
    fun getAccessTokenExpiresAtMs(): Long
    fun getRefreshToken(): String?
    fun clearTokens(showLoginNotice: Boolean = false)
    fun commitTokens(
        accessToken: String,
        refreshToken: String,
        accessExpiresIso: String?,
        refreshExpiresIso: String?,
        refreshOf: String?,
    ): Boolean
}

// A failed commit can still change SharedPreferences in memory. Invalidate that
// session before another caller can read either the old or the uncommitted pair.
internal fun SessionCredentials.saveTokens(
    accessToken: String,
    refreshToken: String,
    accessExpiresIso: String?,
    refreshExpiresIso: String?,
    refreshOf: String? = null,
): Boolean = synchronized(this) {
    val saved = try {
        commitTokens(accessToken, refreshToken, accessExpiresIso, refreshExpiresIso, refreshOf)
    } catch (_: Exception) {
        false
    }
    if (!saved) clearTokens(showLoginNotice = refreshOf != null)
    saved
}

internal sealed interface RefreshOutcome {
    object Rejected : RefreshOutcome
    object Unavailable : RefreshOutcome
    object Invalid : RefreshOutcome

    // Deliberately avoid a data class whose generated toString contains tokens.
    class Success(
        val access: String,
        val refresh: String,
        val accessExpiry: String?,
        val refreshExpiry: String?,
    ) : RefreshOutcome
}

internal class SessionTokenRefresh(
    private val vault: SessionCredentials,
    private val exchange: (origin: String, refreshToken: String) -> RefreshOutcome,
) {
    private val refreshLock = Any()

    fun access(session: NativeRequestSession, force: Boolean, rejectedToken: String? = null): String? {
        val owner = session.sessionId ?: return null
        if (!force) synchronized(vault) {
            if (vault.captureSession() != session) return null
            freshAccess()?.let { return it }
        }

        synchronized(refreshLock) {
            // Serialize exchanges, but never block logout or a server change on network I/O.
            val refresh = synchronized(vault) {
                if (vault.captureSession() != session) return null
                if (!force || rejectedToken != null) {
                    freshAccess()?.takeIf { !force || it != rejectedToken }?.let { return it }
                }
                vault.getRefreshToken()?.takeIf { it.isNotBlank() } ?: return null
            }
            val outcome = try {
                exchange(session.origin, refresh)
            } catch (_: Exception) {
                RefreshOutcome.Unavailable
            }
            return synchronized(vault) {
                if (vault.captureSession() != session) return null
                if (vault.getRefreshToken() != refresh) return freshAccess()
                when (outcome) {
                    RefreshOutcome.Rejected -> {
                        vault.clearTokens(showLoginNotice = true)
                        null
                    }
                    RefreshOutcome.Unavailable -> vault.getAccessToken()
                    RefreshOutcome.Invalid -> null
                    is RefreshOutcome.Success -> {
                        val saved = vault.saveTokens(outcome.access, outcome.refresh, outcome.accessExpiry, outcome.refreshExpiry, owner)
                        if (saved) outcome.access else null
                    }
                }
            }
        }
    }

    private fun freshAccess(): String? {
        if (System.currentTimeMillis() + 30_000L >= vault.getAccessTokenExpiresAtMs()) return null
        return vault.getAccessToken()?.takeIf { it.isNotBlank() }
    }
}
